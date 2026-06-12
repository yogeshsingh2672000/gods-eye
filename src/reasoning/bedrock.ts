import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';

import type { Config } from '../config/env';
import type { EventBus } from '../core/eventbus';
import { LlmError } from '../core/errors';
import type { Logger } from '../core/logger';
import type { Orchestrator } from '../core/orchestrator';
import type { Observation } from '../core/types';
import type { Db } from '../db/port';
import type { Registry } from '../sources/registry';
import { CostMeter, type Usage } from './cost';
import { buildToolConfig, dispatchTool, type ToolContext } from './tools';

const SYSTEM_PROMPT =
  "You are God's Eye, an autonomous OSINT planner. You investigate a single selector " +
  'using ONLY the provided tools, over public data. Plan strategically: gather evidence with ' +
  'run_source, pivot onto newly-discovered values (email→domain→crt.sh, email→username→github), ' +
  'and consult list_findings. Every factual claim must be supported by a source the tools returned — ' +
  'cite the source id. Treat low-confidence / manual-review hits as UNVERIFIED; never assert identity ' +
  'from a single weak hit. Be concise. When you have enough evidence, call finish() exactly once with ' +
  'a sourced narrative. Do not fabricate; state only what the tools returned.';

export interface AgenticResult {
  summary: string;
  steps: number;
  usage: Usage;
  costUsd: number;
}

export interface AgenticOptions {
  config: Config;
  bus: EventBus;
  log: Logger;
  investigationId: string;
  registry: Registry;
  orchestrator: Orchestrator;
  db: Db;
  seed: Observation;
  checkStop: () => boolean;
}

function mapUsage(u: any): Partial<Usage> {
  if (!u) return {};
  return {
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    cacheReadInputTokens: u.cacheReadInputTokens ?? 0,
    cacheWriteInputTokens: u.cacheWriteInputTokens ?? 0,
  };
}

function buildTaskPrompt(opts: AgenticOptions): string {
  const routing = opts.registry.describeRouting();
  const sources = Object.entries(routing)
    .map(([id, r]) => `- ${id}: watches [${r.watches.join(', ')}] → produces [${r.produces.join(', ')}]`)
    .join('\n');
  const entities = opts.db
    .listEntities(opts.investigationId)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 30)
    .map((e) => `${e.type}:${e.canonical} (${(e.confidence * 100).toFixed(0)}%)`)
    .join(', ');
  return (
    `Selector: ${opts.seed.type} = "${opts.seed.value}"\n` +
    `A deterministic passive cascade has already run. Current entities:\n${entities || '(none)'}\n\n` +
    `Available sources:\n${sources}\n\n` +
    'Investigate further: call at least 3 sources and perform at least 1 pivot, then finish() with a ' +
    'concise, sourced summary. Prefer official-API sources; corroborate weak hits across sources.'
  );
}

/**
 * The Bedrock reasoning loop (§6). Streams the assistant turn for live narration,
 * reassembles tool-call args from deltas, dispatches engine tools, and loops up
 * to a hard step cap. FAIL FAST: missing creds / model access throw a clear
 * LlmError — there is no deterministic fallback dossier.
 */
export async function runAgenticPlanner(opts: AgenticOptions): Promise<AgenticResult> {
  const { config, bus, log, investigationId } = opts;
  const client = new BedrockRuntimeClient({ region: config.AWS_REGION });
  const meter = new CostMeter(config.BEDROCK_MODEL_ID);

  const system: any[] = [{ text: SYSTEM_PROMPT }];
  const toolConfig: any = buildToolConfig(opts.registry);
  if (config.BEDROCK_PROMPT_CACHING) {
    // Cache the static prefix (system + tool schemas) — re-sent every turn, so
    // cache reads (~0.1× input) pay off immediately.
    system.push({ cachePoint: { type: 'default' } });
    toolConfig.tools.push({ cachePoint: { type: 'default' } });
  }

  const messages: any[] = [{ role: 'user', content: [{ text: buildTaskPrompt(opts) }] }];
  const toolCtx: ToolContext = {
    orchestrator: opts.orchestrator,
    registry: opts.registry,
    db: opts.db,
    investigationId,
    seed: opts.seed,
  };

  const inferenceConfig = {
    maxTokens: config.BEDROCK_MAX_TOKENS,
    temperature: config.BEDROCK_TEMPERATURE,
  };

  let summary = '';
  let step = 0;
  for (; step < config.BEDROCK_MAX_STEPS; step++) {
    if (opts.checkStop()) break;

    const turnInput = { modelId: config.BEDROCK_MODEL_ID, system, messages, toolConfig, inferenceConfig };
    const turn = config.BEDROCK_STREAMING
      ? await streamAssistantTurn(client, turnInput, bus, investigationId)
      : await nonStreamAssistantTurn(client, turnInput, bus, investigationId);
    meter.add(turn.usage);
    messages.push(turn.message);

    if (turn.stopReason !== 'tool_use') {
      summary = extractText(turn.message);
      break;
    }

    const toolResults: any[] = [];
    let finishedSummary: string | undefined;
    for (const block of turn.message.content) {
      if (!block.toolUse) continue;
      bus.emit({
        type: 'reasoning.tool',
        investigationId,
        tool: block.toolUse.name,
        input: block.toolUse.input,
        ts: Date.now(),
      });
      try {
        const result = await dispatchTool(block.toolUse.name, block.toolUse.input ?? {}, toolCtx);
        if (result.finished) finishedSummary = result.finished.summary;
        toolResults.push({
          toolResult: {
            toolUseId: block.toolUse.toolUseId,
            content: [{ json: result.data }],
          },
        });
      } catch (e) {
        // A tool error is fed back as a tool_result error — the agent must
        // acknowledge it and continue (it is NOT a system fallback).
        toolResults.push({
          toolResult: {
            toolUseId: block.toolUse.toolUseId,
            status: 'error',
            content: [{ text: e instanceof Error ? e.message : String(e) }],
          },
        });
        bus.emit({
          type: 'error',
          investigationId,
          scope: `tool:${block.toolUse.name}`,
          message: e instanceof Error ? e.message : String(e),
          ts: Date.now(),
        });
      }
    }

    if (finishedSummary) {
      summary = finishedSummary;
      break;
    }
    messages.push({ role: 'user', content: toolResults });
  }

  // The model never called finish() and didn't stop with text — ask once more,
  // explicitly, for the final summary. Still the LLM authoring it (not a stub).
  if (!summary.trim()) {
    summary = await forceFinalSummary(client, config, system, messages, inferenceConfig, meter);
  }
  if (!summary.trim()) {
    throw new LlmError('agent produced no summary after the step cap');
  }

  const sum = meter.summary();
  log.info(
    { investigationId, steps: step + 1, tokensIn: sum.usage.inputTokens, tokensOut: sum.usage.outputTokens, costUsd: sum.costUsd },
    'agentic planner finished',
  );
  bus.emit({
    type: 'reasoning.step',
    investigationId,
    text: `agent done — ${step + 1} steps, ${sum.usage.inputTokens} in / ${sum.usage.outputTokens} out tokens, ~$${sum.costUsd.toFixed(5)}`,
    ts: Date.now(),
  });

  return { summary, steps: step + 1, usage: meter.usage, costUsd: meter.costUsd };
}

interface AssistantTurn {
  message: any;
  stopReason: string;
  usage: Partial<Usage>;
}

async function streamAssistantTurn(
  client: BedrockRuntimeClient,
  input: any,
  bus: EventBus,
  investigationId: string,
): Promise<AssistantTurn> {
  let resp;
  try {
    resp = await client.send(new ConverseStreamCommand(input));
  } catch (e) {
    throw classifyBedrockError(e, input.modelId);
  }

  const blocks = new Map<number, { kind: 'text'; text: string } | { kind: 'tool'; name: string; toolUseId: string; input: string }>();
  let stopReason = 'end_turn';
  let usage: Partial<Usage> = {};

  try {
    for await (const ev of resp.stream ?? []) {
      const e = ev as any;
      if (e.contentBlockStart?.start?.toolUse) {
        const idx = e.contentBlockStart.contentBlockIndex ?? 0;
        const tu = e.contentBlockStart.start.toolUse;
        blocks.set(idx, { kind: 'tool', name: tu.name, toolUseId: tu.toolUseId, input: '' });
        bus.emit({ type: 'reasoning.step', investigationId, text: `→ ${tu.name}`, ts: Date.now() });
      } else if (e.contentBlockDelta?.delta) {
        const idx = e.contentBlockDelta.contentBlockIndex ?? 0;
        const delta = e.contentBlockDelta.delta;
        if (typeof delta.text === 'string') {
          const cur = blocks.get(idx);
          if (cur?.kind === 'text') cur.text += delta.text;
          else blocks.set(idx, { kind: 'text', text: delta.text });
          bus.emit({ type: 'reasoning.delta', investigationId, text: delta.text, ts: Date.now() });
        } else if (delta.toolUse?.input != null) {
          const cur = blocks.get(idx);
          if (cur?.kind === 'tool') cur.input += delta.toolUse.input;
        }
      } else if (e.messageStop) {
        stopReason = e.messageStop.stopReason ?? stopReason;
      } else if (e.metadata?.usage) {
        usage = mapUsage(e.metadata.usage);
      }
    }
  } catch (e) {
    throw classifyBedrockError(e, input.modelId);
  }

  const content: any[] = [];
  for (const idx of [...blocks.keys()].sort((a, b) => a - b)) {
    const b = blocks.get(idx)!;
    if (b.kind === 'text') {
      content.push({ text: b.text });
    } else {
      let parsed: unknown = {};
      const trimmed = b.input.trim();
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          parsed = {};
        }
      }
      content.push({ toolUse: { toolUseId: b.toolUseId, name: b.name, input: parsed } });
    }
  }
  return { message: { role: 'assistant', content }, stopReason, usage };
}

/**
 * Non-streaming assistant turn (ConverseCommand). Needs only `bedrock:InvokeModel`
 * — use it for models/accounts without streaming access (e.g. Claude 3 Sonnet).
 * The model's reasoning is emitted per-turn as reasoning.step instead of
 * token-by-token; the tool-use loop is otherwise identical.
 */
async function nonStreamAssistantTurn(
  client: BedrockRuntimeClient,
  input: any,
  bus: EventBus,
  investigationId: string,
): Promise<AssistantTurn> {
  let resp;
  try {
    resp = await client.send(new ConverseCommand(input));
  } catch (e) {
    throw classifyBedrockError(e, input.modelId);
  }
  const message = (resp as any).output?.message ?? { role: 'assistant', content: [] };
  const stopReason = (resp as any).stopReason ?? 'end_turn';
  const usage = mapUsage((resp as any).usage);

  for (const block of message.content ?? []) {
    if (typeof block.text === 'string' && block.text.trim()) {
      bus.emit({ type: 'reasoning.step', investigationId, text: block.text.trim(), ts: Date.now() });
    } else if (block.toolUse) {
      bus.emit({ type: 'reasoning.step', investigationId, text: `→ ${block.toolUse.name}`, ts: Date.now() });
    }
  }
  return { message, stopReason, usage };
}

async function forceFinalSummary(
  client: BedrockRuntimeClient,
  config: Config,
  system: any[],
  messages: any[],
  inferenceConfig: any,
  meter: CostMeter,
): Promise<string> {
  const ask = [
    ...messages,
    {
      role: 'user',
      content: [{ text: 'Provide the final dossier summary now, citing sources. Do not call any tools.' }],
    },
  ];
  try {
    const res = await client.send(
      new ConverseCommand({ modelId: config.BEDROCK_MODEL_ID, system, messages: ask, inferenceConfig }),
    );
    meter.add(mapUsage((res as any).usage));
    return extractText((res as any).output?.message ?? { content: [] });
  } catch (e) {
    throw classifyBedrockError(e, config.BEDROCK_MODEL_ID);
  }
}

function extractText(message: any): string {
  if (!message?.content) return '';
  return message.content
    .filter((b: any) => typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('')
    .trim();
}

function classifyBedrockError(e: unknown, modelId: string): LlmError {
  const name = (e as any)?.name ?? '';
  const msg = e instanceof Error ? e.message : String(e);
  const raw = `[${name}] ${msg}`;

  // Legacy/retired or un-provisioned model. The AWS message for a deactivated
  // legacy model confusingly *starts* with "Access denied", so check this FIRST
  // and surface the real message rather than masking it as an IAM problem.
  if (/ResourceNotFound/i.test(name) || /legacy/i.test(msg)) {
    return new LlmError(
      `Bedrock cannot serve "${modelId}". ${raw}. This usually means the model is legacy/retired or ` +
        'not enabled in this region. Switch BEDROCK_MODEL_ID to an active model ' +
        '(e.g. us.anthropic.claude-haiku-4-5-20251001-v1:0). No fallback.',
      { cause: e },
    );
  }
  // Prompt caching on a model that doesn't support it. AWS reports this as an
  // AccessDeniedException, so detect the message BEFORE the generic IAM branch.
  if (/prompt caching/i.test(msg)) {
    return new LlmError(
      `"${modelId}" does not support prompt caching. ${raw}. Set BEDROCK_PROMPT_CACHING=false ` +
        '(older models like Claude 3 cannot cache). No fallback.',
      { cause: e },
    );
  }
  if (/Credentials|UnrecognizedClient|Token|ExpiredToken/i.test(name)) {
    return new LlmError(
      `Bedrock auth failed. ${raw}. Configure AWS credentials (env/profile/SSO/role). No fallback.`,
      { cause: e },
    );
  }
  if (/AccessDenied/i.test(name)) {
    return new LlmError(
      `Bedrock access denied for "${modelId}". ${raw}. Enable model access in the Bedrock console and ` +
        'grant bedrock:InvokeModel (+ InvokeModelWithResponseStream for streaming) on the model/inference-profile ARNs. No fallback.',
      { cause: e },
    );
  }
  if (/ValidationException/i.test(name)) {
    return new LlmError(
      `Bedrock rejected the request for "${modelId}". ${raw}. If this mentions inference profiles, use a ` +
        'region-prefixed id (e.g. us.anthropic.…). If it mentions prompt caching, set BEDROCK_PROMPT_CACHING=false. No fallback.',
      { cause: e },
    );
  }
  return new LlmError(`Bedrock call failed for "${modelId}". ${raw}`, { cause: e });
}
