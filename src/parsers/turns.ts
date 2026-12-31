import crypto from 'node:crypto';
import type { HeimdallDB } from '../db/sqlite.js';
import { parseSseEvents, safeJsonParse } from './types.js';

export type TurnBlockKind =
  | 'system'
  | 'user'
  | 'thinking'
  | 'redacted_thinking'
  | 'assistant_text'
  | 'tool_call'
  | 'tool_result'
  | 'other';

export interface TurnBlock {
  kind: TurnBlockKind;
  role: string;
  /** Stable fingerprint for prefix-diffing against the previous request. */
  hash: string;
  /** Tool name or metadata label when applicable (e.g. `read_file`). */
  label?: string;
  /** Readable text or formatted JSON payload. */
  text: string;
  /** True when content was opaque/encrypted (signature / redacted). */
  redacted?: boolean;
}

export interface TurnDeltaResult {
  request_id: string;
  prev_request_id: string | null;
  match_mode: 'conv_id' | 'prefix_fallback' | 'none';
  common_prefix_blocks: number;
  total_request_blocks: number;
  /** Blocks appended in this request relative to prev (or tail if no prev). */
  new_request_blocks: TurnBlock[];
  /** Reasoning, tool calls, and visible text returned by this request's response. */
  response_blocks: TurnBlock[];
  /** Convenience flags for UI badges. */
  has_new_reasoning: boolean;
  has_response_reasoning: boolean;
  request_truncated: boolean;
  response_truncated: boolean;
}

function hashBlock(kind: TurnBlockKind, role: string, label: string | undefined, text: string): string {
  return crypto
    .createHash('sha256')
    .update(`${kind}\0${role}\0${label ?? ''}\0${text}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function makeBlock(
  kind: TurnBlockKind,
  role: string,
  text: string,
  opts?: { label?: string; redacted?: boolean },
): TurnBlock {
  const normalized = text.trim();
  return {
    kind,
    role,
    label: opts?.label,
    text: normalized,
    redacted: opts?.redacted,
    hash: hashBlock(kind, role, opts?.label, normalized),
  };
}

function formatPayload(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    const texts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        texts.push(item);
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string') {
          texts.push(obj.text);
        } else {
          texts.push(JSON.stringify(obj, null, 2));
        }
      }
    }
    return texts.join('\n');
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function prettyJsonIfPossible(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function extractGeminiPartBlocks(role: string, parts: unknown[]): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.thought === true && typeof p.text === 'string' && p.text.trim()) {
      blocks.push(makeBlock('thinking', role, p.text));
      continue;
    }
    if (p.functionCall && typeof p.functionCall === 'object') {
      const fc = p.functionCall as Record<string, unknown>;
      const name = typeof fc.name === 'string' ? fc.name : 'function_call';
      blocks.push(makeBlock('tool_call', role, formatPayload(fc.args ?? {}), { label: name }));
      continue;
    }
    if (p.functionResponse && typeof p.functionResponse === 'object') {
      const fr = p.functionResponse as Record<string, unknown>;
      const name = typeof fr.name === 'string' ? fr.name : 'function_response';
      blocks.push(makeBlock('tool_result', role, formatPayload(fr.response ?? {}), { label: name }));
      continue;
    }
    if (typeof p.text === 'string' && p.text.trim()) {
      const kind: TurnBlockKind =
        role === 'model' || role === 'assistant'
          ? 'assistant_text'
          : role === 'system'
            ? 'system'
            : 'user';
      blocks.push(makeBlock(kind, role, p.text));
      continue;
    }
    if (typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0 && !p.text) {
      blocks.push(
        makeBlock(
          'redacted_thinking',
          role,
          `thoughtSignature (encrypted, ${p.thoughtSignature.length} chars)`,
          { redacted: true },
        ),
      );
    }
  }
  return blocks;
}

function extractAnthropicContentBlocks(role: string, content: unknown): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  if (typeof content === 'string') {
    if (content.trim()) {
      blocks.push(makeBlock(role === 'assistant' ? 'assistant_text' : role === 'system' ? 'system' : 'user', role, content));
    }
    return blocks;
  }
  if (!Array.isArray(content)) return blocks;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    const type = typeof b.type === 'string' ? b.type : '';
    if (type === 'thinking') {
      const text = typeof b.thinking === 'string' ? b.thinking : '';
      if (text.trim()) {
        blocks.push(makeBlock('thinking', role, text));
      } else if (typeof b.signature === 'string') {
        blocks.push(
          makeBlock('redacted_thinking', role, `thinking signature (encrypted, ${b.signature.length} chars)`, {
            redacted: true,
          }),
        );
      }
      continue;
    }
    if (type === 'redacted_thinking') {
      const len = typeof b.data === 'string' ? b.data.length : 0;
      blocks.push(
        makeBlock('redacted_thinking', role, `redacted_thinking (encrypted, ${len} chars)`, { redacted: true }),
      );
      continue;
    }
    if (type === 'tool_use') {
      const name = typeof b.name === 'string' ? b.name : 'tool_use';
      blocks.push(makeBlock('tool_call', role, formatPayload(b.input ?? {}), { label: name }));
      continue;
    }
    if (type === 'tool_result') {
      const label = typeof b.tool_use_id === 'string' ? b.tool_use_id : 'tool_result';
      blocks.push(makeBlock('tool_result', role, formatPayload(b.content ?? ''), { label }));
      continue;
    }
    if (type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      blocks.push(makeBlock(role === 'assistant' ? 'assistant_text' : role === 'system' ? 'system' : 'user', role, b.text));
      continue;
    }
    blocks.push(makeBlock('other', role, formatPayload(b), { label: type || undefined }));
  }
  return blocks;
}

function extractOpenAiMessageBlocks(msg: Record<string, unknown>): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  const role = typeof msg.role === 'string' ? msg.role : 'user';
  const type = typeof msg.type === 'string' ? msg.type : '';

  // OpenAI Responses API input/output items
  if (type === 'reasoning') {
    const summaryArr = Array.isArray(msg.summary) ? msg.summary : [];
    const summaryText = summaryArr
      .map((s) =>
        s && typeof s === 'object' && typeof (s as Record<string, unknown>).text === 'string'
          ? ((s as Record<string, unknown>).text as string)
          : '',
      )
      .filter(Boolean)
      .join('\n');
    if (summaryText.trim()) {
      blocks.push(makeBlock('thinking', 'assistant', summaryText, { label: 'reasoning' }));
    } else if (typeof msg.encrypted_content === 'string') {
      blocks.push(
        makeBlock(
          'redacted_thinking',
          'assistant',
          `encrypted_content (${msg.encrypted_content.length} chars)`,
          { label: 'reasoning', redacted: true },
        ),
      );
    }
    return blocks;
  }

  if (type === 'function_call') {
    const name = typeof msg.name === 'string' ? msg.name : 'function_call';
    const rawArgs = typeof msg.arguments === 'string' ? prettyJsonIfPossible(msg.arguments) : formatPayload(msg.arguments ?? {});
    blocks.push(makeBlock('tool_call', 'assistant', rawArgs, { label: name }));
    return blocks;
  }

  if (type === 'function_call_output') {
    const label = typeof msg.call_id === 'string' ? msg.call_id : 'function_call_output';
    const out = typeof msg.output === 'string' ? prettyJsonIfPossible(msg.output) : formatPayload(msg.output ?? '');
    blocks.push(makeBlock('tool_result', 'tool', out, { label }));
    return blocks;
  }

  // OpenAI Chat Completions tool role
  if (role === 'tool') {
    const label =
      typeof msg.name === 'string'
        ? msg.name
        : typeof msg.tool_call_id === 'string'
          ? msg.tool_call_id
          : 'tool';
    blocks.push(makeBlock('tool_result', role, formatPayload(msg.content ?? ''), { label }));
    return blocks;
  }

  // Reasoning content (DeepSeek / OpenRouter / Copilot / o-series proxies)
  const reasoning =
    typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : typeof msg.reasoning === 'string'
        ? msg.reasoning
        : null;
  if (reasoning && reasoning.trim()) {
    blocks.push(makeBlock('thinking', role, reasoning, { label: 'reasoning' }));
  }

  // Content
  if (typeof msg.content === 'string' && msg.content.trim()) {
    const kind: TurnBlockKind =
      role === 'assistant' ? 'assistant_text' : role === 'system' || role === 'developer' ? 'system' : 'user';
    blocks.push(makeBlock(kind, role, msg.content));
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      const pType = typeof p.type === 'string' ? p.type : '';
      if ((pType === 'text' || pType === 'input_text' || pType === 'output_text') && typeof p.text === 'string' && p.text.trim()) {
        const kind: TurnBlockKind =
          role === 'assistant' ? 'assistant_text' : role === 'system' || role === 'developer' ? 'system' : 'user';
        blocks.push(makeBlock(kind, role, p.text));
      } else if (pType === 'thinking' && typeof p.thinking === 'string' && p.thinking.trim()) {
        blocks.push(makeBlock('thinking', role, p.thinking));
      } else if (pType === 'tool_use') {
        const name = typeof p.name === 'string' ? p.name : 'tool_use';
        blocks.push(makeBlock('tool_call', role, formatPayload(p.input ?? {}), { label: name }));
      } else if (pType === 'tool_result') {
        const label = typeof p.tool_use_id === 'string' ? p.tool_use_id : 'tool_result';
        blocks.push(makeBlock('tool_result', role, formatPayload(p.content ?? ''), { label }));
      } else {
        blocks.push(makeBlock('other', role, formatPayload(p), { label: pType || undefined }));
      }
    }
  }

  // OpenAI Chat Completions tool_calls[]
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const t = tc as Record<string, unknown>;
      const fn = t.function && typeof t.function === 'object' ? (t.function as Record<string, unknown>) : null;
      const name = typeof fn?.name === 'string' ? fn.name : typeof t.name === 'string' ? t.name : 'tool_call';
      const args =
        typeof fn?.arguments === 'string'
          ? prettyJsonIfPossible(fn.arguments)
          : formatPayload(fn?.arguments ?? t.arguments ?? {});
      blocks.push(makeBlock('tool_call', role, args, { label: name }));
    }
  }

  return blocks;
}

export function parseStructuredRequestBlocks(
  provider: string,
  requestBody: Buffer | null | undefined,
): TurnBlock[] {
  if (!requestBody || requestBody.length === 0) return [];
  const json = safeJsonParse(requestBody);
  if (!json) return [];

  const p = provider.toLowerCase();
  const blocks: TurnBlock[] = [];

  if (p === 'gemini') {
    const inner =
      json.request && typeof json.request === 'object'
        ? (json.request as Record<string, unknown>)
        : json;
    if (inner.systemInstruction && typeof inner.systemInstruction === 'object') {
      const sysParts = (inner.systemInstruction as Record<string, unknown>).parts;
      if (Array.isArray(sysParts)) {
        blocks.push(...extractGeminiPartBlocks('system', sysParts));
      }
    }
    if (Array.isArray(inner.contents)) {
      for (const item of inner.contents) {
        if (!item || typeof item !== 'object') continue;
        const c = item as Record<string, unknown>;
        const role = typeof c.role === 'string' ? c.role : 'user';
        if (Array.isArray(c.parts)) {
          blocks.push(...extractGeminiPartBlocks(role, c.parts));
        }
      }
    }
    return blocks;
  }

  if (p === 'anthropic') {
    if (json.system !== undefined && json.system !== null) {
      blocks.push(...extractAnthropicContentBlocks('system', json.system));
    }
    if (Array.isArray(json.messages)) {
      for (const item of json.messages) {
        if (!item || typeof item !== 'object') continue;
        const m = item as Record<string, unknown>;
        const role = typeof m.role === 'string' ? m.role : 'user';
        blocks.push(...extractAnthropicContentBlocks(role, m.content));
      }
    }
    return blocks;
  }

  // OpenAI Chat Completions & Responses API
  if (typeof json.instructions === 'string' && json.instructions.trim()) {
    blocks.push(makeBlock('system', 'system', json.instructions));
  }
  if (Array.isArray(json.messages)) {
    for (const item of json.messages) {
      if (item && typeof item === 'object') {
        blocks.push(...extractOpenAiMessageBlocks(item as Record<string, unknown>));
      }
    }
    return blocks;
  }
  if (typeof json.input === 'string' && json.input.trim()) {
    blocks.push(makeBlock('user', 'user', json.input));
    return blocks;
  }
  if (Array.isArray(json.input)) {
    for (const item of json.input) {
      if (typeof item === 'string' && item.trim()) {
        blocks.push(makeBlock('user', 'user', item));
      } else if (item && typeof item === 'object') {
        blocks.push(...extractOpenAiMessageBlocks(item as Record<string, unknown>));
      }
    }
  }
  return blocks;
}

function parseGeminiResponseBlocks(raw: string, isStream: boolean): TurnBlock[] {
  const extractFromObj = (obj: Record<string, unknown>): TurnBlock[] => {
    const inner =
      obj.response && typeof obj.response === 'object'
        ? (obj.response as Record<string, unknown>)
        : obj;
    const candidates = Array.isArray(inner.candidates) ? inner.candidates : null;
    const first = candidates?.[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : null;
    return parts ? extractGeminiPartBlocks('model', parts) : [];
  };

  if (raw.startsWith('{') && !isStream) {
    const obj = safeJsonParse(Buffer.from(raw, 'utf8'));
    return obj ? extractFromObj(obj) : [];
  }

  const objects: Array<Record<string, unknown>> = [];
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) objects.push(...arr);
    } catch {
      return [];
    }
  } else {
    const events = parseSseEvents(raw);
    if (events.length === 0) {
      const obj = safeJsonParse(Buffer.from(raw, 'utf8'));
      return obj ? extractFromObj(obj) : [];
    }
    for (const ev of events) {
      if (ev.data === '[DONE]') continue;
      try {
        objects.push(JSON.parse(ev.data) as Record<string, unknown>);
      } catch {
        // ignore malformed chunks
      }
    }
  }

  // Merge consecutive thinking / assistant_text chunks cleanly
  const merged: TurnBlock[] = [];
  let thinkingAcc = '';
  let textAcc = '';
  const flushThinking = () => {
    if (thinkingAcc.trim()) merged.push(makeBlock('thinking', 'model', thinkingAcc));
    thinkingAcc = '';
  };
  const flushText = () => {
    if (textAcc.trim()) merged.push(makeBlock('assistant_text', 'model', textAcc));
    textAcc = '';
  };

  for (const obj of objects) {
    for (const b of extractFromObj(obj)) {
      if (b.kind === 'thinking') {
        flushText();
        thinkingAcc += b.text;
      } else if (b.kind === 'assistant_text') {
        flushThinking();
        textAcc += b.text;
      } else {
        flushThinking();
        flushText();
        merged.push(b);
      }
    }
  }
  flushThinking();
  flushText();
  return merged;
}

function parseAnthropicResponseBlocks(raw: string, isStream: boolean): TurnBlock[] {
  if (raw.startsWith('{') && !isStream) {
    const obj = safeJsonParse(Buffer.from(raw, 'utf8'));
    if (!obj) return [];
    return extractAnthropicContentBlocks('assistant', obj.content);
  }

  const events = parseSseEvents(raw);
  if (events.length === 0) {
    const obj = safeJsonParse(Buffer.from(raw, 'utf8'));
    return obj ? extractAnthropicContentBlocks('assistant', obj.content) : [];
  }

  type AccBlock = { kind: TurnBlockKind; label?: string; text: string; redacted?: boolean };
  const byIndex = new Map<number, AccBlock>();

  for (const ev of events) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof obj.type === 'string' ? obj.type : ev.event;
    const idx = typeof obj.index === 'number' ? obj.index : 0;

    if (type === 'content_block_start' && obj.content_block && typeof obj.content_block === 'object') {
      const cb = obj.content_block as Record<string, unknown>;
      const cbType = typeof cb.type === 'string' ? cb.type : '';
      if (cbType === 'thinking') {
        byIndex.set(idx, { kind: 'thinking', text: typeof cb.thinking === 'string' ? cb.thinking : '' });
      } else if (cbType === 'redacted_thinking') {
        const len = typeof cb.data === 'string' ? cb.data.length : 0;
        byIndex.set(idx, {
          kind: 'redacted_thinking',
          text: `redacted_thinking (encrypted, ${len} chars)`,
          redacted: true,
        });
      } else if (cbType === 'tool_use') {
        byIndex.set(idx, {
          kind: 'tool_call',
          label: typeof cb.name === 'string' ? cb.name : 'tool_use',
          text: '',
        });
      } else if (cbType === 'text') {
        byIndex.set(idx, { kind: 'assistant_text', text: typeof cb.text === 'string' ? cb.text : '' });
      }
    } else if (type === 'content_block_delta' && obj.delta && typeof obj.delta === 'object') {
      const d = obj.delta as Record<string, unknown>;
      const dType = typeof d.type === 'string' ? d.type : '';
      let acc = byIndex.get(idx);
      if (dType === 'thinking_delta' && typeof d.thinking === 'string') {
        if (!acc) {
          acc = { kind: 'thinking', text: '' };
          byIndex.set(idx, acc);
        }
        acc.text += d.thinking;
      } else if (dType === 'text_delta' && typeof d.text === 'string') {
        if (!acc) {
          acc = { kind: 'assistant_text', text: '' };
          byIndex.set(idx, acc);
        }
        acc.text += d.text;
      } else if (dType === 'input_json_delta' && typeof d.partial_json === 'string') {
        if (!acc) {
          acc = { kind: 'tool_call', label: 'tool_use', text: '' };
          byIndex.set(idx, acc);
        }
        acc.text += d.partial_json;
      }
    }
  }

  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, b]) => {
      const text = b.kind === 'tool_call' ? prettyJsonIfPossible(b.text) : b.text;
      return makeBlock(b.kind, 'assistant', text, { label: b.label, redacted: b.redacted });
    })
    .filter((b) => b.text.length > 0 || b.redacted);
}

function parseOpenAiResponseBlocks(raw: string, isStream: boolean): TurnBlock[] {
  if (raw.startsWith('{') && !isStream) {
    const obj = safeJsonParse(Buffer.from(raw, 'utf8'));
    if (!obj) return [];
    const choices = Array.isArray(obj.choices) ? obj.choices : null;
    const first = choices?.[0] as Record<string, unknown> | undefined;
    if (first?.message && typeof first.message === 'object') {
      return extractOpenAiMessageBlocks(first.message as Record<string, unknown>);
    }
    if (Array.isArray(obj.output)) {
      const out: TurnBlock[] = [];
      for (const item of obj.output) {
        if (item && typeof item === 'object') {
          out.push(...extractOpenAiMessageBlocks(item as Record<string, unknown>));
        }
      }
      return out;
    }
    if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
      return [makeBlock('assistant_text', 'assistant', obj.output_text)];
    }
    return [];
  }

  const events = parseSseEvents(raw);
  if (events.length === 0) {
    return parseOpenAiResponseBlocks(raw, false);
  }

  let reasoningText = '';
  let assistantText = '';
  const toolCalls = new Map<number, { name: string; args: string }>();
  const completedOutputItems: TurnBlock[] = [];
  let sawResponsesCompleted = false;

  for (const ev of events) {
    if (ev.data === '[DONE]') continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    // OpenAI Responses API SSE events
    if (obj.type === 'response.reasoning_summary_text.delta' && typeof obj.delta === 'string') {
      reasoningText += obj.delta;
      continue;
    }
    if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
      assistantText += obj.delta;
      continue;
    }
    if (obj.type === 'response.output_item.done' && obj.item && typeof obj.item === 'object') {
      completedOutputItems.push(...extractOpenAiMessageBlocks(obj.item as Record<string, unknown>));
      sawResponsesCompleted = true;
      continue;
    }
    if (obj.type === 'response.completed' && obj.response && typeof obj.response === 'object') {
      const resp = obj.response as Record<string, unknown>;
      if (Array.isArray(resp.output)) {
        const blocks: TurnBlock[] = [];
        for (const item of resp.output) {
          if (item && typeof item === 'object') {
            blocks.push(...extractOpenAiMessageBlocks(item as Record<string, unknown>));
          }
        }
        if (blocks.length > 0) return blocks;
      }
      continue;
    }

    // OpenAI Chat Completions SSE events
    const choices = Array.isArray(obj.choices) ? obj.choices : null;
    const first = choices?.[0] as Record<string, unknown> | undefined;
    const delta = first?.delta as Record<string, unknown> | undefined;
    if (!delta) continue;
    if (typeof delta.reasoning_content === 'string') {
      reasoningText += delta.reasoning_content;
    } else if (typeof delta.reasoning === 'string') {
      reasoningText += delta.reasoning;
    }
    if (typeof delta.content === 'string') {
      assistantText += delta.content;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const t = tc as Record<string, unknown>;
        const idx = typeof t.index === 'number' ? t.index : 0;
        const fn = t.function && typeof t.function === 'object' ? (t.function as Record<string, unknown>) : null;
        const existing = toolCalls.get(idx) ?? { name: '', args: '' };
        if (typeof fn?.name === 'string') existing.name += fn.name;
        if (typeof fn?.arguments === 'string') existing.args += fn.arguments;
        toolCalls.set(idx, existing);
      }
    }
  }

  if (sawResponsesCompleted && completedOutputItems.length > 0) {
    return completedOutputItems;
  }

  const result: TurnBlock[] = [];
  if (reasoningText.trim()) {
    result.push(makeBlock('thinking', 'assistant', reasoningText, { label: 'reasoning' }));
  }
  if (assistantText.trim()) {
    result.push(makeBlock('assistant_text', 'assistant', assistantText));
  }
  for (const [, tc] of [...toolCalls.entries()].sort(([a], [b]) => a - b)) {
    result.push(
      makeBlock('tool_call', 'assistant', prettyJsonIfPossible(tc.args), {
        label: tc.name || 'tool_call',
      }),
    );
  }
  return result;
}

export function parseStructuredResponseBlocks(
  provider: string,
  responseBody: Buffer | null | undefined,
  isStream = false,
): TurnBlock[] {
  if (!responseBody || responseBody.length === 0) return [];
  const raw = responseBody.toString('utf8').trim();
  if (!raw) return [];

  const p = provider.toLowerCase();
  if (p === 'gemini') return parseGeminiResponseBlocks(raw, isStream);
  if (p === 'anthropic') return parseAnthropicResponseBlocks(raw, isStream);
  return parseOpenAiResponseBlocks(raw, isStream);
}

/**
 * Extract readable (non-redacted) reasoning/thinking summaries from a raw response body.
 * Returns null if no plaintext reasoning blocks are present.
 */
export function extractReasoningSummary(
  provider: string,
  responseBody: Buffer | string | null | undefined,
  isStream = false,
): string | null {
  if (!responseBody) return null;
  const buf = Buffer.isBuffer(responseBody) ? responseBody : Buffer.from(responseBody, 'utf8');
  if (buf.length === 0) return null;
  const blocks = parseStructuredResponseBlocks(provider, buf, isStream);
  const parts = blocks
    .filter((b) => b.kind === 'thinking' && !b.redacted && b.text.trim().length > 0)
    .map((b) => b.text.trim());
  return parts.length > 0 ? parts.join('\n\n') : null;
}

export function diffBlockPrefix(
  prevBlocks: TurnBlock[],
  currBlocks: TurnBlock[],
): { prefixLen: number; added: TurnBlock[] } {
  const maxLen = Math.min(prevBlocks.length, currBlocks.length);
  let i = 0;
  while (i < maxLen && prevBlocks[i]!.hash === currBlocks[i]!.hash) {
    i++;
  }
  return {
    prefixLen: i,
    added: currBlocks.slice(i),
  };
}

/**
 * Fallback tail extraction when no previous request is available:
 * returns blocks starting from the last user message (or all blocks if short).
 */
function extractTailAfterLastUser(blocks: TurnBlock[]): { prefixLen: number; added: TurnBlock[] } {
  let lastUserIdx = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]!.kind === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx >= 0 && lastUserIdx < blocks.length - 1) {
    return { prefixLen: lastUserIdx + 1, added: blocks.slice(lastUserIdx + 1) };
  }
  if (blocks.length <= 6) {
    return { prefixLen: 0, added: blocks };
  }
  return { prefixLen: blocks.length - 4, added: blocks.slice(-4) };
}

function isReasoningBlock(block: TurnBlock): boolean {
  return block.kind === 'thinking' || block.kind === 'redacted_thinking';
}

export function computeTurnDelta(
  db: HeimdallDB,
  id: string,
  opts: { windowMs?: number; fallbackLimit?: number } = {},
): TurnDeltaResult | null {
  const currRaw = db.getRawBodies(id);
  if (!currRaw || !currRaw.requestBody) return null;

  const currBlocks = parseStructuredRequestBlocks(currRaw.provider, currRaw.requestBody);
  const responseBlocks = parseStructuredResponseBlocks(
    currRaw.provider,
    currRaw.responseBody,
    currRaw.stream,
  );

  const lookup = db.getPreviousRequestCandidates(id, {
    windowMs: opts.windowMs ?? 2 * 60 * 60 * 1000,
    limit: opts.fallbackLimit ?? 20,
  });

  let prevRequestId: string | null = null;
  let matchMode: TurnDeltaResult['match_mode'] = 'none';
  let prefixLen = 0;
  let added: TurnBlock[] = [];

  if (lookup.matchMode === 'conv_id' && lookup.candidates.length > 0) {
    const prevCand = lookup.candidates[0]!;
    const prevRaw = db.getRawBodies(prevCand.id);
    if (prevRaw?.requestBody) {
      const prevBlocks = parseStructuredRequestBlocks(prevRaw.provider, prevRaw.requestBody);
      const diff = diffBlockPrefix(prevBlocks, currBlocks);
      prevRequestId = prevCand.id;
      matchMode = 'conv_id';
      prefixLen = diff.prefixLen;
      added = diff.added;
    }
  } else if (lookup.matchMode === 'prefix_fallback' && lookup.candidates.length > 0) {
    let bestId: string | null = null;
    let bestPrefixLen = 0;
    let bestAdded: TurnBlock[] = [];

    for (const cand of lookup.candidates) {
      const prevRaw = db.getRawBodies(cand.id);
      if (!prevRaw?.requestBody) continue;
      const prevBlocks = parseStructuredRequestBlocks(prevRaw.provider, prevRaw.requestBody);
      if (prevBlocks.length === 0) continue;
      const diff = diffBlockPrefix(prevBlocks, currBlocks);
      // Require meaningful shared prefix so unrelated chats aren't paired.
      if (diff.prefixLen > bestPrefixLen && diff.prefixLen >= Math.min(2, prevBlocks.length)) {
        bestId = cand.id;
        bestPrefixLen = diff.prefixLen;
        bestAdded = diff.added;
      }
    }

    if (bestId) {
      prevRequestId = bestId;
      matchMode = 'prefix_fallback';
      prefixLen = bestPrefixLen;
      added = bestAdded;
    }
  }

  if (matchMode === 'none') {
    const tail = extractTailAfterLastUser(currBlocks);
    prefixLen = tail.prefixLen;
    added = tail.added;
  }

  return {
    request_id: id,
    prev_request_id: prevRequestId,
    match_mode: matchMode,
    common_prefix_blocks: prefixLen,
    total_request_blocks: currBlocks.length,
    new_request_blocks: added,
    response_blocks: responseBlocks,
    has_new_reasoning: added.some(isReasoningBlock),
    has_response_reasoning: responseBlocks.some(isReasoningBlock),
    request_truncated: currRaw.requestTruncated,
    response_truncated: currRaw.responseTruncated,
  };
}
