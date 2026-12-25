import { matchHostPattern, type MockRule } from '../config.js';

export interface SerializedMockResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export type ConnectRuleDecision =
  | { action: 'none' }
  | { action: 'mitm' }
  | { action: 'reject'; rule: MockRule };

export function isUrlPattern(pattern: string): boolean {
  return pattern.includes('://') || pattern.includes('/');
}

function escapeRegex(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

export function matchUrlPattern(fullUrl: string, pattern: string): boolean {
  const pat = pattern.trim();
  if (!pat) return false;
  if (pat.includes('*')) {
    const regex = new RegExp(`^${escapeRegex(pat).replace(/\*/g, '.*')}$`, 'i');
    return regex.test(fullUrl);
  }
  return fullUrl.toLowerCase().startsWith(pat.toLowerCase());
}

/**
 * Extracts the host portion of a URL pattern (best-effort) so `connect.ts`
 * knows whether to MITM a non-LLM HTTPS host for path-scoped rules.
 */
export function extractHostFromUrlPattern(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;

  const withoutScheme = trimmed.replace(/^https?:\/\//i, '');
  const hostPort = withoutScheme.split('/')[0]?.split('?')[0] ?? '';
  if (!hostPort) return null;

  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']');
    return closeIdx > 0 ? hostPort.slice(1, closeIdx) : null;
  }
  const colonIdx = hostPort.lastIndexOf(':');
  return colonIdx > 0 ? hostPort.slice(0, colonIdx) : hostPort;
}

export function matchesMethod(rule: { method?: string }, method: string): boolean {
  if (!rule.method) return true;
  return rule.method.toUpperCase() === method.toUpperCase();
}

/**
 * Returns the first enabled MockRule matching the target URL and HTTP method.
 */
export function matchMockRule(
  targetUrl: URL,
  method: string,
  rules: MockRule[] | undefined,
): MockRule | null {
  if (!rules || rules.length === 0) return null;

  const fullUrl = targetUrl.toString();
  const hostname = targetUrl.hostname;

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    if (!matchesMethod(rule, method)) continue;

    const pattern = rule.match.trim();
    if (!pattern) continue;

    if (isUrlPattern(pattern)) {
      if (matchUrlPattern(fullUrl, pattern)) return rule;
    } else if (matchHostPattern(hostname, pattern)) {
      return rule;
    }
  }

  return null;
}

/**
 * Decides how `connect.ts` should handle an HTTPS CONNECT target when rules exist:
 * - `mitm`: route through TLS MITM so `forward.ts` can return full HTTP status/headers/body
 * - `reject`: reject directly at CONNECT without TLS MITM or upstream traffic
 * - `none`: no rule applies to this host
 */
export function evaluateConnectRules(
  hostname: string,
  rules: MockRule[] | undefined,
): ConnectRuleDecision {
  if (!rules || rules.length === 0) return { action: 'none' };

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const pattern = rule.match.trim();
    if (!pattern) continue;

    if (isUrlPattern(pattern)) {
      const ruleHost = extractHostFromUrlPattern(pattern);
      if (ruleHost && (ruleHost === '*' || matchHostPattern(hostname, ruleHost))) {
        return { action: 'mitm' };
      }
      continue;
    }

    if (matchHostPattern(hostname, pattern)) {
      // If a rule is method-restricted, we must MITM to see the HTTP method
      if (rule.method) return { action: 'mitm' };
      if (rule.mitm === true) return { action: 'mitm' };
      if (rule.mitm === false) return { action: 'reject', rule };
      // Default: auto-MITM when a response body is configured so clients receive it
      if (rule.body !== undefined && rule.body !== null) return { action: 'mitm' };
      return { action: 'reject', rule };
    }
  }

  return { action: 'none' };
}

/**
 * Serializes a MockRule into status, normalized headers, and response body Buffer.
 */
export function serializeMockResponse(rule: MockRule): SerializedMockResponse {
  let bodyBuf: Buffer;
  let inferredContentType: string | null = null;

  if (rule.body === undefined || rule.body === null) {
    bodyBuf = Buffer.alloc(0);
  } else if (typeof rule.body === 'string') {
    bodyBuf = Buffer.from(rule.body, 'utf8');
    inferredContentType = 'text/plain; charset=utf-8';
  } else {
    bodyBuf = Buffer.from(JSON.stringify(rule.body), 'utf8');
    inferredContentType = 'application/json; charset=utf-8';
  }

  const headers: Record<string, string> = {};
  let hasContentType = false;
  if (rule.headers) {
    for (const [k, v] of Object.entries(rule.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'content-type') hasContentType = true;
      headers[k] = String(v);
    }
  }
  if (!hasContentType && inferredContentType) {
    headers['content-type'] = inferredContentType;
  }
  headers['content-length'] = String(bodyBuf.length);

  return {
    status: rule.status,
    headers,
    body: bodyBuf,
  };
}
