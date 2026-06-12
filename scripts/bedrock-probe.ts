import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';

const region = process.env.AWS_REGION || 'us-east-1';
const client = new BedrockRuntimeClient({ region });

const models = (process.env.PROBE_MODELS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (models.length === 0) {
  models.push(
    'anthropic.claude-3-sonnet-20240229-v1:0',
    'apac.anthropic.claude-3-5-sonnet-20241022-v2:0',
    'apac.anthropic.claude-haiku-4-5-20251001-v1:0',
    'apac.anthropic.claude-sonnet-4-5-20250929-v1:0',
  );
}

const base = {
  system: [{ text: 'You are a test.' }],
  messages: [{ role: 'user' as const, content: [{ text: 'Say hi in 3 words.' }] }],
  inferenceConfig: { maxTokens: 64, temperature: 0.2 },
};

const toolConfig = {
  tools: [
    {
      toolSpec: {
        name: 'noop',
        description: 'a no-op tool',
        inputSchema: { json: { type: 'object', properties: {} } },
      },
    },
  ],
};

async function probe(modelId: string) {
  console.log(`\n=== ${modelId} (region ${region}) ===`);
  try {
    const r = await client.send(new ConverseCommand({ modelId, ...base }));
    const txt = r.output?.message?.content?.find((c: any) => c.text)?.text;
    console.log(`  Converse (no tools)               : OK → ${JSON.stringify(txt)}`);
  } catch (e: any) {
    console.log(`  Converse (no tools)               : ${e.name}: ${e.message}`);
  }
  try {
    const r = await client.send(new ConverseCommand({ modelId, ...base, toolConfig }));
    const txt = r.output?.message?.content?.find((c: any) => c.text)?.text;
    console.log(`  Converse (WITH toolConfig)        : OK → ${JSON.stringify(txt)}`);
  } catch (e: any) {
    console.log(`  Converse (WITH toolConfig)        : ${e.name}: ${e.message}`);
  }
  try {
    const r = await client.send(new ConverseStreamCommand({ modelId, ...base, toolConfig }));
    let txt = '';
    for await (const ev of r.stream ?? []) {
      const e = ev as any;
      if (e.contentBlockDelta?.delta?.text) txt += e.contentBlockDelta.delta.text;
    }
    console.log(`  ConverseStream (WITH toolConfig)  : OK → ${JSON.stringify(txt)}`);
  } catch (e: any) {
    console.log(`  ConverseStream (WITH toolConfig)  : ${e.name}: ${e.message}`);
  }
  // EXACTLY what the agentic loop sends by default: cachePoint in system + tools.
  try {
    const cachedSystem = [...base.system, { cachePoint: { type: 'default' } }];
    const cachedTools = { tools: [...toolConfig.tools, { cachePoint: { type: 'default' } }] };
    const r = await client.send(
      new ConverseStreamCommand({ modelId, ...base, system: cachedSystem, toolConfig: cachedTools }),
    );
    let txt = '';
    for await (const ev of r.stream ?? []) {
      const e = ev as any;
      if (e.contentBlockDelta?.delta?.text) txt += e.contentBlockDelta.delta.text;
    }
    console.log(`  ConverseStream (WITH promptCaching): OK → ${JSON.stringify(txt)}`);
  } catch (e: any) {
    console.log(`  ConverseStream (WITH promptCaching): ${e.name}: ${e.message}`);
  }
}

for (const m of models) await probe(m);
