import { generateUuidV7 } from '../utils/uuidv7.js';
import type { RawExchange } from '../proxy/forward.js';
import { openaiNormalizer } from './openai.js';
import { anthropicNormalizerPlugin } from './plugins/anthropic.js';
import { geminiNormalizerPlugin } from './plugins/gemini.js';
import {
  detectClientHint,
  extractConversationMeta,
  type NormalizerContext,
  type TokenNormalizerPlugin,
  type TrackedEvent,
} from './types.js';

export class TokenNormalizerRegistry {
  private readonly plugins: TokenNormalizerPlugin[] = [];
  private readonly defaultNormalizer: TokenNormalizerPlugin;

  constructor(defaultNormalizer: TokenNormalizerPlugin = openaiNormalizer) {
    this.defaultNormalizer = defaultNormalizer;
  }

  /**
   * Register a non-default TokenNormalizerPlugin into the main normalization flow.
   * Newly registered plugins are checked in registration order before falling back
   * to the default OpenAI-compatible normalizer.
   */
  register(plugin: TokenNormalizerPlugin): void {
    const existingIdx = this.plugins.findIndex((p) => p.name === plugin.name);
    if (existingIdx !== -1) {
      this.plugins[existingIdx] = plugin;
    } else {
      this.plugins.push(plugin);
    }
  }

  unregister(name: string): boolean {
    const idx = this.plugins.findIndex((p) => p.name === name);
    if (idx === -1) return false;
    this.plugins.splice(idx, 1);
    return true;
  }

  listPlugins(): string[] {
    return [...this.plugins.map((p) => p.name), this.defaultNormalizer.name];
  }

  resolve(ctx: NormalizerContext): TokenNormalizerPlugin {
    for (const plugin of this.plugins) {
      try {
        if (plugin.matches(ctx)) return plugin;
      } catch {
        // Ignore faulty plugin matcher and continue
      }
    }
    return this.defaultNormalizer;
  }

  normalize(exchange: RawExchange): TrackedEvent {
    const ctx: NormalizerContext = {
      host: exchange.host,
      path: exchange.sanitizedPath,
      method: exchange.method,
      requestHeaders: exchange.requestHeaders,
      responseHeaders: exchange.responseHeaders,
      requestTruncated: exchange.requestTruncated,
      responseTruncated: exchange.responseTruncated,
    };

    const plugin = this.resolve(ctx);
    const provider = plugin.resolveProvider ? plugin.resolveProvider(ctx) : plugin.provider;

    let reqMeta: ReturnType<TokenNormalizerPlugin['parseRequest']> = {};
    try {
      reqMeta = plugin.parseRequest(exchange.requestBody, ctx);
    } catch {
      reqMeta = {};
    }

    const contentType = String(exchange.responseHeaders['content-type'] || '').toLowerCase();
    const isStream = Boolean(reqMeta.stream) || contentType.includes('text/event-stream');

    let resMeta: ReturnType<TokenNormalizerPlugin['parseResponse']> = {};
    try {
      resMeta = plugin.parseResponse(exchange.responseBody, isStream, ctx);
    } catch {
      resMeta = {};
    }

    let reqJson: Record<string, unknown> | null = null;
    if (exchange.requestBody.length > 0) {
      try {
        const parsed = JSON.parse(exchange.requestBody.toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          reqJson = parsed as Record<string, unknown>;
        }
      } catch {
        reqJson = null;
      }
    }
    const { conversation_id: nativeConvId } = extractConversationMeta(
      exchange.requestHeaders,
      reqJson,
    );

    return {
      id: generateUuidV7(exchange.startTime),
      timestamp: exchange.startTime,
      routing_mode: exchange.routingMode,
      client_hint: detectClientHint(exchange.requestHeaders),
      provider,
      host: exchange.host,
      path: exchange.sanitizedPath,
      method: exchange.method,
      model: resMeta.model ?? reqMeta.model ?? null,
      stream: isStream,
      conv_id: nativeConvId,
      conv_tag: null,
      prompt_text: reqMeta.prompt_text ?? null,
      first_prompt_text: reqMeta.first_prompt_text ?? null,
      first_prompt_hash: reqMeta.first_prompt_hash ?? null,
      is_compacted: reqMeta.is_compacted ?? false,
      status_code: exchange.statusCode,
      latency_ms: Math.max(0, exchange.endTime - exchange.startTime),
      ttft_ms:
        exchange.firstByteTime !== null
          ? Math.max(0, exchange.firstByteTime - exchange.startTime)
          : null,
      input_tokens: resMeta.input_tokens ?? null,
      output_tokens: resMeta.output_tokens ?? null,
      cache_read_tokens: resMeta.cache_read_tokens ?? null,
      cache_write_tokens: resMeta.cache_write_tokens ?? null,
      reasoning_tokens: resMeta.reasoning_tokens ?? null,
      total_tokens: resMeta.total_tokens ?? null,
      context_messages_count: reqMeta.context_messages_count ?? null,
      context_chars: reqMeta.context_chars ?? null,
      tools_count: reqMeta.tools_count ?? null,
      max_tokens: reqMeta.max_tokens ?? null,
      temperature: reqMeta.temperature ?? null,
      request_bytes: exchange.requestBytes,
      response_bytes: exchange.responseBytes,
      stop_reason: resMeta.stop_reason ?? null,
      error_message: exchange.errorMessage,
    };
  }
}

export function createDefaultRegistry(): TokenNormalizerRegistry {
  const registry = new TokenNormalizerRegistry(openaiNormalizer);
  registry.register(anthropicNormalizerPlugin);
  registry.register(geminiNormalizerPlugin);
  return registry;
}

export const defaultNormalizerRegistry = createDefaultRegistry();

export function registerNormalizer(plugin: TokenNormalizerPlugin): void {
  defaultNormalizerRegistry.register(plugin);
}

export * from './types.js';
export * from './context.js';
export { openaiNormalizer } from './openai.js';
export { anthropicNormalizerPlugin } from './plugins/anthropic.js';
export { geminiNormalizerPlugin } from './plugins/gemini.js';
