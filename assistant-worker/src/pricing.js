/** Costs in micro-dollars, so $1 per million tokens is 1 per token. */
export const PRICES = {
  'claude-sonnet-5-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
};

export const usd = (micro) => Math.round(micro / 1e4) / 100;

/** The most a request can cost: every input token written to the cache and every output token used. */
export function worstCase(price, inputTokens, maxTokens) {
  const input = Math.ceil(inputTokens * 1.05) + 200; // token counts are estimates
  return Math.ceil(input * Math.max(price.input, price.cacheWrite) + maxTokens * price.output);
}

export function costOf(price, u) {
  return Math.ceil((u.input_tokens ?? 0) * price.input + (u.cache_creation_input_tokens ?? 0) * price.cacheWrite
    + (u.cache_read_input_tokens ?? 0) * price.cacheRead + (u.output_tokens ?? 0) * price.output);
}

/** Reads token usage out of the event stream as it passes. `usage` stays null until the final count has arrived. */
export class Meter {
  constructor() { this.decoder = new TextDecoder(); this.buffer = ''; this.start = {}; this.usage = null; }
  feed(chunk) {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const events = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = events.pop();
    for (const event of events) {
      if (!/^event: message_(start|delta)\b/m.test(event)) continue; // don't parse the text itself
      const data = JSON.parse(event.match(/^data: (.*)$/m)[1]);
      const seen = Object.fromEntries(Object.entries(data.message?.usage ?? data.usage ?? {}).filter(([, v]) => typeof v === 'number'));
      if (data.type === 'message_start') this.start = seen;
      else this.usage = { ...this.start, ...seen };
    }
  }
}
