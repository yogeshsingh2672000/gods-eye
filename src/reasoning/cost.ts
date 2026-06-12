/**
 * Per-run token + cost telemetry. Prices are USD per million tokens on Bedrock.
 * Output dominates (5× input for Haiku), so dossiers are kept tight; prompt
 * caching makes the re-sent system+tools prefix ~0.1× input on reads.
 */
interface Price {
  inPerMTok: number;
  outPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

const PRICES: { match: string; price: Price }[] = [
  { match: 'haiku-4-5', price: { inPerMTok: 1.0, outPerMTok: 5.0, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 } },
  { match: 'sonnet-4-5', price: { inPerMTok: 3.0, outPerMTok: 15.0, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 } },
  { match: 'sonnet', price: { inPerMTok: 3.0, outPerMTok: 15.0, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 } },
  { match: 'haiku', price: { inPerMTok: 1.0, outPerMTok: 5.0, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 } },
];

function priceFor(modelId: string): Price {
  for (const p of PRICES) if (modelId.includes(p.match)) return p.price;
  return PRICES[PRICES.length - 1]!.price; // default Haiku-ish
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
}

export class CostMeter {
  private readonly price: Price;
  readonly usage: Usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
  };

  constructor(private readonly modelId: string) {
    this.price = priceFor(modelId);
  }

  add(u: Partial<Usage>): void {
    this.usage.inputTokens += u.inputTokens ?? 0;
    this.usage.outputTokens += u.outputTokens ?? 0;
    this.usage.cacheReadInputTokens += u.cacheReadInputTokens ?? 0;
    this.usage.cacheWriteInputTokens += u.cacheWriteInputTokens ?? 0;
  }

  get costUsd(): number {
    const u = this.usage;
    return (
      (u.inputTokens * this.price.inPerMTok +
        u.outputTokens * this.price.outPerMTok +
        u.cacheReadInputTokens * this.price.cacheReadPerMTok +
        u.cacheWriteInputTokens * this.price.cacheWritePerMTok) /
      1_000_000
    );
  }

  summary(): { model: string; usage: Usage; costUsd: number } {
    return { model: this.modelId, usage: this.usage, costUsd: this.costUsd };
  }
}
