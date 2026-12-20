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

export const anthropicNormalizerPlugin: TokenNormalizerPlugin = {
  name: 'anthropic',
  provider: 'anthropic',

  matches(ctx: NormalizerContext): boolean {
    const h = ctx.host.toLowerCase();
    return (
      h.includes('anthropic.com') ||
      ctx.path.startsWith('/v1/messages') ||
      typeof ctx.requestHeaders['anthropic-version'] === 'string'
    );
  },

  parseRequest(body: Buffer, ctx: NormalizerContext): Partial<ParsedRequestMeta> {
    if (ctx.requestTruncated) {
      return extractFallbackRequestMeta(body);
    }
    const json = safeJsonParse(body);
    if (!json) return extractFallbackRequestMeta(body);

    const messages = Array.isArray(json.messages) ? json.messages : null;
    const tools = Array.isArray(json.tools) ? json.tools : null;
    const systemChars = json.system !== undefined ? estimateTextChars(json.system) : 0;
    const msgChars = messages ? estimateTextChars(messages) : 0;

    const prompts = extractPrompts(messages, json.system);
    return {
      model: typeof json.model === 'string' ? json.model : null,
      stream: json.stream === true,
      prompt_text: prompts.prompt_text,
      first_prompt_text: prompts.first_prompt_text,
      first_prompt_hash: prompts.first_prompt_hash,
      is_compacted: prompts.is_compacted,
      context_messages_count: messages ? messages.length : null,
      context_chars: messages || json.system !== undefined ? systemChars + msgChars : null,
      tools_count: tools ? tools.length : null,
      max_tokens: typeof json.max_tokens === 'number' ? json.max_tokens : null,
      temperature: typeof json.temperature === 'number' ? json.temperature : null,
    };
  },

  parseResponse(body: Buffer, isStream: boolean): Partial<ParsedResponseMeta> {
    if (body.length === 0) return {};

    if (!isStream) {
      const json = safeJsonParse(body);
      if (!json) return {};

      const usage = json.usage as Record<string, unknown> | undefined;
      const inputTokens = typeof usage?.input_tokens === 'number' ? usage.input_tokens : null;
      const outputTokens = typeof usage?.output_tokens === 'number' ? usage.output_tokens : null;
      const cacheRead =
        typeof usage?.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : null;
      const cacheWrite =
        typeof usage?.cache_creation_input_tokens === 'number'
          ? usage.cache_creation_input_tokens
          : null;

      const totalTokens =
        inputTokens !== null || outputTokens !== null
          ? (inputTokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (outputTokens ?? 0)
          : null;

      return {
        model: typeof json.model === 'string' ? json.model : undefined,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        reasoning_tokens: null,
        total_tokens: totalTokens,
        stop_reason: typeof json.stop_reason === 'string' ? json.stop_reason : null,
      };
    }

    // SSE stream parsing: merge message_start + message_delta without overwriting
    const events = parseSseEvents(body.toString('utf8'));
    let model: string | undefined;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let cacheRead: number | null = null;
    let cacheWrite: number | null = null;
    let stopReason: string | null = null;

    for (const ev of events) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const type = typeof obj.type === 'string' ? obj.type : ev.event;
      if (type === 'message_start' && obj.message && typeof obj.message === 'object') {
        const msg = obj.message as Record<string, unknown>;
        if (typeof msg.model === 'string') model = msg.model;
        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage) {
          if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
          if (typeof usage.cache_read_input_tokens === 'number') {
            cacheRead = usage.cache_read_input_tokens;
          }
          if (typeof usage.cache_creation_input_tokens === 'number') {
            cacheWrite = usage.cache_creation_input_tokens;
          }
          if (typeof usage.output_tokens === 'number' && outputTokens === null) {
            outputTokens = usage.output_tokens;
          }
        }
      } else if (type === 'message_delta') {
        const delta = obj.delta as Record<string, unknown> | undefined;
        if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason;
        const usage = obj.usage as Record<string, unknown> | undefined;
        if (usage) {
          if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
          if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
        }
      }
    }

    const totalTokens =
      inputTokens !== null || outputTokens !== null
        ? (inputTokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (outputTokens ?? 0)
        : null;

    return {
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      reasoning_tokens: null,
      total_tokens: totalTokens,
      stop_reason: stopReason,
    };
  },
};
