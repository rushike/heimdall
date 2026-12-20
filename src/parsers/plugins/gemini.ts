import {
  estimateTextChars,
  extractConversationMeta,
  extractPrompts,
  extractFallbackRequestMeta,
  parseSseEvents,
  safeJsonParse,
  type NormalizerContext,
  type ParsedRequestMeta,
  type ParsedResponseMeta,
  type TokenNormalizerPlugin,
} from '../types.js';

function extractGeminiModelFromPath(urlPath: string): string | null {
  const match = urlPath.match(/\/models\/([^/:?]+)/);
  return match ? match[1] : null;
}

function extractGeminiUsage(obj: Record<string, unknown>): Partial<ParsedResponseMeta> | null {
  const usage = obj.usageMetadata as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return null;

  const inputTokens = typeof usage.promptTokenCount === 'number' ? usage.promptTokenCount : null;
  const outputTokens =
    typeof usage.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : null;
  const cacheRead =
    typeof usage.cachedContentTokenCount === 'number' ? usage.cachedContentTokenCount : null;
  const reasoning = typeof usage.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : null;
  const totalTokens =
    typeof usage.totalTokenCount === 'number'
      ? usage.totalTokenCount
      : inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens + (reasoning ?? 0)
        : null;

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheRead,
    cache_write_tokens: null,
    reasoning_tokens: reasoning,
    total_tokens: totalTokens,
  };
}

function extractGeminiStopReason(obj: Record<string, unknown>): string | null {
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : null;
  const first = candidates?.[0] as Record<string, unknown> | undefined;
  return typeof first?.finishReason === 'string' ? first.finishReason : null;
}

export const geminiNormalizerPlugin: TokenNormalizerPlugin = {
  name: 'gemini',
  provider: 'gemini',

  matches(ctx: NormalizerContext): boolean {
    const h = ctx.host.toLowerCase();
    return (
      h.includes('generativelanguage.googleapis.com') ||
      h.includes('aiplatform.googleapis.com') ||
      h.includes('cloudcode-pa.googleapis.com') ||
      ctx.path.includes(':generateContent') ||
      ctx.path.includes(':streamGenerateContent')
    );
  },

  parseRequest(body: Buffer, ctx: NormalizerContext): Partial<ParsedRequestMeta> {
    const pathModel = extractGeminiModelFromPath(ctx.path);
    const isStream = ctx.path.includes(':streamGenerateContent');

    if (ctx.requestTruncated) {
      const fb = extractFallbackRequestMeta(body);
      return { ...fb, model: pathModel ?? fb.model ?? null, stream: isStream };
    }

    const json = safeJsonParse(body);
    if (!json) {
      return { model: pathModel, stream: isStream };
    }

    // Cloud Code (/v1internal:*) wraps the Gemini payload inside `request`
    const inner =
      json.request && typeof json.request === 'object'
        ? (json.request as Record<string, unknown>)
        : json;

    const bodyModel =
      typeof json.model === 'string'
        ? json.model
        : typeof inner.model === 'string'
          ? inner.model
          : null;

    const contents = Array.isArray(inner.contents) ? inner.contents : null;
    const tools = Array.isArray(inner.tools) ? inner.tools : null;
    const genConfig = (inner.generationConfig as Record<string, unknown> | undefined) ?? {};

    const sysChars =
      inner.systemInstruction !== undefined ? estimateTextChars(inner.systemInstruction) : 0;
    const contentChars = contents ? estimateTextChars(contents) : 0;

    const prompts = extractPrompts(contents, inner.systemInstruction);
    return {
      model: pathModel ?? bodyModel,
      stream: isStream,
      prompt_text: prompts.prompt_text,
      first_prompt_text: prompts.first_prompt_text,
      first_prompt_hash: prompts.first_prompt_hash,
      is_compacted: prompts.is_compacted,
      context_messages_count: contents ? contents.length : null,
      context_chars: contents || inner.systemInstruction !== undefined ? sysChars + contentChars : null,
      tools_count: tools ? tools.length : null,
      max_tokens:
        typeof genConfig.maxOutputTokens === 'number' ? genConfig.maxOutputTokens : null,
      temperature: typeof genConfig.temperature === 'number' ? genConfig.temperature : null,
    };
  },

  parseResponse(body: Buffer, isStream: boolean, ctx: NormalizerContext): Partial<ParsedResponseMeta> {
    if (body.length === 0) return {};

    const text = body.toString('utf8').trim();
    const pathModel = extractGeminiModelFromPath(ctx.path);

    const unwrap = (obj: Record<string, unknown>): Record<string, unknown> =>
      obj.response && typeof obj.response === 'object'
        ? (obj.response as Record<string, unknown>)
        : obj;

    if (!isStream && !text.startsWith('[')) {
      const json = safeJsonParse(body);
      if (!json) return {};
      const inner = unwrap(json);
      return {
        model: typeof inner.modelVersion === 'string' ? inner.modelVersion : pathModel ?? undefined,
        ...(extractGeminiUsage(inner) ?? {}),
        stop_reason: extractGeminiStopReason(inner),
      };
    }

    // Handle SSE (?alt=sse) or chunked JSON array stream ([{...},{...}])
    const result: Partial<ParsedResponseMeta> = { model: pathModel ?? undefined };

    if (text.startsWith('[')) {
      try {
        const arr = JSON.parse(text) as Array<Record<string, unknown>>;
        for (const item of arr) {
          const inner = unwrap(item);
          if (typeof inner.modelVersion === 'string') result.model = inner.modelVersion;
          const usage = extractGeminiUsage(inner);
          if (usage) Object.assign(result, usage);
          const stop = extractGeminiStopReason(inner);
          if (stop) result.stop_reason = stop;
        }
        return result;
      } catch {
        return result;
      }
    }

    const events = parseSseEvents(text);
    for (const ev of events) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const inner = unwrap(obj);
      if (typeof inner.modelVersion === 'string') result.model = inner.modelVersion;
      const usage = extractGeminiUsage(inner);
      if (usage) Object.assign(result, usage);
      const stop = extractGeminiStopReason(inner);
      if (stop) result.stop_reason = stop;
    }

    return result;
  },
};
