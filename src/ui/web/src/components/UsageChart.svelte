<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    Chart,
    SERIES_META,
    readThemeChartColors,
  } from '../lib/chart';
  import {
    fmt,
    fmtCompact,
    fmtTimelineTick,
    fmtTimestampTooltipTitle,
  } from '../lib/format';
  import type {
    ChartMode,
    SeriesKey,
    SummaryRow,
    ThemeMode,
    TimelineResponse,
  } from '../lib/types';

  interface Props {
    theme: ThemeMode;
    mode: ChartMode;
    visibleSeries: Record<SeriesKey, boolean>;
    timeseries: TimelineResponse | null;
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
  let chartWrapEl = $state<HTMLDivElement | null>(null);
  let chart: Chart | null = null;
  let chartType: 'line' | 'bar' | null = null;

  interface RangeSelection {
    startTs: number;
    endTs: number;
  }

  let selection = $state<RangeSelection | null>(null);
  let dragStartPx = $state<number | null>(null);
  let dragStartTs = $state<number | null>(null);
  let isDragging = $state(false);
  let hoverPos = $state<{ x: number; y: number } | null>(null);
  let hoverInSelection = $state(false);

  const validTimelinePoints = $derived(
    (timeseries?.points ?? []).filter(
      (p) =>
        p.input_tokens !== null ||
        p.output_tokens !== null ||
        p.cache_read_tokens !== null ||
        p.reasoning_tokens !== null,
    ),
  );

  const isEmpty = $derived(
    mode === 'timeline'
      ? validTimelinePoints.length === 0
      : mode === 'model'
        ? byModel.length === 0
        : byClient.length === 0,
  );

  const selectionStats = $derived.by(() => {
    if (!selection || mode !== 'timeline') return null;
    const { startTs, endTs } = selection;
    let requests = 0;
    let input = 0;
    let cache = 0;
    let output = 0;
    let reasoning = 0;
    for (const p of validTimelinePoints) {
      if (p.timestamp < startTs || p.timestamp > endTs) continue;
      requests += 1;
      if (p.input_tokens !== null) input += p.input_tokens;
      if (p.cache_read_tokens !== null) cache += p.cache_read_tokens;
      if (p.output_tokens !== null) output += p.output_tokens;
      if (p.reasoning_tokens !== null) reasoning += p.reasoning_tokens;
    }
    const total = input + output + reasoning;
    return { startTs, endTs, requests, input, cache, output, reasoning, total };
  });

  const tipCoords = $derived.by(() => {
    if (!hoverPos) return { left: 8, top: 8 };
    const maxLeft = (chartWrapEl?.clientWidth ?? 600) - 248;
    return {
      left: Math.max(8, Math.min(hoverPos.x + 14, maxLeft)),
      top: Math.max(8, Math.min(hoverPos.y - 12, 120)),
    };
  });

  function clearSelection() {
    selection = null;
    isDragging = false;
    dragStartPx = null;
    dragStartTs = null;
    hoverInSelection = false;
    hoverPos = null;
    chart?.draw();
  }

  function getCanvasX(evt: PointerEvent): number | null {
    if (!canvasEl) return null;
    const rect = canvasEl.getBoundingClientRect();
    return evt.clientX - rect.left;
  }

  function getCanvasPos(evt: PointerEvent): { x: number; y: number } | null {
    if (!canvasEl) return null;
    const rect = canvasEl.getBoundingClientRect();
    return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
  }

  function isInsideChartArea(x: number, y: number): boolean {
    const area = chart?.chartArea;
    if (!area) return false;
    return x >= area.left && x <= area.right && y >= area.top && y <= area.bottom;
  }

  function getSelectionPixelBounds(): { left: number; right: number } | null {
    if (!selection || !chart?.scales?.x || !chart.chartArea) return null;
    const xScale = chart.scales.x;
    const area = chart.chartArea;
    const p1 = xScale.getPixelForValue(selection.startTs);
    const p2 = xScale.getPixelForValue(selection.endTs);
    const left = Math.max(area.left, Math.min(p1, p2));
    const right = Math.min(area.right, Math.max(p1, p2));
    if (right <= left) return null;
    return { left, right };
  }

  function handlePointerDown(evt: PointerEvent) {
    if (mode !== 'timeline' || evt.button !== 0 || !chart?.scales?.x) return;
    const pos = getCanvasPos(evt);
    if (!pos || !isInsideChartArea(pos.x, pos.y)) return;
    const ts = chart.scales.x.getValueForPixel(pos.x);
    if (ts === undefined || !Number.isFinite(ts)) return;
    dragStartPx = pos.x;
    dragStartTs = ts;
    isDragging = false;
    hoverInSelection = false;
    canvasEl?.setPointerCapture(evt.pointerId);
  }

  function handlePointerMove(evt: PointerEvent) {
    if (mode !== 'timeline' || !chart?.scales?.x || !chart.chartArea) return;
    const pos = getCanvasPos(evt);
    if (!pos) return;

    if (dragStartPx !== null && dragStartTs !== null) {
      const clampedX = Math.max(chart.chartArea.left, Math.min(chart.chartArea.right, pos.x));
      if (!isDragging && Math.abs(clampedX - dragStartPx) > 4) {
        isDragging = true;
        chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
      }
      if (isDragging) {
        const curTs = chart.scales.x.getValueForPixel(clampedX);
        if (curTs !== undefined && Number.isFinite(curTs)) {
          selection = {
            startTs: Math.min(dragStartTs, curTs),
            endTs: Math.max(dragStartTs, curTs),
          };
          chart.draw();
        }
      }
      return;
    }

    const bounds = getSelectionPixelBounds();
    const inside =
      bounds !== null &&
      isInsideChartArea(pos.x, pos.y) &&
      pos.x >= bounds.left &&
      pos.x <= bounds.right;
    hoverInSelection = inside;
    if (inside) {
      hoverPos = pos;
      chart.tooltip?.setActiveElements([], { x: 0, y: 0 });
      chart.draw();
    } else {
      hoverPos = null;
    }
  }

  function handlePointerUp(evt: PointerEvent) {
    if (mode !== 'timeline') return;
    if (canvasEl?.hasPointerCapture(evt.pointerId)) {
      canvasEl.releasePointerCapture(evt.pointerId);
    }
    if (dragStartPx === null) return;
    const x = getCanvasX(evt);
    const wasDrag = isDragging && x !== null && Math.abs(x - dragStartPx) > 4;
    dragStartPx = null;
    dragStartTs = null;
    isDragging = false;
    if (!wasDrag) {
      clearSelection();
    } else if (selection && chart) {
      const pos = getCanvasPos(evt);
      if (pos) {
        const bounds = getSelectionPixelBounds();
        hoverInSelection =
          bounds !== null &&
          isInsideChartArea(pos.x, pos.y) &&
          pos.x >= bounds.left &&
          pos.x <= bounds.right;
        hoverPos = hoverInSelection ? pos : null;
      }
      chart.draw();
    }
  }

  function handlePointerLeave() {
    if (!isDragging) {
      hoverInSelection = false;
      hoverPos = null;
    }
  }

  const rangeHighlightPlugin = {
    id: 'rangeHighlight',
    afterDatasetsDraw(c: Chart) {
      if (mode !== 'timeline' || !selection || !c.scales?.x || !c.chartArea) return;
      const area = c.chartArea;
      const xScale = c.scales.x;
      const p1 = xScale.getPixelForValue(selection.startTs);
      const p2 = xScale.getPixelForValue(selection.endTs);
      const left = Math.max(area.left, Math.min(p1, p2));
      const right = Math.min(area.right, Math.max(p1, p2));
      if (right <= left) return;

      const colors = readThemeChartColors();
      const ctx = c.ctx;
      ctx.save();
      ctx.fillStyle = theme === 'terminal' ? 'rgba(56, 255, 130, 0.12)' : 'rgba(59, 130, 246, 0.14)';
      ctx.fillRect(left, area.top, right - left, area.bottom - area.top);

      ctx.strokeStyle = theme === 'terminal' ? colors.axisLeft : '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(left, area.top);
      ctx.lineTo(left, area.bottom);
      ctx.moveTo(right, area.top);
      ctx.lineTo(right, area.bottom);
      ctx.stroke();
      ctx.restore();
    },
  };

  function getTimelineSpanMs(): number {
    const points = validTimelinePoints;
    const start =
      timeseries?.sinceMs && timeseries.sinceMs > 0
        ? timeseries.sinceMs
        : points[0]?.timestamp;
    return start === undefined ? 0 : Math.max(0, Date.now() - start);
  }

  function buildChartData() {
    const colors = readThemeChartColors();
    if (mode === 'timeline') {
      const points = validTimelinePoints;
      const spanMs = getTimelineSpanMs();
      return {
        labels: points.map((p) => fmtTimelineTick(p.timestamp, spanMs)),
        rawTimestamps: points.map((p) => p.timestamp),
        datasets: SERIES_META.map((s) => ({
          label: s.label,
          data: points.map((p) => ({ x: p.timestamp, y: p[s.field] })),
          yAxisID: s.axis === 'right' ? 'yRight' : 'y',
          borderColor: colors.series[s.key],
          backgroundColor: colors.series[s.key] + '22',
          borderWidth: 2,
          borderDash: s.axis === 'right' ? [5, 3] : undefined,
          pointRadius: points.length > 40 ? 0 : 2.5,
          pointHoverRadius: 4,
          spanGaps: true,
          tension: 0,
          fill: 'origin',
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
              type: 'linear' as const,
              min: timeseries?.sinceMs && timeseries.sinceMs > 0 ? timeseries.sinceMs : undefined,
              max: Date.now(),
              ticks: {
                color: colors.muted,
                maxRotation: 0,
                autoSkipPadding: 14,
                maxTicksLimit: 12,
                callback: (value: string | number) =>
                  fmtTimelineTick(Number(value), getTimelineSpanMs()),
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
          enabled: true,
          filter: () => !(mode === 'timeline' && (isDragging || (selection !== null && hoverInSelection))),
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
                return fmtTimestampTooltipTitle(data.rawTimestamps[item.dataIndex]);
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
        plugins: [rangeHighlightPlugin],
      });
      chartType = desiredType;
    } else {
      chart.data = data;
      chart.options = commonOptions;
      chart.update('none');
    }
  }

  $effect(() => {
    // Clear selection when leaving timeline mode
    if (mode !== 'timeline' && selection !== null) {
      clearSelection();
    }
  });

  $effect(() => {
    if (!selection) return;
    const onDocClick = (evt: MouseEvent) => {
      if (chartWrapEl && !chartWrapEl.contains(evt.target as Node)) {
        clearSelection();
      }
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') clearSelection();
    };
    document.addEventListener('pointerdown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  });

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

      {#if mode === 'timeline' && selection && selectionStats}
        <button
          type="button"
          class="ti-control px-2.5 py-1 text-xs font-mono-num flex items-center gap-1.5 cursor-pointer"
          style="border-color: var(--accent);"
          onclick={clearSelection}
          title="Clear selected range"
        >
          <span>{selectionStats.requests} reqs · {fmtCompact(selectionStats.total)} tokens</span>
          <span style="color: var(--muted);">×</span>
        </button>
      {:else if mode === 'timeline'}
        <span class="text-xs" style="color: var(--muted);">Drag on graph to measure A → B</span>
      {:else}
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

  <div
    bind:this={chartWrapEl}
    class="relative h-[280px] w-full select-none"
    style={mode === 'timeline' ? 'cursor: crosshair;' : undefined}
  >
    <canvas
      bind:this={canvasEl}
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointerleave={handlePointerLeave}
    ></canvas>
    {#if mode === 'timeline' && selectionStats && hoverInSelection && hoverPos && !isDragging}
      <div
        class="pointer-events-none absolute z-10 w-[236px] rounded-md border p-2.5 text-xs shadow-lg"
        style="left: {tipCoords.left}px; top: {tipCoords.top}px; background: var(--surface); border-color: var(--border); color: var(--text);"
      >
        <div class="mb-1.5 pb-1 border-b" style="border-color: var(--border);">
          <div class="font-medium">Selected Range (A → B)</div>
          <div class="font-mono-num text-[10px]" style="color: var(--muted);">
            {fmtTimestampTooltipTitle(selectionStats.startTs)}
          </div>
          <div class="font-mono-num text-[10px]" style="color: var(--muted);">
            → {fmtTimestampTooltipTitle(selectionStats.endTs)}
          </div>
        </div>
        <div class="space-y-1 font-mono-num">
          <div class="flex items-center justify-between">
            <span style="color: var(--muted);">Requests</span>
            <span>{fmt(selectionStats.requests)}</span>
          </div>
          {#each SERIES_META as s (s.key)}
            {#if visibleSeries[s.key]}
              <div class="flex items-center justify-between">
                <span class="flex items-center gap-1.5">
                  <span class="inline-block w-2 h-2 rounded-full" style="background: var({s.cssVar});"></span>
                  <span style="color: var(--muted);">{s.label}</span>
                </span>
                <span>{fmt(selectionStats[s.key])}</span>
              </div>
            {/if}
          {/each}
          <div class="flex items-center justify-between pt-1 border-t font-medium" style="border-color: var(--border);">
            <span>Total</span>
            <span>{fmt(selectionStats.total)}</span>
          </div>
        </div>
      </div>
    {/if}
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
