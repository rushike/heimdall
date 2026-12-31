<script lang="ts">
  import type { ContextResponse, RequestDetail, TurnDeltaResponse } from '../lib/types';
  import TurnDeltaView from './TurnDeltaView.svelte';

  type DrawerTab = 'delta' | 'context' | 'raw';

  interface Props {
    requestId: string | null;
    onClose: () => void;
    onSelectRequest?: (id: string) => void;
  }

  let { requestId, onClose, onSelectRequest }: Props = $props();

  let activeTab = $state<DrawerTab>('delta');
  let detail = $state<RequestDetail | null>(null);
  let ctx = $state<ContextResponse | null>(null);
  let delta = $state<TurnDeltaResponse | null>(null);
  let loading = $state(false);
  let ctxLoading = $state(false);
  let ctxError = $state(false);
  let deltaLoading = $state(false);
  let deltaError = $state(false);

  const COLLAPSE_CHARS = 2000;

  const metaJson = $derived.by(() => {
    if (!detail) return '';
    const {
      request_body: _req,
      response_body: _res,
      prompt_text: _p,
      first_prompt_text: _fp,
      context_text: _c,
      ...meta
    } = detail;
    return JSON.stringify(meta, null, 2);
  });

  $effect(() => {
    const id = requestId;
    if (!id) {
      detail = null;
      ctx = null;
      delta = null;
      return;
    }

    let cancelled = false;
    activeTab = 'delta';
    loading = true;
    ctxLoading = true;
    deltaLoading = true;
    ctxError = false;
    deltaError = false;
    detail = null;
    ctx = null;
    delta = null;

    fetch('/api/requests/' + encodeURIComponent(id))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('failed'))))
      .then((data: RequestDetail) => {
        if (!cancelled) detail = data;
      })
      .finally(() => {
        if (!cancelled) loading = false;
      });

    fetch('/api/requests/' + encodeURIComponent(id) + '/context')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: ContextResponse | null) => {
        if (!cancelled) ctx = data;
      })
      .catch(() => {
        if (!cancelled) ctxError = true;
      })
      .finally(() => {
        if (!cancelled) ctxLoading = false;
      });

    fetch('/api/requests/' + encodeURIComponent(id) + '/delta')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: TurnDeltaResponse | null) => {
        if (cancelled) return;
        delta = data;
        if (data && data.new_request_blocks.length === 0 && data.response_blocks.length === 0) {
          activeTab = 'context';
        }
      })
      .catch(() => {
        if (!cancelled) deltaError = true;
      })
      .finally(() => {
        if (!cancelled) deltaLoading = false;
      });

    return () => {
      cancelled = true;
    };
  });
</script>

{#if requestId}
  <aside
    class="fixed top-0 right-0 h-screen w-[min(672px,95vw)] overflow-y-auto overscroll-contain z-50 border-l"
    style="background: var(--surface); border-color: var(--border);"
  >
    <div
      class="sticky top-0 z-10 px-5 pt-4 pb-2 border-b"
      style="background: var(--surface); border-color: var(--border);"
    >
      <div class="flex items-center justify-between mb-3">
        <div class="flex items-center gap-2 min-w-0">
          <strong class="text-sm">Request Detail</strong>
          <code class="text-[11px] font-mono-num truncate" style="color: var(--muted);">
            {requestId.slice(0, 8)}…
          </code>
        </div>
        <button type="button" class="ti-control px-3 py-1 text-xs cursor-pointer" onclick={onClose}>
          Close
        </button>
      </div>

      <div class="flex items-center gap-1">
        {#each ([
          ['delta', 'Delta'],
          ['context', 'Context'],
          ['raw', 'Raw'],
        ] as Array<[DrawerTab, string]>) as [key, label] (key)}
          <button
            type="button"
            class="px-3 py-1 text-xs rounded cursor-pointer border"
            style={activeTab === key
              ? 'background: var(--accent); color: #fff; border-color: var(--accent);'
              : 'background: transparent; color: var(--muted); border-color: transparent;'}
            onclick={() => (activeTab = key)}
          >
            {label}
            {#if key === 'delta' && delta && (delta.has_new_reasoning || delta.has_response_reasoning)}
              <span class="ml-1 inline-block w-1.5 h-1.5 rounded-full" style="background: var(--amber);"></span>
            {/if}
          </button>
        {/each}
      </div>
    </div>

    <div class="p-5">
      {#if loading && activeTab !== 'delta'}
        <p class="text-xs" style="color: var(--muted);">Loading…</p>
      {:else if activeTab === 'delta'}
        <TurnDeltaView
          {delta}
          loading={deltaLoading}
          error={deltaError}
          {onSelectRequest}
        />
      {:else if activeTab === 'context' && detail}
        <div class="space-y-3 text-xs">
          <div>
            <div class="mb-1" style="color: var(--muted);">Prompt</div>
            <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{detail.prompt_text || '—'}</pre>
          </div>

          <div>
            {#if !ctxLoading && !ctxError && ctx?.context_text && ctx.context_text.length > COLLAPSE_CHARS}
              <details class="rounded border" style="background: var(--bg); border-color: var(--border);">
                <summary class="flex items-center justify-between px-2.5 py-2 cursor-pointer select-none" style="color: var(--muted);">
                  <span>Entire Context (on demand)</span>
                  <span class="text-[10px] font-mono-num">{ctx.context_text.length.toLocaleString()} chars (expand)</span>
                </summary>
                <pre class="scroll-box p-2.5 border-t font-mono-num whitespace-pre-wrap break-words" style="border-color: var(--border);">{ctx.context_text}</pre>
              </details>
            {:else}
              <div class="mb-1" style="color: var(--muted);">Entire Context (on demand)</div>
              <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{ctxLoading ? 'Loading…' : ctxError ? 'Failed to load context' : ctx?.context_text || '—'}</pre>
            {/if}
          </div>

          <div>
            <div class="mb-1" style="color: var(--muted);">Assistant Response (on demand)</div>
            <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{ctxLoading ? 'Loading…' : ctx?.assistant_text || '—'}</pre>
          </div>
        </div>
      {:else if activeTab === 'raw' && detail}
        <div class="space-y-3 text-xs">
          <div>
            <div class="mb-1" style="color: var(--muted);">Metadata</div>
            <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{metaJson}</pre>
          </div>

          {#if detail.request_body}
            {#if detail.request_body.length > COLLAPSE_CHARS}
              <details class="rounded border" style="background: var(--bg); border-color: var(--border);">
                <summary class="flex items-center justify-between px-2.5 py-2 cursor-pointer select-none" style="color: var(--muted);">
                  <span>{detail.request_truncated ? 'Raw Request Body (truncated)' : 'Raw Request Body'}</span>
                  <span class="text-[10px] font-mono-num">{detail.request_body.length.toLocaleString()} chars (expand)</span>
                </summary>
                <pre class="scroll-box p-2.5 border-t font-mono-num whitespace-pre-wrap break-words" style="border-color: var(--border);">{detail.request_body}</pre>
              </details>
            {:else}
              <div>
                <div class="mb-1" style="color: var(--muted);">
                  {detail.request_truncated ? 'Raw Request Body (truncated)' : 'Raw Request Body'}
                </div>
                <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{detail.request_body}</pre>
              </div>
            {/if}
          {/if}

          {#if detail.response_body}
            {#if detail.response_body.length > COLLAPSE_CHARS}
              <details class="rounded border" style="background: var(--bg); border-color: var(--border);">
                <summary class="flex items-center justify-between px-2.5 py-2 cursor-pointer select-none" style="color: var(--muted);">
                  <span>{detail.response_truncated ? 'Raw Response Body (truncated)' : 'Raw Response Body'}</span>
                  <span class="text-[10px] font-mono-num">{detail.response_body.length.toLocaleString()} chars (expand)</span>
                </summary>
                <pre class="scroll-box p-2.5 border-t font-mono-num whitespace-pre-wrap break-words" style="border-color: var(--border);">{detail.response_body}</pre>
              </details>
            {:else}
              <div>
                <div class="mb-1" style="color: var(--muted);">
                  {detail.response_truncated ? 'Raw Response Body (truncated)' : 'Raw Response Body'}
                </div>
                <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{detail.response_body}</pre>
              </div>
            {/if}
          {/if}
        </div>
      {/if}
    </div>
  </aside>
{/if}
