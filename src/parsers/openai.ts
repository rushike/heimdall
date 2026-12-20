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
} from './types.js';

function inferOpenAiCompatibleProvider(host: string): string {
  const h = host.toLowerCase();
  if (h.includes('openrouter.ai')) return 'openrouter';
  if (h.includes('githubcopilot.com') || h.includes('copilot-proxy.githubusercontent.com')) return 'copilot';
  if (h.includes('groq.com')) return 'groq';
  if (h.includes('together.xyz')) return 'together';
  if (h.includes('mistral.ai')) return 'mistral';
  if (h.includes('deepseek.com')) return 'deepseek';
  if (h.includes('openai.com')) return 'openai';
  return 'openai-compatible';
}

function extractUsageFromOpenAiObj(obj: Record<string, unknown>): Partial<ParsedResponseMeta> | null {
  // Responses API nests usage inside `response.usage` on `response.completed`
  const responseObj =
    obj.response && typeof obj.response === 'object' ? (obj.response as Record<string, unknown>) : null;
  const usageRaw = obj.usage ?? responseObj?.usage;
  if (!usageRaw || typeof usageRaw !== 'object') return null;

  const usage = usageRaw as Record<string, unknown>;
  const inputTokens =
    typeof usage.prompt_tokens === 'number'
      ? usage.prompt_tokens
      : typeof usage.input_tokens === 'number'
        ? usage.input_tokens
        : null;
  const outputTokens =
    typeof usage.completion_tokens === 'number'
      ? usage.completion_tokens
      : typeof usage.output_tokens === 'number'
        ? usage.output_tokens
        : null;

  const promptDetails =
    (usage.prompt_tokens_details as Record<string, unknown> | undefined) ??
    (usage.input_tokens_details as Record<string, unknown> | undefined);
  const completionDetails =
    (usage.completion_tokens_details as Record<string, unknown> | undefined) ??
    (usage.output_tokens_details as Record<string, unknown> | undefined);

  const cacheRead =
    typeof promptDetails?.cached_tokens === 'number' ? promptDetails.cached_tokens : null;
  const reasoning =
    typeof completionDetails?.reasoning_tokens === 'number' ? completionDetails.reasoning_tokens : null;

  // OpenAI's prompt_tokens already includes cached_tokens and completion_tokens already includes reasoning_tokens
  const totalTokens =
    typeof usage.total_tokens === 'number'
      ? usage.total_tokens
      : inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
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

/**
 * Default OpenAI-compatible normalizer (used as the fallback when no
 * specialized TokenNormalizerPlugin claims the request).
 */
export const openaiNormalizer: TokenNormalizerPlugin = {
  name: 'openai-default',
  provider: 'openai',

  matches(_ctx: NormalizerContext): boolean {
    return true;
  },

  resolveProvider(ctx: NormalizerContext): string {
    return inferOpenAiCompatibleProvider(ctx.host);
  },

  parseRequest(body: Buffer, ctx: NormalizerContext): Partial<ParsedRequestMeta> {
    if (ctx.requestTruncated) {
      return extractFallbackRequestMeta(body);
    }
    const json = safeJsonParse(body);
    if (!json) return extractFallbackRequestMeta(body);

    const messages = Array.isArray(json.messages) ? json.messages : null;
    const input = json.input;
    const tools = Array.isArray(json.tools) ? json.tools : null;

    let contextCount: number | null = null;
    let contextChars: number | null = null;

    if (messages) {
      contextCount = messages.length;
      contextChars = estimateTextChars(messages);
    } else if (input !== undefined) {
      contextCount = Array.isArray(input) ? input.length : 1;
      contextChars = estimateTextChars(input);
    }

    const maxTokens =
      typeof json.max_completion_tokens === 'number'
        ? json.max_completion_tokens
        : typeof json.max_tokens === 'number'
          ? json.max_tokens
          : typeof json.max_output_tokens === 'number'
            ? json.max_output_tokens
            : null;

    const prompts = extractPrompts(messages ?? input, json.instructions);
    return {
      model: typeof json.model === 'string' ? json.model : null,
      stream: json.stream === true,
      prompt_text: prompts.prompt_text,
      first_prompt_text: prompts.first_prompt_text,
      first_prompt_hash: prompts.first_prompt_hash,
      is_compacted: prompts.is_compacted,
      context_messages_count: contextCount,
      context_chars: contextChars,
      tools_count: tools ? tools.length : null,
      max_tokens: maxTokens,
      temperature: typeof json.temperature === 'number' ? json.temperature : null,
    };
  },

  parseResponse(body: Buffer, isStream: boolean): Partial<ParsedResponseMeta> {
    if (body.length === 0) return {};

    if (!isStream) {
      const json = safeJsonParse(body);
      if (!json) return {};

      const usage = extractUsageFromOpenAiObj(json);
      const choices = Array.isArray(json.choices) ? json.choices : null;
      const firstChoice = choices?.[0] as Record<string, unknown> | undefined;
      const stopReason =
        typeof firstChoice?.finish_reason === 'string'
          ? firstChoice.finish_reason
          : typeof json.status === 'string'
            ? json.status
            : null;

      return {
        model: typeof json.model === 'string' ? json.model : undefined,
        ...(usage ?? {}),
        stop_reason: stopReason,
      };
    }

    // SSE stream parsing
    const text = body.toString('utf8');
    const events = parseSseEvents(text);
    const result: Partial<ParsedResponseMeta> = {};

    for (const ev of events) {
      if (ev.data === '[DONE]') continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (typeof obj.model === 'string') {
        result.model = obj.model;
      } else if (obj.response && typeof (obj.response as Record<string, unknown>).model === 'string') {
        result.model = (obj.response as Record<string, unknown>).model as string;
      }

      const choices = Array.isArray(obj.choices) ? obj.choices : null;
      const firstChoice = choices?.[0] as Record<string, unknown> | undefined;
      if (typeof firstChoice?.finish_reason === 'string') {
        result.stop_reason = firstChoice.finish_reason;
      }

      const usage = extractUsageFromOpenAiObj(obj);
      if (usage) {
        Object.assign(result, usage);
      }
    }

    return result;
  },
};
