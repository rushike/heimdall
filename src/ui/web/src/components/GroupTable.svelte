<script lang="ts">
  import { fmt, shortId } from '../lib/format';
  import type { SummaryRow } from '../lib/types';

  interface Props {
    title: string;
    rows: SummaryRow[];
    shortenIds?: boolean;
    pageSize?: number;
    onSelect?: (key: string) => void;
  }

  let { title, rows, shortenIds = false, pageSize, onSelect }: Props = $props();

  let page = $state(0);
  const totalPages = $derived(pageSize && pageSize > 0 ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1);
  const safePage = $derived(Math.min(page, totalPages - 1));
  const visibleRows = $derived(
    pageSize && pageSize > 0
      ? rows.slice(safePage * pageSize, (safePage + 1) * pageSize)
      : rows,
  );
  const showPagination = $derived(Boolean(pageSize && pageSize > 0 && rows.length > pageSize));
</script>

<div class="ti-card p-4 overflow-x-auto">
  <div class="flex items-center justify-between gap-2 mb-2">
    <div class="text-xs font-semibold">{title}</div>
    {#if pageSize && rows.length > 0}
      <div class="text-[11px] font-mono-num" style="color: var(--muted);">
        {rows.length} shown
      </div>
    {/if}
  </div>
  <table class="w-full border-collapse text-xs">
    <thead>
      <tr style="color: var(--muted); border-bottom: 1px solid var(--border);">
        <th class="text-left font-medium py-1.5 px-2">Name</th>
        <th class="text-right font-medium py-1.5 px-2">Reqs</th>
        <th class="text-right font-medium py-1.5 px-2">In</th>
        <th class="text-right font-medium py-1.5 px-2">Out</th>
        <th class="text-right font-medium py-1.5 px-2">Cached</th>
        <th class="text-right font-medium py-1.5 px-2">Total</th>
      </tr>
    </thead>
    <tbody>
      {#if visibleRows.length === 0}
        <tr>
          <td colspan="6" class="py-3 px-2 text-center" style="color: var(--muted);">—</td>
        </tr>
      {:else}
        {#each visibleRows as r (r.group_key)}
          <tr
            class="border-b transition-colors {onSelect ? 'cursor-pointer' : ''}"
            style="border-color: var(--border);"
            onmouseenter={(e) => ((e.currentTarget as HTMLElement).style.background = 'var(--surface-2)')}
            onmouseleave={(e) => ((e.currentTarget as HTMLElement).style.background = 'transparent')}
            onclick={() => onSelect?.(r.group_key)}
          >
            <td class="py-1.5 px-2 font-mono-num" title={r.group_key}>
              {shortenIds ? shortId(r.group_key) : r.group_key}
            </td>
            <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.requests)}</td>
            <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.input_tokens)}</td>
            <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.output_tokens)}</td>
            <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.cache_read_tokens)}</td>
            <td class="py-1.5 px-2 text-right font-mono-num">{fmt(r.total_tokens)}</td>
          </tr>
        {/each}
      {/if}
    </tbody>
  </table>
  {#if showPagination}
    <div class="flex items-center justify-between gap-2 mt-2.5 pt-2 text-[11px] font-mono-num" style="border-top: 1px solid var(--border); color: var(--muted);">
      <span>
        {safePage * (pageSize ?? 0) + 1}–{Math.min((safePage + 1) * (pageSize ?? 0), rows.length)} of {rows.length}
      </span>
      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="ti-control px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          disabled={safePage === 0}
          onclick={() => (page = Math.max(0, safePage - 1))}
        >
          Prev
        </button>
        <span>{safePage + 1} / {totalPages}</span>
        <button
          type="button"
          class="ti-control px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          disabled={safePage >= totalPages - 1}
          onclick={() => (page = Math.min(totalPages - 1, safePage + 1))}
        >
          Next
        </button>
      </div>
    </div>
  {/if}
</div>
