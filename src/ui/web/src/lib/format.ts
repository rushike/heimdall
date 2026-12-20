const numFmt = new Intl.NumberFormat();
const compactFmt = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
});

export function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return numFmt.format(Number(n));
}

export function fmtCompact(n: number): string {
  return compactFmt.format(n);
}

const UNIT_TO_SEC: Record<string, number> = {
  s: 1,
  sec: 1,
  secs: 1,
  m: 60,
  min: 60,
  mins: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  d: 86400,
  day: 86400,
  days: 86400,
  w: 604800,
};

/**
 * Parse human durations like "30s", "5m", "15m", "1h30m", "2d", "1w",
 * or bare seconds ("90"). Returns `0` for "all", or `null` if invalid.
 */
export function parseDurationSec(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === 'all' || s === '0') return 0;

  // Bare number is treated as seconds
  if (/^\d+(\.\d+)?$/.test(s)) {
    const val = Math.round(Number(s));
    return val > 0 ? val : null;
  }

  let total = 0;
  let matched = 0;
  const re = /(\d+(?:\.\d+)?)\s*(secs?|mins?|hrs?|days?|s|m|h|d|w)/g;
  for (const m of s.matchAll(re)) {
    const value = Number(m[1]);
    const mult = UNIT_TO_SEC[m[2]];
    if (!Number.isFinite(value) || !mult) return null;
    total += value * mult;
    matched += m[0].length;
  }

  if (matched !== s.replace(/\s+/g, '').length && s.replace(re, '').trim() !== '') {
    return null;
  }
  const rounded = Math.round(total);
  return rounded > 0 ? rounded : null;
}

export function formatSecLabel(sec: number): string {
  if (sec <= 0) return 'all';
  if (sec % 604800 === 0) return `${sec / 604800}w`;
  if (sec % 86400 === 0) return `${sec / 86400}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

export function fmtBucketLabel(ts: number, bucketMs: number, spanMs = 0): string {
  const d = new Date(ts);
  if (bucketMs >= 86_400_000) {
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  if (bucketMs >= 3_600_000 || spanMs > 86_400_000) {
    const day = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const time = d.toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${day} ${time}`;
  }
  if (bucketMs < 60_000) {
    return d.toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }
  return d.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function fmtBucketTooltipTitle(ts: number, bucketMs: number): string {
  const d = new Date(ts);
  if (bucketMs >= 86_400_000) {
    return d.toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }
  return d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function shortId(val: string): string {
  return val.length > 13 && val.includes('-') ? `${val.slice(0, 8)}…` : val;
}
