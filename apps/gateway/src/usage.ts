import type { Provider } from "@marginly/shared";

export interface Usage {
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
}

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" ? (v as Obj) : null);

/**
 * Fold one provider JSON object (a whole response, or one SSE `data:` payload) into `acc`.
 * Streams report usage incrementally or cumulatively, so every field keeps its maximum.
 */
export function foldUsage(provider: Provider, payload: unknown, acc: Usage): void {
  const p = obj(payload);
  if (!p) return;
  const take = (model: unknown, tin: number, tout: number, cached: number) => {
    if (typeof model === "string" && model) acc.model = model;
    acc.tokensIn = Math.max(acc.tokensIn, tin);
    acc.tokensOut = Math.max(acc.tokensOut, tout);
    acc.tokensCached = Math.max(acc.tokensCached, cached);
  };

  if (provider === "openai") {
    // Chat completions / embeddings: {usage: {prompt_tokens, ...}}. Responses API: {usage: {input_tokens, ...}},
    // streamed inside {type: "response.completed", response: {...}}.
    const body = obj(p.response) ?? p;
    const u = obj(body.usage);
    if (!u) return take(body.model, 0, 0, 0);
    const details = obj(u.prompt_tokens_details) ?? obj(u.input_tokens_details);
    take(body.model, n(u.prompt_tokens) || n(u.input_tokens), n(u.completion_tokens) || n(u.output_tokens), n(details?.cached_tokens));
  } else if (provider === "anthropic") {
    // Messages: {usage}; stream: message_start {message: {usage}} then message_delta {usage: {output_tokens}}.
    const msg = obj(p.message) ?? p;
    const u = obj(msg.usage) ?? obj(p.usage);
    if (!u) return take(msg.model, 0, 0, 0);
    const read = n(u.cache_read_input_tokens);
    take(msg.model, n(u.input_tokens) + read + n(u.cache_creation_input_tokens), n(u.output_tokens), read);
  } else {
    // Gemini: {usageMetadata, modelVersion}; every stream chunk carries the running totals.
    const u = obj(p.usageMetadata);
    if (!u) return take(p.modelVersion, 0, 0, 0);
    take(p.modelVersion, n(u.promptTokenCount), n(u.candidatesTokenCount) + n(u.thoughtsTokenCount), n(u.cachedContentTokenCount));
  }
}

/** Incremental SSE reader: feed raw bytes, it folds every `data:` JSON payload into `acc`. */
export function sseFolder(provider: Provider, acc: Usage) {
  const decoder = new TextDecoder();
  let buf = "";
  const line = (l: string) => {
    if (!l.startsWith("data:")) return;
    const data = l.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      foldUsage(provider, JSON.parse(data), acc);
    } catch {
      // Not JSON: ignore, the bytes still reach the client unchanged.
    }
  };
  return {
    push(chunk: Uint8Array) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
      }
    },
    end() {
      buf += decoder.decode();
      if (buf) line(buf.replace(/\r$/, ""));
      buf = "";
    },
  };
}
