export type ThemeMode = 'light' | 'dark' | 'terminal';
export type ChartMode = 'timeline' | 'model' | 'client';
export type SeriesKey = 'input' | 'output' | 'cache' | 'reasoning';

export interface OverallStats {
  total_requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  avg_latency_ms: number;
  avg_ttft_ms: number | null;
  error_count: number;
}

export interface SummaryRow {
  group_key: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  avg_latency_ms: number;
  avg_ttft_ms: number | null;
}

export interface StatsResponse {
  overall: OverallStats;
  byModel: SummaryRow[];
  byClient: SummaryRow[];
  byProvider: SummaryRow[];
  byTag: SummaryRow[];
  byConv: SummaryRow[];
}

export interface TimelinePoint {
  timestamp: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
}

export interface TimelineResponse {
  sinceMs: number;
  points: TimelinePoint[];
}

export interface RequestRow {
  id: string;
  timestamp: number;
  routing_mode: string;
  client_hint: string;
  provider: string;
  host?: string;
  path?: string;
  method?: string;
  model: string | null;
  stream?: boolean;
  conv_id: string | null;
  conv_tag: string | null;
  status_code: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  context_messages_count: number | null;
  context_chars?: number | null;
  tools_count?: number | null;
  request_bytes?: number | null;
  response_bytes?: number | null;
  stop_reason?: string | null;
  error_message?: string | null;
  ttft_ms: number | null;
  latency_ms: number;
  request_truncated?: boolean;
  response_truncated?: boolean;
}

export interface RequestDetail extends RequestRow {
  prompt_text?: string | null;
  first_prompt_text?: string | null;
  request_body?: string | null;
  response_body?: string | null;
  [key: string]: unknown;
}

export interface ContextResponse {
  context_text?: string | null;
  assistant_text?: string | null;
}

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
  hash: string;
  label?: string;
  text: string;
  redacted?: boolean;
}

export interface TurnDeltaResponse {
  request_id: string;
  prev_request_id: string | null;
  match_mode: 'conv_id' | 'prefix_fallback' | 'none';
  common_prefix_blocks: number;
  total_request_blocks: number;
  new_request_blocks: TurnBlock[];
  response_blocks: TurnBlock[];
  has_new_reasoning: boolean;
  has_response_reasoning: boolean;
  request_truncated: boolean;
  response_truncated: boolean;
}
