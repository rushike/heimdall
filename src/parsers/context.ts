import type { HeimdallDB } from '../db/sqlite.js';
import { extractPrompts, parseSseEvents, safeJsonParse } from './types.js';

export interface EntireContextResult {
  request_id: string;
  context_text: string | null;
  prompt_text: string | null;
  first_prompt_text: string | null;
  is_compacted: boolean;
  message_blocks: string[];
  assistant_text: string | null;
  request_truncated: boolean;
  response_truncated: boolean;
}

function extractGeminiAssistantFromObj(obj: Record<string, unknown>): string {
  const inner =
    obj.response && typeof obj.response === 'object'
      ? (obj.response as Record<string, unknown>)
      : obj;
  const candidates = Array.isArray(inner.candidates) ? inner.candidates : null;
  const first = candidates?.[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : null;
  if (!parts) return '';
  let out = '';
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.thought === true) continue;
    if (typeof p.text === 'string') {
      out += p.text;
    }
  }
  return out;
}

function extractOpenAiAssistantFromObj(obj: Record<string, unknown>): string {
  const choices = Array.isArray(obj.choices) ? obj.choices : null;
  const first = choices?.[0] as Record<string, unknown> | undefined;
  if (first) {
    const delta = first.delta as Record<string, unknown> | undefined;
    if (typeof delta?.content === 'string') return delta.content;
    const msg = first.message as Record<string, unknown> | undefined;
    if (typeof msg?.content === 'string') return msg.content;
    if (typeof first.text === 'string') return first.text;
  }
  // OpenAI Responses API delta/output
  if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
    return obj.delta;
  }
  if (typeof obj.output_text === 'string') return obj.output_text;
  return '';
}

function extractAnthropicAssistantFromObj(obj: Record<string, unknown>, isStream: boolean): string {
  if (!isStream) {
    const content = Array.isArray(obj.content) ? obj.content : null;
    if (!content) return '';
    return content
      .map((block) =>
        block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string'
          ? ((block as Record<string, unknown>).text as string)
          : '',
      )
      .join('');
  }
  if (obj.type === 'content_block_delta') {
    const delta = obj.delta as Record<string, unknown> | undefined;
    if (typeof delta?.text === 'string') return delta.text;
  }
  return '';
}

export function extractAssistantText(
  provider: string,
  responseBody: Buffer | null | undefined,
  isStream = false,
): string | null {
  if (!responseBody || responseBody.length === 0) return null;
  const raw = responseBody.toString('utf8').trim();
  if (!raw) return null;

  const p = provider.toLowerCase();
  const extractObj = (obj: Record<string, unknown>, streaming: boolean): string => {
    if (p === 'gemini') return extractGeminiAssistantFromObj(obj);
    if (p === 'anthropic') return extractAnthropicAssistantFromObj(obj, streaming);
    return extractOpenAiAssistantFromObj(obj);
  };

  // Non-streaming JSON or Gemini chunked JSON array
  if (raw.startsWith('{') && !isStream) {
    const obj = safeJsonParse(responseBody);
    if (!obj) return null;
    const text = extractObj(obj, false).trim();
    return text || null;
  }
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw) as Array<Record<string, unknown>>;
      const text = arr.map((item) => extractObj(item, true)).join('').trim();
      return text || null;
    } catch {
      return null;
    }
  }

  // SSE stream
  const events = parseSseEvents(raw);
  if (events.length === 0) {
    const obj = safeJsonParse(responseBody);
    if (!obj) return null;
    const text = extractObj(obj, false).trim();
    return text || null;
  }

  const pieces: string[] = [];
  for (const ev of events) {
    if (ev.data === '[DONE]') continue;
    try {
      const obj = JSON.parse(ev.data) as Record<string, unknown>;
      const piece = extractObj(obj, true);
      if (piece) pieces.push(piece);
    } catch {
      // Ignore malformed SSE event chunks
    }
  }
  const joined = pieces.join('').trim();
  return joined || null;
}

export function extractContextFromRaw(params: {
  provider: string;
  requestBody: Buffer | null;
  responseBody?: Buffer | null;
  isStream?: boolean;
  includeResponse?: boolean;
}): Omit<EntireContextResult, 'request_id' | 'request_truncated' | 'response_truncated'> {
  const empty = {
    context_text: null,
    prompt_text: null,
    first_prompt_text: null,
    is_compacted: false,
    message_blocks: [] as string[],
    assistant_text: params.includeResponse
      ? extractAssistantText(params.provider, params.responseBody, params.isStream)
      : null,
  };

  if (!params.requestBody || params.requestBody.length === 0) {
    return empty;
  }

  const json = safeJsonParse(params.requestBody);
  if (!json) {
    return empty;
  }

  const p = params.provider.toLowerCase();
  let prompts;
  if (p === 'gemini') {
    const inner =
      json.request && typeof json.request === 'object'
        ? (json.request as Record<string, unknown>)
        : json;
    const contents = Array.isArray(inner.contents) ? inner.contents : null;
    prompts = extractPrompts(contents, inner.systemInstruction);
  } else if (p === 'anthropic') {
    const messages = Array.isArray(json.messages) ? json.messages : null;
    prompts = extractPrompts(messages, json.system);
  } else {
    const messages = Array.isArray(json.messages) ? json.messages : null;
    prompts = extractPrompts(messages ?? json.input, json.instructions);
  }

  return {
    context_text: prompts.context_text,
    prompt_text: prompts.prompt_text,
    first_prompt_text: prompts.first_prompt_text,
    is_compacted: prompts.is_compacted,
    message_blocks: prompts.message_blocks,
    assistant_text: params.includeResponse
      ? extractAssistantText(params.provider, params.responseBody, params.isStream)
      : null,
  };
}

/**
 * Extracts structured conversation context on demand from a row's stored raw
 * `request_refs` (and optionally `assistant_text` from `response_refs`).
 * Returns `null` if the row does not exist or has no `request_refs`.
 */
export function getEntireContext(
  db: HeimdallDB,
  id: string,
  opts: { includeResponse?: boolean } = {},
): EntireContextResult | null {
  const raw = db.getRawBodies(id);
  if (!raw || !raw.requestBody) return null;

  const extracted = extractContextFromRaw({
    provider: raw.provider,
    requestBody: raw.requestBody,
    responseBody: raw.responseBody,
    isStream: raw.stream,
    includeResponse: opts.includeResponse ?? true,
  });

  return {
    request_id: id,
    ...extracted,
    request_truncated: raw.requestTruncated,
    response_truncated: raw.responseTruncated,
  };
}
