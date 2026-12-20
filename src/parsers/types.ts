import crypto from 'node:crypto';
import type http from 'node:http';
import type { RoutingMode } from '../proxy/forward.js';

export interface TrackedEvent {
  id: string;
  timestamp: number;
  routing_mode: RoutingMode;
  client_hint: string;
  provider: string;
  host: string;
  path: string;
  method: string;
  model: string | null;
  stream: boolean;
  conv_id?: string | null;
  conv_tag: string | null;
  prompt_text?: string | null;
  first_prompt_text?: string | null;
  first_prompt_hash?: string | null;
  context_text?: string | null;
  is_compacted?: boolean;
  status_code: number;
  latency_ms: number;
  ttft_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  context_messages_count: number | null;
  context_chars: number | null;
  tools_count: number | null;
  max_tokens: number | null;
  temperature: number | null;
  request_bytes: number;
  response_bytes: number;
  stop_reason: string | null;
  error_message: string | null;
  metadata_json?: string | null;
}

export interface NormalizerContext {
  host: string;
  path: string;
  method: string;
  requestHeaders: http.IncomingHttpHeaders;
  responseHeaders: http.IncomingHttpHeaders;
  requestTruncated: boolean;
  responseTruncated: boolean;
}

export interface ParsedRequestMeta {
  model: string | null;
  stream: boolean;
  prompt_text?: string | null;
  first_prompt_text?: string | null;
  first_prompt_hash?: string | null;
  context_text?: string | null;
  is_compacted?: boolean;
  context_messages_count: number | null;
  context_chars: number | null;
  tools_count: number | null;
  max_tokens: number | null;
  temperature: number | null;
}

export interface ParsedResponseMeta {
  model?: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  stop_reason: string | null;
}

export interface TokenNormalizerPlugin {
  readonly name: string;
  readonly provider: string;
  matches(ctx: NormalizerContext): boolean;
  resolveProvider?(ctx: NormalizerContext): string;
  parseRequest(body: Buffer, ctx: NormalizerContext): Partial<ParsedRequestMeta>;
  parseResponse(body: Buffer, isStream: boolean, ctx: NormalizerContext): Partial<ParsedResponseMeta>;
}

export function safeJsonParse(buf: Buffer): Record<string, unknown> | null {
  if (buf.length === 0) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Lightweight fallback when a request exceeds maxInspectBytes
 * so we still capture model & stream flags without full JSON.parse.
 */
export function extractFallbackRequestMeta(buf: Buffer): Partial<ParsedRequestMeta> {
  const head = buf.subarray(0, 64 * 1024).toString('utf8');
  const modelMatch = head.match(/"model"\s*:\s*"([^"]+)"/);
  const streamMatch = head.match(/"stream"\s*:\s*(true|false)/);
  return {
    model: modelMatch ? modelMatch[1] : null,
    stream: streamMatch ? streamMatch[1] === 'true' : false,
  };
}

export interface SseEvent {
  event: string | null;
  data: string;
}

export function parseSseEvents(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  const lines = text.split(/\r?\n/);
  let currentEvent: string | null = null;
  let dataLines: string[] = [];

  for (const line of lines) {
    if (line === '') {
      if (dataLines.length > 0) {
        events.push({ event: currentEvent, data: dataLines.join('\n') });
        currentEvent = null;
        dataLines = [];
      }
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length > 0) {
    events.push({ event: currentEvent, data: dataLines.join('\n') });
  }

  return events;
}

export function estimateTextChars(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += estimateTextChars(item);
    return sum;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text.length;
    if (typeof obj.content === 'string') return obj.content.length;
    if (obj.content !== undefined) return estimateTextChars(obj.content);
    if (obj.parts !== undefined) return estimateTextChars(obj.parts);
    return JSON.stringify(obj).length;
  }
  return 0;
}

export function extractFirstUserText(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.role && obj.role !== 'user') continue;
    const raw =
      typeof obj.content === 'string'
        ? obj.content
        : Array.isArray(obj.parts)
          ? obj.parts.map((p) => (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, unknown>).text : '')).join(' ')
          : Array.isArray(obj.content)
            ? obj.content.map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string' ? (c as Record<string, unknown>).text : '')).join(' ')
            : '';
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
    }
  }
  return null;
}

export function extractConversationMeta(
  headers: http.IncomingHttpHeaders,
  json: Record<string, unknown> | null,
  fallbackItems?: unknown,
): { conversation_id: string | null; conversation_title: string | null } {
  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;

  const meta =
    json?.metadata && typeof json.metadata === 'object'
      ? (json.metadata as Record<string, unknown>)
      : null;

  const conversation_id =
    str(headers['x-proxy-conversation-id']) ??
    str(headers['x-conversation-id']) ??
    str(headers['x-cascade-id']) ??
    str(headers['x-session-id']) ??
    str(json?.conversation_id) ??
    str(json?.conversationId) ??
    str(json?.cascade_id) ??
    str(json?.cascadeId) ??
    str(json?.session_id) ??
    str(json?.sessionId) ??
    str(json?.user_prompt_id) ??
    str(meta?.conversation_id) ??
    str(meta?.conversationId) ??
    str(meta?.cascade_id) ??
    str(meta?.session_id) ??
    null;

  const conversation_title =
    str(headers['x-conversation-title']) ??
    str(headers['x-title']) ??
    str(json?.conversation_title) ??
    str(json?.title) ??
    str(meta?.title) ??
    extractFirstUserText(fallbackItems) ??
    null;

  return { conversation_id, conversation_title };
}

export interface ExtractedPrompts {
  first_prompt_text: string | null;
  first_prompt_hash: string | null;
  prompt_text: string | null;
  context_text: string | null;
  message_blocks: string[];
  is_compacted: boolean;
}

const CONTEXT_SUMMARY_RE = /<CONTEXT_SUMMARY>/i;
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
const ADDITIONAL_METADATA_RE = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi;
const USER_RULES_RE = /<user_rules>[\s\S]*?<\/user_rules>/gi;

function extractItemText(item: unknown): string {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  const obj = item as Record<string, unknown>;
  if (typeof obj.content === 'string') return obj.content;
  if (Array.isArray(obj.parts)) {
    return obj.parts
      .map((p) =>
        p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string'
          ? (p as Record<string, unknown>).text
          : '',
      )
      .join(' ');
  }
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((c) =>
        c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string'
          ? (c as Record<string, unknown>).text
          : '',
      )
      .join(' ');
  }
  return '';
}

function canonicalizePrompt(raw: string): { text: string; isCompacted: boolean } {
  const isCompacted = CONTEXT_SUMMARY_RE.test(raw);
  let text = raw;
  const userReqMatches = [...text.matchAll(USER_REQUEST_RE)];
  if (userReqMatches.length > 0) {
    const last = userReqMatches[userReqMatches.length - 1];
    if (last?.[1] !== undefined) {
      text = last[1];
    }
  }
  text = text.replace(ADDITIONAL_METADATA_RE, '').replace(USER_RULES_RE, '');
  text = text.replace(/\s+/g, ' ').trim();
  return { text, isCompacted };
}

export function extractPrompts(items: unknown, system?: unknown): ExtractedPrompts {
  const sections: string[] = [];
  if (system !== undefined && system !== null) {
    const sysText = extractItemText(system).trim();
    if (sysText) sections.push(`[system]\n${sysText}`);
  }

  if (typeof items === 'string') {
    const raw = items.trim();
    if (!raw) {
      return {
        first_prompt_text: null,
        first_prompt_hash: null,
        prompt_text: null,
        context_text: sections.length > 0 ? sections.join('\n\n') : null,
        message_blocks: sections,
        is_compacted: false,
      };
    }
    sections.push(`[user]\n${raw}`);
    const canon = canonicalizePrompt(raw);
    return {
      first_prompt_text: canon.text || null,
      first_prompt_hash: canon.text
        ? crypto.createHash('sha256').update(canon.text, 'utf8').digest('hex').slice(0, 16)
        : null,
      prompt_text: raw,
      context_text: sections.join('\n\n'),
      message_blocks: sections,
      is_compacted: canon.isCompacted,
    };
  }

  if (!Array.isArray(items)) {
    return {
      first_prompt_text: null,
      first_prompt_hash: null,
      prompt_text: null,
      context_text: sections.length > 0 ? sections.join('\n\n') : null,
      message_blocks: sections,
      is_compacted: false,
    };
  }

  let firstRaw: string | null = null;
  let lastRaw: string | null = null;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const role = typeof obj.role === 'string' ? obj.role : 'user';
    const raw = extractItemText(obj).trim();
    if (raw) {
      sections.push(`[${role}]\n${raw}`);
    }
    if (role !== 'user') continue;
    if (!raw) continue;
    if (firstRaw === null) firstRaw = raw;
    lastRaw = raw;
  }

  const contextText = sections.length > 0 ? sections.join('\n\n') : null;

  if (!firstRaw) {
    return {
      first_prompt_text: null,
      first_prompt_hash: null,
      prompt_text: null,
      context_text: contextText,
      message_blocks: sections,
      is_compacted: false,
    };
  }

  const canon = canonicalizePrompt(firstRaw);
  const firstPromptText = canon.text || null;
  const firstPromptHash = firstPromptText
    ? crypto.createHash('sha256').update(firstPromptText, 'utf8').digest('hex').slice(0, 16)
    : null;

  return {
    first_prompt_text: firstPromptText,
    first_prompt_hash: firstPromptHash,
    prompt_text: lastRaw,
    context_text: contextText,
    message_blocks: sections,
    is_compacted: canon.isCompacted,
  };
}

export function detectClientHint(headers: http.IncomingHttpHeaders): string {
  const explicit = headers['x-proxy-client'];
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim().toLowerCase();

  const xTitle = typeof headers['x-title'] === 'string' ? headers['x-title'].toLowerCase() : '';
  const referer = typeof headers['http-referer'] === 'string' ? headers['http-referer'].toLowerCase() : '';
  const ua = typeof headers['user-agent'] === 'string' ? headers['user-agent'].toLowerCase() : '';
  const combined = `${xTitle} ${referer} ${ua}`;

  if (combined.includes('claude-code') || combined.includes('claude-cli')) return 'claude-code';
  if (combined.includes('codex')) return 'codex';
  if (combined.includes('copilot')) return 'copilot';
  if (combined.includes('antigravity')) return 'antigravity';
  if (combined.includes('cursor')) return 'cursor';
  if (combined.includes('vscode') || combined.includes('visual studio code')) return 'vscode';
  if (combined.includes('curl/')) return 'curl';
  if (combined.includes('python-httpx') || combined.includes('python-requests') || combined.includes('openai/python')) {
    return 'python-sdk';
  }
  if (combined.includes('openai/js') || combined.includes('anthropic/js') || combined.includes('undici') || combined.includes('node')) {
    return 'node-sdk';
  }

  return ua ? ua.split(/[\s/]/)[0] || 'unknown' : 'unknown';
}
