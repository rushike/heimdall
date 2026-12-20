<script lang="ts">
  import { onMount } from 'svelte';
  import GroupTable from './components/GroupTable.svelte';
  import RequestDrawer from './components/RequestDrawer.svelte';
  import UsageChart from './components/UsageChart.svelte';
  import { fmt, formatSecLabel, parseDurationSec } from './lib/format';
  import type {
    ChartMode,
    RequestRow,
    SeriesKey,
    StatsResponse,
    ThemeMode,
    TimeSeriesResponse,
  } from './lib/types';

  const THEME_STORAGE_KEY = 'heimdall-theme';
  const SERIES_STORAGE_KEY = 'heimdall-series';

  const RANGE_PRESETS: Array<{ label: string; sec: number }> = [
    { label: '5m', sec: 300 },
    { label: '15m', sec: 900 },
    { label: '1h', sec: 3600 },
    { label: '6h', sec: 21600 },
    { label: '24h', sec: 86400 },
    { label: '7d', sec: 604800 },
    { label: 'All', sec: 0 },
  ];

  function loadInitialTheme(): ThemeMode {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'terminal') return saved;
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  function loadInitialSeries(): Record<SeriesKey, boolean> {
    try {
      const raw = localStorage.getItem(SERIES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          input: parsed.input !== false,
          output: parsed.output !== false,
          cache: parsed.cache !== false,
          reasoning: parsed.reasoning !== false,
        };
      }
    } catch {
      // ignore
    }
    return { input: true, output: true, cache: true, reasoning: true };
  }

  let theme = $state<ThemeMode>(loadInitialTheme());
  let sinceSec = $state<number>(86400);
  let customRange = $state('');
  let customRangeErr = $state(false);

  let chartMode = $state<ChartMode>('timeline');
  let visibleSeries = $state<Record<SeriesKey, boolean>>(loadInitialSeries());
  let drillFilter = $state<{ model?: string; client?: string }>({});

  let stats = $state<StatsResponse | null>(null);
  let timeseries = $state<TimeSeriesResponse | null>(null);
  let requests = $state<RequestRow[]>([]);

  let filterProvider = $state('');
  let filterModel = $state('');
  let filterClient = $state('');

  let selectedId = $state<string | null>(null);
  let liveStatus = $state<'Live' | 'Reconnecting'>('Live');

  const byConvFiltered = $derived((stats?.byConv ?? []).filter((r) => r.requests > 2));

  const kpis = $derived.by(() => {
    const o = stats?.overall;
    return [
      ['Requests', o ? fmt(o.total_requests) : '—'],
      ['Total Tokens', o ? fmt(o.total_tokens) : '—'],
      ['Input Tokens', o ? fmt(o.input_tokens) : '—'],
      ['Output Tokens', o ? fmt(o.output_tokens) : '—'],
      ['Cached Read', o ? fmt(o.cache_read_tokens) : '—'],
      ['Reasoning', o ? fmt(o.reasoning_tokens) : '—'],
      ['Avg TTFT', o?.avg_ttft_ms != null ? `${o.avg_ttft_ms} ms` : '—'],
      ['Avg Latency', o ? `${o.avg_latency_ms} ms` : '—'],
    ] as Array<[string, string]>;
  });

  function setTheme(next: ThemeMode) {
    theme = next;
    document.documentElement.dataset.theme = next;
    localStorage.setItem(THEME_STORAGE_KEY, next);
  }

  function toggleSeries(key: SeriesKey) {
    visibleSeries[key] = !visibleSeries[key];
    localStorage.setItem(SERIES_STORAGE_KEY, JSON.stringify(visibleSeries));
  }

  function applyCustomRange() {
    const sec = parseDurationSec(customRange);
    if (sec === null) {
      customRangeErr = true;
      return;
    }
    customRangeErr = false;
    sinceSec = sec;
  }

  function handleDrill(filter: { model?: string; client?: string }) {
    drillFilter = filter;
    if (filter.model || filter.client) {
      chartMode = 'timeline';
    }
  }

  async function fetchJson<T>(url: string): Promise<T> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json() as Promise<T>;
  }

  async function loadStats() {
    stats = await fetchJson<StatsResponse>(`/api/stats?sinceSec=${sinceSec}`);
  }

  async function loadTimeSeries() {
    const params = new URLSearchParams({ sinceSec: String(sinceSec) });
    if (drillFilter.model) params.set('model', drillFilter.model);
    if (drillFilter.client) params.set('client', drillFilter.client);
    timeseries = await fetchJson<TimeSeriesResponse>(`/api/timeseries?${params.toString()}`);
  }

  async function loadRequests() {
    const params = new URLSearchParams({ limit: '100' });
    if (filterProvider.trim()) params.set('provider', filterProvider.trim());
    if (filterModel.trim()) params.set('model', filterModel.trim());
    if (filterClient.trim()) params.set('client', filterClient.trim());
    const data = await fetchJson<{ requests: RequestRow[] }>(`/api/requests?${params.toString()}`);
    requests = data.requests;
  }

  // Reload stats & timeseries whenever time range, bucket, or drill filter changes
  $effect(() => {
    void sinceSec;
    loadStats();
  });

  $effect(() => {
    void sinceSec;
    void drillFilter.model;
    void drillFilter.client;
    loadTimeSeries();
  });

  // Debounced reload for request filters
  $effect(() => {
    void filterProvider;
    void filterModel;
    void filterClient;
    const t = setTimeout(loadRequests, 120);
    return () => clearTimeout(t);
  });

  onMount(() => {
    document.documentElement.dataset.theme = theme;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const es = new EventSource('/api/stream');
    es.onmessage = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        loadStats();
        loadTimeSeries();
        loadRequests();
      }, 250);
    };
    es.onerror = () => (liveStatus = 'Reconnecting');
    es.onopen = () => (liveStatus = 'Live');
    return () => {
      if (timer) clearTimeout(timer);
      es.close();
    };
  });
</script>

<div class="p-5 max-w-[1600px] mx-auto">
  <header class="flex flex-wrap items-center justify-between gap-3 mb-5">
    <h1 class="ti-title text-lg font-semibold m-0">
      Heimdall
      <span class="font-normal text-xs ml-1.5" style="color: var(--muted);">
        LLM Token &amp; Metadata Tracker
      </span>
    </h1>

    <div class="flex flex-wrap items-center gap-2.5">
      <div class="flex items-center gap-1 p-0.5 border rounded-md flex-wrap" style="border-color: var(--border); background: var(--surface);">
        {#each RANGE_PRESETS as p (p.label)}
          <button
            type="button"
            class={['ti-tab px-2 py-1 text-xs font-mono-num cursor-pointer', sinceSec === p.sec && 'active']}
            onclick={() => {
              customRange = '';
              customRangeErr = false;
              sinceSec = p.sec;
            }}
          >
            {p.label}
          </button>
        {/each}
        <form
          class="flex items-center gap-1 pl-1"
          onsubmit={(e) => {
            e.preventDefault();
            applyCustomRange();
          }}
        >
          <input
            bind:value={customRange}
            placeholder="e.g. 90s, 3d"
            aria-label="Custom time range"
            class="ti-control px-2 py-0.5 text-xs font-mono-num w-22"
            style={customRangeErr ? 'border-color: var(--red);' : ''}
          />
          <button type="submit" class="ti-control px-2 py-0.5 text-xs cursor-pointer">Go</button>
        </form>
      </div>

      {#if !RANGE_PRESETS.some((p) => p.sec === sinceSec)}
        <span class="text-[11px] font-mono-num" style="color: var(--accent);">
          ({formatSecLabel(sinceSec)})
        </span>
      {/if}

      <div class="flex items-center gap-0.5 p-0.5 border rounded-md" style="border-color: var(--border); background: var(--surface);" role="group" aria-label="Theme mode">
        {#each [
          { id: 'light', label: 'Light' },
          { id: 'dark', label: 'Dark' },
          { id: 'terminal', label: 'Terminal' },
        ] as t (t.id)}
          <button
            type="button"
            class={['ti-tab px-2.5 py-1 text-xs cursor-pointer', theme === t.id && 'active']}
            onclick={() => setTheme(t.id as ThemeMode)}
          >
            {t.label}
          </button>
        {/each}
      </div>

      <span class="ti-control inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-full" style="color: var(--muted);">
        <span
          class="inline-block w-2 h-2 rounded-full"
          style="background: {liveStatus === 'Live' ? 'var(--green)' : 'var(--amber)'};"
        ></span>
        {liveStatus}
      </span>
    </div>
  </header>

  <section class="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-3 mb-5">
    {#each kpis as [label, val] (label)}
      <div class="ti-card px-3.5 py-3">
        <div class="text-[11px] mb-1" style="color: var(--muted);">{label}</div>
        <div class="text-lg font-semibold font-mono-num truncate">{val}</div>
      </div>
    {/each}
  </section>

  <UsageChart
    {theme}
    mode={chartMode}
    {visibleSeries}
    {timeseries}
    byModel={stats?.byModel ?? []}
    byClient={stats?.byClient ?? []}
    {drillFilter}
    onModeChange={(m) => (chartMode = m)}
    onToggleSeries={toggleSeries}
    onDrill={handleDrill}
  />

  <section class="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-5">
    <GroupTable
      title="By Model"
      rows={stats?.byModel ?? []}
      onSelect={(key) => handleDrill({ model: key === '(unknown)' ? undefined : key })}
    />
    <GroupTable
      title="By Client"
      rows={stats?.byClient ?? []}
      onSelect={(key) => handleDrill({ client: key })}
    />
  </section>

  <section class="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-5">
    <GroupTable title="By Tag" rows={stats?.byTag ?? []} />
    <GroupTable title="By Conversation (Reqs > 2)" rows={byConvFiltered} shortenIds pageSize={10} />
  </section>

  <section class="ti-card p-4">
    <div class="flex flex-wrap items-center gap-2.5 mb-3">
      <strong class="text-sm mr-1">Recent Requests</strong>
      <input bind:value={filterProvider} placeholder="Filter provider..." class="ti-control px-2.5 py-1 text-xs" />
      <input bind:value={filterModel} placeholder="Filter model..." class="ti-control px-2.5 py-1 text-xs" />
      <input bind:value={filterClient} placeholder="Filter client..." class="ti-control px-2.5 py-1 text-xs" />
    </div>

    <div class="overflow-x-auto">
      <table class="w-full border-collapse text-xs">
        <thead>
          <tr style="color: var(--muted); border-bottom: 1px solid var(--border);">
            <th class="text-left font-medium py-2 px-2">Time</th>
            <th class="text-left font-medium py-2 px-2">Client</th>
            <th class="text-left font-medium py-2 px-2">Provider</th>
            <th class="text-left font-medium py-2 px-2">Model</th>
            <th class="text-left font-medium py-2 px-2">Conv ID</th>
            <th class="text-left font-medium py-2 px-2">Tag</th>
            <th class="text-left font-medium py-2 px-2">Mode</th>
            <th class="text-left font-medium py-2 px-2">Status</th>
            <th class="text-right font-medium py-2 px-2">In</th>
            <th class="text-right font-medium py-2 px-2">Out</th>
            <th class="text-right font-medium py-2 px-2">Cache</th>
            <th class="text-right font-medium py-2 px-2">Ctx Msgs</th>
            <th class="text-right font-medium py-2 px-2">TTFT</th>
            <th class="text-right font-medium py-2 px-2">Latency</th>
          </tr>
        </thead>
        <tbody>
          {#each requests as r (r.id)}
            <tr
              class="border-b cursor-pointer transition-colors"
              style="border-color: var(--border);"
              onmouseenter={(e) => ((e.currentTarget as HTMLElement).style.background = 'var(--surface-2)')}
              onmouseleave={(e) => ((e.currentTarget as HTMLElement).style.background = 'transparent')}
              onclick={() => (selectedId = r.id)}
            >
              <td class="py-1.5 px-2 font-mono-num whitespace-nowrap">{new Date(r.timestamp).toLocaleTimeString()}</td>
              <td class="py-1.5 px-2 font-mono-num">{r.client_hint}</td>
              <td class="py-1.5 px-2 font-mono-num">{r.provider}</td>
              <td class="py-1.5 px-2 font-mono-num">{r.model || '—'}</td>
              <td class="py-1.5 px-2 font-mono-num" title={r.conv_id || ''}>{r.conv_id ? r.conv_id.slice(0, 8) : '—'}</td>
              <td class="py-1.5 px-2 font-mono-num">{r.conv_tag || '—'}</td>
              <td class="py-1.5 px-2 font-mono-num">{r.routing_mode}</td>
              <td class="py-1.5 px-2 font-mono-num" style="color: {r.status_code >= 400 ? 'var(--red)' : 'var(--green)'};">
                {r.status_code}
              </td>
              <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.input_tokens)}</td>
              <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.output_tokens)}</td>
              <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.cache_read_tokens)}</td>
              <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.context_messages_count)}</td>
              <td class="py-1.5 px-2 text-right font-mono-num">{r.ttft_ms != null ? `${r.ttft_ms}ms` : '—'}</td>
              <td class="py-1.5 px-2 text-right font-mono-num">{r.latency_ms}ms</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <RequestDrawer requestId={selectedId} onClose={() => (selectedId = null)} />
</div>
