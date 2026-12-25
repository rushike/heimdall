<script lang="ts">
  import { fmt } from '../lib/format';
  import type { RequestRow } from '../lib/types';

  interface ColumnDef {
    key: string;
    label: string;
    defaultWidth: number;
    defaultVisible: boolean;
    align?: 'left' | 'right';
    value: (r: RequestRow) => string;
    title?: (r: RequestRow) => string;
    color?: (r: RequestRow) => string | undefined;
  }

  const STORAGE_KEY = 'heimdall-recent-table-v1';
  const MIN_COL_WIDTH = 50;

  function fmtBytes(val: number | null | undefined): string {
    if (val == null || !Number.isFinite(val)) return '—';
    if (val < 1024) return `${val}B`;
    if (val < 1024 * 1024) return `${(val / 1024).toFixed(1)}KB`;
    return `${(val / (1024 * 1024)).toFixed(2)}MB`;
  }

  const COLUMNS: ColumnDef[] = [
    {
      key: 'time',
      label: 'Time',
      defaultWidth: 96,
      defaultVisible: true,
      value: (r) => new Date(r.timestamp).toLocaleTimeString(),
    },
    {
      key: 'client',
      label: 'Client',
      defaultWidth: 110,
      defaultVisible: true,
      value: (r) => r.client_hint || '—',
      title: (r) => r.client_hint || '',
    },
    {
      key: 'provider',
      label: 'Provider',
      defaultWidth: 100,
      defaultVisible: true,
      value: (r) => r.provider || '—',
    },
    {
      key: 'host',
      label: 'Host',
      defaultWidth: 170,
      defaultVisible: false,
      value: (r) => r.host || '—',
      title: (r) => r.host || '',
    },
    {
      key: 'method',
      label: 'Method',
      defaultWidth: 74,
      defaultVisible: true,
      value: (r) => r.method || '—',
    },
    {
      key: 'path',
      label: 'Path',
      defaultWidth: 220,
      defaultVisible: true,
      value: (r) => r.path || '—',
      title: (r) => (r.path ? `${r.host ? r.host : ''}${r.path}` : ''),
    },
    {
      key: 'model',
      label: 'Model',
      defaultWidth: 170,
      defaultVisible: true,
      value: (r) => r.model || '—',
      title: (r) => r.model || '',
    },
    {
      key: 'conv_id',
      label: 'Conv ID',
      defaultWidth: 90,
      defaultVisible: true,
      value: (r) => (r.conv_id ? r.conv_id.slice(0, 8) : '—'),
      title: (r) => r.conv_id || '',
    },
    {
      key: 'tag',
      label: 'Tag',
      defaultWidth: 90,
      defaultVisible: true,
      value: (r) => r.conv_tag || '—',
      title: (r) => r.conv_tag || '',
    },
    {
      key: 'mode',
      label: 'Mode',
      defaultWidth: 76,
      defaultVisible: true,
      value: (r) => r.routing_mode || '—',
    },
    {
      key: 'stream',
      label: 'Stream',
      defaultWidth: 68,
      defaultVisible: false,
      value: (r) => (r.stream === undefined ? '—' : r.stream ? 'yes' : 'no'),
    },
    {
      key: 'status',
      label: 'Status',
      defaultWidth: 68,
      defaultVisible: true,
      value: (r) => String(r.status_code),
      color: (r) => (r.status_code >= 400 ? 'var(--red)' : 'var(--green)'),
    },
    {
      key: 'in',
      label: 'In',
      defaultWidth: 78,
      defaultVisible: true,
      align: 'right',
      value: (r) => fmt(r.input_tokens),
    },
    {
      key: 'out',
      label: 'Out',
      defaultWidth: 72,
      defaultVisible: true,
      align: 'right',
      value: (r) => fmt(r.output_tokens),
    },
    {
      key: 'cache',
      label: 'Cache',
      defaultWidth: 78,
      defaultVisible: true,
      align: 'right',
      value: (r) => fmt(r.cache_read_tokens),
    },
    {
      key: 'cache_write',
      label: 'Cache Write',
      defaultWidth: 92,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmt(r.cache_write_tokens ?? null),
    },
    {
      key: 'reasoning',
      label: 'Reasoning',
      defaultWidth: 86,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmt(r.reasoning_tokens),
    },
    {
      key: 'total',
      label: 'Total',
      defaultWidth: 84,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmt(r.total_tokens),
    },
    {
      key: 'ctx_msgs',
      label: 'Ctx Msgs',
      defaultWidth: 78,
      defaultVisible: true,
      align: 'right',
      value: (r) => fmt(r.context_messages_count),
    },
    {
      key: 'ctx_chars',
      label: 'Ctx Chars',
      defaultWidth: 84,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmt(r.context_chars ?? null),
    },
    {
      key: 'tools',
      label: 'Tools',
      defaultWidth: 64,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmt(r.tools_count ?? null),
    },
    {
      key: 'req_bytes',
      label: 'Req Size',
      defaultWidth: 82,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmtBytes(r.request_bytes),
    },
    {
      key: 'res_bytes',
      label: 'Res Size',
      defaultWidth: 82,
      defaultVisible: false,
      align: 'right',
      value: (r) => fmtBytes(r.response_bytes),
    },
    {
      key: 'ttft',
      label: 'TTFT',
      defaultWidth: 78,
      defaultVisible: true,
      align: 'right',
      value: (r) => (r.ttft_ms != null ? `${r.ttft_ms}ms` : '—'),
    },
    {
      key: 'latency',
      label: 'Latency',
      defaultWidth: 82,
      defaultVisible: true,
      align: 'right',
      value: (r) => `${r.latency_ms}ms`,
    },
    {
      key: 'stop_reason',
      label: 'Stop',
      defaultWidth: 100,
      defaultVisible: false,
      value: (r) => r.stop_reason || '—',
      title: (r) => r.stop_reason || '',
    },
    {
      key: 'error',
      label: 'Error',
      defaultWidth: 180,
      defaultVisible: false,
      value: (r) => r.error_message || '—',
      title: (r) => r.error_message || '',
      color: (r) => (r.error_message ? 'var(--red)' : undefined),
    },
  ];

  const VALID_KEYS = new Set(COLUMNS.map((c) => c.key));
  const DEFAULT_VISIBLE = COLUMNS.filter((c) => c.defaultVisible).map((c) => c.key);

  interface StoredTablePrefs {
    visible: string[];
    widths: Record<string, number>;
  }

  function loadPrefs(): StoredTablePrefs {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredTablePrefs>;
        const visible = Array.isArray(parsed.visible)
          ? parsed.visible.filter((k): k is string => typeof k === 'string' && VALID_KEYS.has(k))
          : [];
        const widths: Record<string, number> = {};
        if (parsed.widths && typeof parsed.widths === 'object') {
          for (const [k, v] of Object.entries(parsed.widths)) {
            if (VALID_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) && v >= MIN_COL_WIDTH) {
              widths[k] = Math.round(v);
            }
          }
        }
        return {
          visible: visible.length > 0 ? visible : [...DEFAULT_VISIBLE],
          widths,
        };
      }
    } catch {
      // ignore malformed localStorage
    }
    return { visible: [...DEFAULT_VISIBLE], widths: {} };
  }

  interface Props {
    requests: RequestRow[];
    filterProvider: string;
    filterModel: string;
    filterClient: string;
    onSelect: (id: string) => void;
  }

  let {
    requests,
    filterProvider = $bindable(''),
    filterModel = $bindable(''),
    filterClient = $bindable(''),
    onSelect,
  }: Props = $props();

  const initialPrefs = loadPrefs();
  let visibleKeys = $state<string[]>(initialPrefs.visible);
  let widths = $state<Record<string, number>>(initialPrefs.widths);
  let menuOpen = $state(false);
  let menuContainer: HTMLDivElement | undefined = $state();

  const activeColumns = $derived(
    COLUMNS.filter((c) => visibleKeys.includes(c.key)),
  );

  function savePrefs() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ visible: visibleKeys, widths }),
      );
    } catch {
      // ignore storage quota errors
    }
  }

  function colWidth(col: ColumnDef): number {
    return widths[col.key] ?? col.defaultWidth;
  }

  function toggleColumn(key: string) {
    if (visibleKeys.includes(key)) {
      if (visibleKeys.length <= 1) return; // keep at least one column visible
      visibleKeys = visibleKeys.filter((k) => k !== key);
    } else {
      visibleKeys = [...visibleKeys, key];
    }
    savePrefs();
  }

  function resetTablePrefs() {
    visibleKeys = [...DEFAULT_VISIBLE];
    widths = {};
    savePrefs();
  }

  function resetColumnWidth(key: string) {
    const next = { ...widths };
    delete next[key];
    widths = next;
    savePrefs();
  }

  // Drag-to-resize using pointer capture
  let resizingKey: string | null = null;
  let resizeStartX = 0;
  let resizeStartWidth = 0;

  function onResizeDown(e: PointerEvent, col: ColumnDef) {
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    resizingKey = col.key;
    resizeStartX = e.clientX;
    resizeStartWidth = colWidth(col);
  }

  function onResizeMove(e: PointerEvent) {
    if (!resizingKey) return;
    const delta = e.clientX - resizeStartX;
    const nextWidth = Math.max(MIN_COL_WIDTH, Math.round(resizeStartWidth + delta));
    widths = { ...widths, [resizingKey]: nextWidth };
  }

  function onResizeUp(e: PointerEvent) {
    if (!resizingKey) return;
    const target = e.currentTarget as HTMLElement;
    if (target.hasPointerCapture(e.pointerId)) {
      target.releasePointerCapture(e.pointerId);
    }
    resizingKey = null;
    savePrefs();
  }

  function onWindowClick(e: MouseEvent) {
    if (!menuOpen || !menuContainer) return;
    if (!menuContainer.contains(e.target as Node)) {
      menuOpen = false;
    }
  }
</script>

<svelte:window onclick={onWindowClick} />

<section class="ti-card p-4">
  <div class="flex flex-wrap items-center gap-2.5 mb-3">
    <strong class="text-sm mr-1">Recent Requests</strong>
    <input bind:value={filterProvider} placeholder="Filter provider..." class="ti-control px-2.5 py-1 text-xs" />
    <input bind:value={filterModel} placeholder="Filter model..." class="ti-control px-2.5 py-1 text-xs" />
    <input bind:value={filterClient} placeholder="Filter client..." class="ti-control px-2.5 py-1 text-xs" />

    <div class="relative ml-auto" bind:this={menuContainer}>
      <button
        type="button"
        class="ti-control px-2.5 py-1 text-xs cursor-pointer"
        onclick={() => (menuOpen = !menuOpen)}
      >
        Columns ({activeColumns.length}/{COLUMNS.length})
      </button>

      {#if menuOpen}
        <div
          class="absolute right-0 mt-1.5 z-30 w-56 rounded-md p-2.5 shadow-lg border"
          style="background: var(--surface); border-color: var(--border);"
        >
          <div class="flex items-center justify-between mb-2 pb-1.5 border-b" style="border-color: var(--border);">
            <span class="text-[11px] font-medium" style="color: var(--muted);">Toggle columns</span>
            <button
              type="button"
              class="text-[11px] underline cursor-pointer"
              style="color: var(--accent);"
              onclick={resetTablePrefs}
            >
              Reset
            </button>
          </div>
          <div class="max-h-72 overflow-y-auto space-y-1">
            {#each COLUMNS as col (col.key)}
              <label class="flex items-center gap-2 px-1 py-0.5 rounded text-xs cursor-pointer hover:opacity-85">
                <input
                  type="checkbox"
                  checked={visibleKeys.includes(col.key)}
                  disabled={visibleKeys.includes(col.key) && visibleKeys.length <= 1}
                  onchange={() => toggleColumn(col.key)}
                />
                <span class="flex-1 truncate">{col.label}</span>
              </label>
            {/each}
          </div>
          <div class="mt-2 pt-1.5 border-t text-[10px]" style="border-color: var(--border); color: var(--muted);">
            Drag column edges to resize; double-click to reset width.
          </div>
        </div>
      {/if}
    </div>
  </div>

  <div class="overflow-x-auto">
    <table class="border-collapse text-xs table-fixed" style="width: {activeColumns.reduce((sum, c) => sum + colWidth(c), 0)}px; min-width: 100%;">
      <colgroup>
        {#each activeColumns as col (col.key)}
          <col style="width: {colWidth(col)}px;" />
        {/each}
      </colgroup>
      <thead>
        <tr style="color: var(--muted); border-bottom: 1px solid var(--border);">
          {#each activeColumns as col (col.key)}
            <th
              class="relative font-medium py-2 px-2 select-none whitespace-nowrap overflow-hidden text-ellipsis {col.align === 'right' ? 'text-right' : 'text-left'}"
              title={col.label}
            >
              {col.label}
              <span
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize {col.label} column"
                class="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:opacity-100 opacity-0 transition-opacity"
                style="background: var(--accent);"
                onpointerdown={(e) => onResizeDown(e, col)}
                onpointermove={onResizeMove}
                onpointerup={onResizeUp}
                onpointercancel={onResizeUp}
                ondblclick={() => resetColumnWidth(col.key)}
              ></span>
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each requests as r (r.id)}
          <tr
            class="border-b cursor-pointer transition-colors"
            style="border-color: var(--border);"
            onmouseenter={(e) => ((e.currentTarget as HTMLElement).style.background = 'var(--surface-2)')}
            onmouseleave={(e) => ((e.currentTarget as HTMLElement).style.background = 'transparent')}
            onclick={() => onSelect(r.id)}
          >
            {#each activeColumns as col (col.key)}
              <td
                class="py-1.5 px-2 font-mono-num truncate {col.align === 'right' ? 'text-right' : 'text-left'}"
                style={col.color?.(r) ? `color: ${col.color(r)};` : undefined}
                title={col.title?.(r) || col.value(r)}
              >
                {col.value(r)}
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</section>
