import type { Orchestrator } from '../core/orchestrator';
import { detectSelectorType } from '../core/selector';
import { selectorToObservationType } from '../core/resolver';
import { OBSERVATION_TYPES, type Observation, type ObservationType } from '../core/types';
import type { Db } from '../db/port';
import type { Registry } from '../sources/registry';

/** A Bedrock Converse tool specification. */
export interface ToolSpec {
  toolSpec: {
    name: string;
    description: string;
    inputSchema: { json: Record<string, unknown> };
  };
}

export function buildToolConfig(registry: Registry): { tools: ToolSpec[] } {
  const sourceIds = registry.enabled.map((s) => s.meta.id);
  return {
    tools: [
      {
        toolSpec: {
          name: 'run_source',
          description:
            'Run ONE named OSINT source against a value (defaults to the original selector). ' +
            'Use this to gather targeted evidence, e.g. run "crtsh" on a domain, or "github" on a username.',
          inputSchema: {
            json: {
              type: 'object',
              properties: {
                source: { type: 'string', enum: sourceIds, description: 'source id to run' },
                value: {
                  type: 'string',
                  description: 'value to run it against; omit to use the original selector',
                },
              },
              required: ['source'],
            },
          },
        },
      },
      {
        toolSpec: {
          name: 'pivot',
          description:
            'Pivot the investigation onto a newly-discovered value (e.g. a domain found from an email, ' +
            'or a username) and run the full deterministic cascade from it.',
          inputSchema: {
            json: {
              type: 'object',
              properties: {
                value: { type: 'string' },
                type: {
                  type: 'string',
                  enum: [...OBSERVATION_TYPES],
                  description: 'observation type of the value; inferred if omitted',
                },
              },
              required: ['value'],
            },
          },
        },
      },
      {
        toolSpec: {
          name: 'list_findings',
          description:
            'List the current entities, observation count, and any correlations gathered so far.',
          inputSchema: { json: { type: 'object', properties: {} } },
        },
      },
      {
        toolSpec: {
          name: 'finish',
          description:
            'Conclude the investigation. Provide a concise, sourced narrative summary. Call this ' +
            'exactly once when you have gathered enough evidence.',
          inputSchema: {
            json: {
              type: 'object',
              properties: {
                summary: { type: 'string', description: 'the dossier narrative, citing sources' },
                key_findings: { type: 'array', items: { type: 'string' } },
              },
              required: ['summary'],
            },
          },
        },
      },
    ],
  };
}

export interface ToolContext {
  orchestrator: Orchestrator;
  registry: Registry;
  db: Db;
  investigationId: string;
  seed: Observation;
}

export interface ToolDispatchResult {
  data: unknown;
  /** Set when the model called finish(). */
  finished?: { summary: string; keyFindings?: string[] };
}

/** Execute a tool call against the engine and return JSON for the model. */
export async function dispatchTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolDispatchResult> {
  switch (name) {
    case 'run_source': {
      const sourceId = String(input.source ?? '');
      const src = ctx.registry.get(sourceId);
      if (!src) return { data: { error: `unknown source "${sourceId}"` } };
      const type = src.watches[0]!;
      const value = input.value ? String(input.value) : (ctx.seed.value ?? '');
      if (!value) return { data: { error: 'no value to run against' } };
      // Materialize the target observation WITHOUT enqueueing a cascade.
      const obs = ctx.orchestrator.ingest({ type, value, confidence: 0.9 }, null, 'llm-run', 0, false);
      if (!obs) return { data: { error: 'could not materialize value' } };
      const res = await ctx.orchestrator.runSource(src, obs);
      const sample = ctx.db
        .listObservations(ctx.investigationId)
        .filter((o) => o.source_id === sourceId)
        .slice(-8)
        .map((o) => ({ type: o.type, value: o.value, confidence: o.confidence }));
      return {
        data: { ran: sourceId, status: res.status, produced: res.count, error: res.error, sample },
      };
    }

    case 'pivot': {
      const value = String(input.value ?? '');
      if (!value) return { data: { error: 'pivot requires a value' } };
      let type: ObservationType;
      if (input.type && OBSERVATION_TYPES.includes(input.type as ObservationType)) {
        type = input.type as ObservationType;
      } else {
        type = selectorToObservationType(detectSelectorType(value));
      }
      const before = ctx.db.countObservations(ctx.investigationId);
      ctx.orchestrator.ingest({ type, value, confidence: 0.85 }, null, 'llm-pivot', 0, true);
      await ctx.orchestrator.run();
      const after = ctx.db.countObservations(ctx.investigationId);
      return {
        data: {
          pivoted: value,
          type,
          newObservations: after - before,
          totalEntities: ctx.db.listEntities(ctx.investigationId).length,
        },
      };
    }

    case 'list_findings': {
      const entities = ctx.db
        .listEntities(ctx.investigationId)
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, 40)
        .map((e) => ({ type: e.type, canonical: e.canonical, confidence: Number(e.confidence.toFixed(2)) }));
      const correlations = ctx.db
        .listCorrelations(ctx.investigationId)
        .map((c) => ({ rule: c.rule_id, headline: c.headline, severity: c.severity }));
      return {
        data: {
          entities,
          observationCount: ctx.db.countObservations(ctx.investigationId),
          correlations,
        },
      };
    }

    case 'finish': {
      const summary = String(input.summary ?? '').trim();
      const keyFindings = Array.isArray(input.key_findings)
        ? (input.key_findings as unknown[]).map(String)
        : undefined;
      return { data: { ok: true }, finished: { summary, keyFindings } };
    }

    default:
      return { data: { error: `unknown tool "${name}"` } };
  }
}
