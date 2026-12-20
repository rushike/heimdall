<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    Chart,
    SERIES_META,
    readThemeChartColors,
  } from '../lib/chart';
  import {
    fmt,
    fmtBucketLabel,
    fmtBucketTooltipTitle,
    fmtCompact,
  } from '../lib/format';
  import type {
    ChartMode,
    SeriesKey,
    SummaryRow,
    ThemeMode,
    TimeSeriesResponse,
  } from '../lib/types';

  interface Props {
    theme: ThemeMode;
    mode: ChartMode;
    visibleSeries: Record<SeriesKey, boolean>;
    timeseries: TimeSeriesResponse | null;
    byModel: SummaryRow[];
    byClient: SummaryRow[];
    drillFilter: { model?: string; client?: string };
    onModeChange: (mode: ChartMode) => void;
    onToggleSeries: (key: SeriesKey) => void;
    onDrill: (filter: { model?: string; client?: string }) => void;
  }

  let {
    theme,
    mode,
    visibleSeries,
    timeseries,
    byModel,
    byClient,
    drillFilter,
    onModeChange,
    onToggleSeries,
    onDrill,
  }: Props = $props();

  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let chart: Chart | null = null;
  let chartType: 'line' | 'bar' | null = null;

  const isEmpty = $derived(
    mode === 'timeline'
      ? !timeseries || timeseries.points.length === 0
      : mode === 'model'
        ? byModel.length === 0
        : byClient.length === 0,
  );

  function buildChartData() {
    const colors = readThemeChartColors();
    if (mode === 'timeline') {
      const points = timeseries?.points ?? [];
      const bMs = timeseries?.bucketMs ?? 60_000;
      const spanMs =
        points.length >= 2 ? points[points.length - 1].bucket_ts - points[0].bucket_ts : 0;
      return {
        labels: points.map((p) => fmtBucketLabel(p.bucket_ts, bMs, spanMs)),
        rawTimestamps: points.map((p) => p.bucket_ts),
        datasets: SERIES_META.map((s) => ({
          label: s.label,
          data: points.map((p) => p[s.field]),
          yAxisID: s.axis === 'right' ? 'yRight' : 'y',
          borderColor: colors.series[s.key],
          backgroundColor: colors.series[s.key] + '22',
          borderWidth: 2,
          borderDash: s.axis === 'right' ? [5, 3] : undefined,
          pointRadius: points.length > 40 ? 0 : 2.5,
          pointHoverRadius: 4,
          cubicInterpolationMode: 'monotone' as const,
          tension: 0.2,
          fill: false,
          hidden: !visibleSeries[s.key],
        })),
      };
    }

    const rows = (mode === 'model' ? byModel : byClient).slice(0, 12);
    return {
      labels: rows.map((r) => r.group_key),
      rawTimestamps: [] as number[],
      datasets: SERIES_META.map((s) => ({
        label: s.label,
        data: rows.map((r) => r[s.field]),
        backgroundColor: colors.series[s.key],
        borderColor: colors.series[s.key],
        borderWidth: 1,
        borderRadius: theme === 'terminal' ? 0 : 3,
        hidden: !visibleSeries[s.key],
      })),
    };
  }

  function renderChart() {
    if (!canvasEl) return;
    // Re-read theme on change so $effect tracks it
    void theme;
    const colors = readThemeChartColors();
    const desiredType: 'line' | 'bar' = mode === 'timeline' ? 'line' : 'bar';
    const data = buildChartData();

    if (chart && chartType !== desiredType) {
      chart.destroy();
      chart = null;
      chartType = null;
    }

    const hasLeftVisible = visibleSeries.input || visibleSeries.cache;
    const hasRightVisible = visibleSeries.output || visibleSeries.reasoning;

    const scales =
      desiredType === 'line'
        ? {
            x: {
              ticks: {
                color: colors.muted,
                maxRotation: 0,
                autoSkipPadding: 14,
                maxTicksLimit: 12,
              },
              grid: { color: colors.grid },
              border: { color: colors.border },
            },
            y: {
              position: 'left' as const,
              display: hasLeftVisible || !hasRightVisible,
              beginAtZero: true,
              min: 0,
              ticks: {
                color: colors.axisLeft,
                callback: (val: string | number) => fmtCompact(Number(val)),
              },
              grid: { color: colors.grid },
              border: { color: colors.axisLeft },
            },
            yRight: {
              position: 'right' as const,
              display: hasRightVisible,
              beginAtZero: true,
              min: 0,
              ticks: {
                color: colors.axisRight,
                callback: (val: string | number) => fmtCompact(Number(val)),
              },
              grid: { drawOnChartArea: !hasLeftVisible, color: colors.grid },
              border: { color: colors.axisRight },
            },
          }
        : {
            x: {
              stacked: true,
              ticks: {
                color: colors.muted,
                maxRotation: 0,
                autoSkipPadding: 14,
              },
              grid: { color: 'transparent' },
              border: { color: colors.border },
            },
            y: {
              stacked: true,
              beginAtZero: true,
              min: 0,
              ticks: {
                color: colors.muted,
                callback: (val: string | number) => fmtCompact(Number(val)),
              },
              grid: { color: colors.grid },
              border: { color: colors.border },
            },
          };

    const commonOptions = {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 150 },
      interaction: {
        mode: 'index' as const,
        intersect: false,
      },
      onClick: (_evt: unknown, elements: Array<{ index: number }>) => {
        if (mode === 'timeline' || !elements.length) return;
        const idx = elements[0].index;
        const label = data.labels[idx];
        if (!label) return;
        if (mode === 'model') onDrill({ model: label === '(unknown)' ? undefined : label });
        if (mode === 'client') onDrill({ client: label });
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: colors.surface,
          titleColor: colors.text,
          bodyColor: colors.text,
          borderColor: colors.border,
          borderWidth: 1,
          padding: 10,
          callbacks: {
            title: (items: Array<{ dataIndex: number; label: string }>) => {
              if (!items.length) return '';
              const item = items[0];
              if (mode === 'timeline' && data.rawTimestamps[item.dataIndex] !== undefined) {
                return fmtBucketTooltipTitle(
                  data.rawTimestamps[item.dataIndex],
                  timeseries?.bucketMs ?? 60_000,
                );
              }
              return item.label;
            },
            label: (ctx: { dataset: { label?: string }; parsed: { y: number | null } }) =>
              `${ctx.dataset.label}: ${fmt(ctx.parsed.y)}`,
          },
        },
      },
      scales,
    };

    if (!chart) {
      chart = new Chart(canvasEl, {
        type: desiredType,
        data,
        options: commonOptions,
      });
      chartType = desiredType;
    } else {
      chart.data = data;
      chart.options = commonOptions;
      chart.update('none');
    }
  }

  $effect(() => {
    // Track all reactive chart inputs
    void theme;
    void mode;
    void timeseries;
    void byModel;
    void byClient;
    void visibleSeries.input;
    void visibleSeries.output;
    void visibleSeries.cache;
    void visibleSeries.reasoning;
    renderChart();
  });

  onDestroy(() => {
    chart?.destroy();
    chart = null;
  });
</script>

<section class="ti-card p-4 mb-5">
  <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
    <div class="flex items-center gap-1 p-0.5 border rounded-md" style="border-color: var(--border); background: var(--bg);">
      {#each [
        { id: 'timeline', label: 'Timeline' },
        { id: 'model', label: 'By Model' },
        { id: 'client', label: 'By Client' },
      ] as tab (tab.id)}
        <button
          type="button"
          class={['ti-tab px-3 py-1 text-xs font-medium cursor-pointer', mode === tab.id && 'active']}
          onclick={() => onModeChange(tab.id as ChartMode)}
        >
          {tab.label}
        </button>
      {/each}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      {#if drillFilter.model}
        <button
          type="button"
          class="ti-control px-2.5 py-1 text-xs font-mono-num flex items-center gap-1.5 cursor-pointer"
          style="border-color: var(--accent);"
          onclick={() => onDrill({})}
          title="Clear model filter"
        >
          <span>model: {drillFilter.model}</span>
          <span style="color: var(--muted);">×</span>
        </button>
      {/if}
      {#if drillFilter.client}
        <button
          type="button"
          class="ti-control px-2.5 py-1 text-xs font-mono-num flex items-center gap-1.5 cursor-pointer"
          style="border-color: var(--accent);"
          onclick={() => onDrill({})}
          title="Clear client filter"
        >
          <span>client: {drillFilter.client}</span>
          <span style="color: var(--muted);">×</span>
        </button>
      {/if}

      {#if mode !== 'timeline'}
        <span class="text-xs" style="color: var(--muted);">Click a bar to drill into Timeline</span>
      {/if}
    </div>
  </div>

  <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
    {#if mode === 'timeline'}
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-[11px] font-mono-num uppercase tracking-wide" style="color: var(--axis-left);">Left</span>
        {#each SERIES_META.filter((s) => s.axis === 'left') as s (s.key)}
          <button
            type="button"
            class="px-2.5 py-1 text-xs rounded-full border flex items-center gap-1.5 cursor-pointer transition-opacity"
            style="background: {visibleSeries[s.key] ? 'var(--surface-2)' : 'transparent'}; border-color: {visibleSeries[s.key] ? `var(${s.cssVar})` : 'var(--border)'}; color: {visibleSeries[s.key] ? 'var(--text)' : 'var(--muted)'}; opacity: {visibleSeries[s.key] ? 1 : 0.6};"
            onclick={() => onToggleSeries(s.key)}
          >
            <span
              class="inline-block w-3 h-0.5 rounded-full"
              style="background: var({s.cssVar}); opacity: {visibleSeries[s.key] ? 1 : 0.35};"
            ></span>
            <span>{s.label}</span>
          </button>
        {/each}
      </div>
      <div class="flex flex-wrap items-center gap-2">
        {#each SERIES_META.filter((s) => s.axis === 'right') as s (s.key)}
          <button
            type="button"
            class="px-2.5 py-1 text-xs rounded-full border flex items-center gap-1.5 cursor-pointer transition-opacity"
            style="background: {visibleSeries[s.key] ? 'var(--surface-2)' : 'transparent'}; border-color: {visibleSeries[s.key] ? `var(${s.cssVar})` : 'var(--border)'}; color: {visibleSeries[s.key] ? 'var(--text)' : 'var(--muted)'}; opacity: {visibleSeries[s.key] ? 1 : 0.6};"
            onclick={() => onToggleSeries(s.key)}
          >
            <span
              class="inline-block w-3 border-t-2 border-dashed"
              style="border-color: var({s.cssVar}); opacity: {visibleSeries[s.key] ? 1 : 0.35};"
            ></span>
            <span>{s.label}</span>
          </button>
        {/each}
        <span class="text-[11px] font-mono-num uppercase tracking-wide" style="color: var(--axis-right);">Right</span>
      </div>
    {:else}
      <div class="flex flex-wrap items-center gap-2">
        {#each SERIES_META as s (s.key)}
          <button
            type="button"
            class="px-2.5 py-1 text-xs rounded-full border flex items-center gap-1.5 cursor-pointer transition-opacity"
            style="background: {visibleSeries[s.key] ? 'var(--surface-2)' : 'transparent'}; border-color: {visibleSeries[s.key] ? `var(${s.cssVar})` : 'var(--border)'}; color: {visibleSeries[s.key] ? 'var(--text)' : 'var(--muted)'}; opacity: {visibleSeries[s.key] ? 1 : 0.6};"
            onclick={() => onToggleSeries(s.key)}
          >
            <span
              class="inline-block w-2 h-2 rounded-full"
              style="background: var({s.cssVar}); opacity: {visibleSeries[s.key] ? 1 : 0.35};"
            ></span>
            <span>{s.label}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <div class="relative h-[280px] w-full">
    <canvas bind:this={canvasEl}></canvas>
    {#if isEmpty}
      <div
        class="absolute inset-0 flex items-center justify-center text-sm pointer-events-none"
        style="color: var(--muted);"
      >
        No data in selected range
      </div>
    {/if}
  </div>
</section>
