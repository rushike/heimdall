import type { LinkableRequest, HeimdallDB } from '../db/sqlite.js';
import { parseRefs } from '../storage/text-store.js';
import { generateUuidV7 } from '../utils/uuidv7.js';

export interface LinkConversationsOptions {
  relink?: boolean;
  dryRun?: boolean;
  windowMs?: number;
}

export interface LinkConversationsResult {
  processed: number;
  newConvs: number;
  linkedConvs: number;
  skipped: number;
  updates: Array<{ id: string; conv_id: string }>;
}

interface ParsedRequest extends LinkableRequest {
  /** Trimmed request_refs (drops the trailing closing chunk containing `]}` / tail params). */
  refs: number[];
}

export const DEFAULT_LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

function withTrimmedRefs(row: LinkableRequest): ParsedRequest {
  const raw = parseRefs(row.request_refs);
  return { ...row, refs: raw.length > 1 ? raw.slice(0, -1) : [] };
}

function hasTokenUsage(row: LinkableRequest): boolean {
  return row.input_tokens !== null || row.output_tokens !== null || row.cache_read_tokens !== null;
}

export function isPrefix(shorter: number[], longer: number[]): boolean {
  if (shorter.length === 0 || shorter.length > longer.length) return false;
  for (let i = 0; i < shorter.length; i++) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
}

function isMsgsNonDecreasing(curr: LinkableRequest, prev: LinkableRequest): boolean {
  return (
    curr.context_messages_count !== null &&
    prev.context_messages_count !== null &&
    curr.context_messages_count >= prev.context_messages_count
  );
}

function isTokensNonDecreasing(curr: LinkableRequest, prev: LinkableRequest): boolean {
  return curr.input_tokens !== null && prev.input_tokens !== null && curr.input_tokens >= prev.input_tokens;
}

function scoreTieBreak(curr: LinkableRequest, prev: LinkableRequest): number {
  let score = 0;
  if (isMsgsNonDecreasing(curr, prev)) score += 4;
  if (isTokensNonDecreasing(curr, prev)) score += 2;
  return score;
}

function pickBestPrefixCandidate(curr: ParsedRequest, candidates: ParsedRequest[]): ParsedRequest | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const sorted = [...candidates].sort((a, b) => {
    const lenDiff = b.refs.length - a.refs.length;
    if (lenDiff !== 0) return lenDiff;
    const scoreDiff = scoreTieBreak(curr, b) - scoreTieBreak(curr, a);
    if (scoreDiff !== 0) return scoreDiff;
    const tsDiff = b.timestamp - a.timestamp;
    if (tsDiff !== 0) return tsDiff;
    return b.id.localeCompare(a.id);
  });
  return sorted[0]!;
}

function matchAgainstHeads(
  row: ParsedRequest,
  heads: Iterable<ParsedRequest>,
  windowMs: number,
): { convId: string; isNew: boolean } | null {
  if (!hasTokenUsage(row) || row.refs.length === 0) {
    return null;
  }

  // Intentionally do NOT filter on `model` so switching models mid-chat stays linked.
  const prefixMatches: ParsedRequest[] = [];
  for (const head of heads) {
    if (head.client_hint !== row.client_hint || head.provider !== row.provider) continue;
    if (head.timestamp > row.timestamp) continue;
    if (row.timestamp - head.timestamp > windowMs) continue;
    if (head.refs.length === 0) continue;
    if (!isPrefix(head.refs, row.refs)) continue;

    if (head.refs.length === row.refs.length) {
      if (
        row.context_messages_count !== null &&
        head.context_messages_count !== null &&
        row.context_messages_count < head.context_messages_count
      ) {
        continue;
      }
      if (head.is_compacted === 0 && row.is_compacted === 1) {
        continue;
      }
    }

    prefixMatches.push(head);
  }

  const best = pickBestPrefixCandidate(row, prefixMatches);
  if (best?.conv_id) {
    return { convId: best.conv_id, isNew: false };
  }
  return { convId: generateUuidV7(row.timestamp), isNew: true };
}

/**
 * Resolve a conv_id for a single newly ingested request against recent active heads.
 * Returns null if the row has no token usage or only a single-chunk request_refs.
 */
export function resolveRealtimeConvId(
  curr: LinkableRequest,
  recentHeads: LinkableRequest[],
  windowMs = DEFAULT_LINK_WINDOW_MS,
): string | null {
  const row = withTrimmedRefs(curr);
  if (!hasTokenUsage(row) || row.refs.length === 0) {
    return null;
  }
  const headsByConvId = new Map<string, ParsedRequest>();
  for (const h of recentHeads) {
    if (h.conv_id) {
      headsByConvId.set(h.conv_id, withTrimmedRefs(h));
    }
  }
  return matchAgainstHeads(row, headsByConvId.values(), windowMs)?.convId ?? null;
}

export function linkConversations(
  db: HeimdallDB,
  opts: LinkConversationsOptions = {},
): LinkConversationsResult {
  const windowMs = opts.windowMs ?? DEFAULT_LINK_WINDOW_MS;

  if (opts.relink && !opts.dryRun) {
    db.clearAllConvIds();
  }

  const rawRows = opts.relink ? db.getAllLinkableRequests() : db.getUnlinkedRequests();
  if (rawRows.length === 0) {
    return {
      processed: 0,
      newConvs: 0,
      linkedConvs: 0,
      skipped: 0,
      updates: [],
    };
  }

  const rows = rawRows.map(withTrimmedRefs);

  // Track the latest request assigned to each active conv_id.
  // Non-adjacent turns are handled by scanning ALL active heads within windowMs.
  const headsByConvId = new Map<string, ParsedRequest>();
  if (!opts.relink) {
    const earliestTs = rows[0]!.timestamp;
    const existingHeads = db.getRecentLinkedHeads(earliestTs - windowMs);
    for (const head of existingHeads) {
      if (head.conv_id) {
        headsByConvId.set(head.conv_id, withTrimmedRefs(head));
      }
    }
  }

  const updates: Array<{ id: string; conv_id: string }> = [];
  let newConvs = 0;
  let linkedConvs = 0;
  let skipped = 0;

  for (const row of rows) {
    const match = matchAgainstHeads(row, headsByConvId.values(), windowMs);
    if (!match) {
      skipped += 1;
      continue;
    }

    if (match.isNew) {
      newConvs += 1;
    } else {
      linkedConvs += 1;
    }

    updates.push({ id: row.id, conv_id: match.convId });
    headsByConvId.set(match.convId, { ...row, conv_id: match.convId });
  }

  if (!opts.dryRun) {
    db.updateRequestConvIds(updates);
  }

  return {
    processed: rows.length,
    newConvs,
    linkedConvs,
    skipped,
    updates,
  };
}
