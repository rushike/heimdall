<script lang="ts">
  import type { ContextResponse, RequestDetail } from '../lib/types';

  interface Props {
    requestId: string | null;
    onClose: () => void;
  }

  let { requestId, onClose }: Props = $props();

  let detail = $state<RequestDetail | null>(null);
  let ctx = $state<ContextResponse | null>(null);
  let loading = $state(false);
  let ctxLoading = $state(false);
  let ctxError = $state(false);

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
      return;
    }

    let cancelled = false;
    loading = true;
    ctxLoading = true;
    ctxError = false;
    detail = null;
    ctx = null;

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

    return () => {
      cancelled = true;
    };
  });
</script>

{#if requestId}
  <aside
    class="fixed top-0 right-0 h-screen w-[min(600px,95vw)] overflow-y-auto p-5 z-50 border-l"
    style="background: var(--surface); border-color: var(--border);"
  >
    <div class="flex items-center justify-between mb-3">
      <strong class="text-sm">Request Detail</strong>
      <button type="button" class="ti-control px-3 py-1 text-xs cursor-pointer" onclick={onClose}>
        Close
      </button>
    </div>

    {#if loading}
      <p class="text-xs" style="color: var(--muted);">Loading…</p>
    {:else if detail}
      <div class="space-y-3 text-xs">
        <div>
          <div class="mb-1" style="color: var(--muted);">Metadata</div>
          <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{metaJson}</pre>
        </div>

        <div>
          <div class="mb-1" style="color: var(--muted);">Prompt</div>
          <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{detail.prompt_text || '—'}</pre>
        </div>

        <div>
          <div class="mb-1" style="color: var(--muted);">Entire Context (on demand)</div>
          <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{ctxLoading ? 'Loading…' : ctxError ? 'Failed to load context' : ctx?.context_text || '—'}</pre>
        </div>

        <div>
          <div class="mb-1" style="color: var(--muted);">Assistant Response (on demand)</div>
          <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{ctxLoading ? 'Loading…' : ctx?.assistant_text || '—'}</pre>
        </div>

        {#if detail.request_body}
          <div>
            <div class="mb-1" style="color: var(--muted);">
              {detail.request_truncated ? 'Raw Request Body (truncated)' : 'Raw Request Body'}
            </div>
            <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{detail.request_body}</pre>
          </div>
        {/if}

        {#if detail.response_body}
          <div>
            <div class="mb-1" style="color: var(--muted);">
              {detail.response_truncated ? 'Raw Response Body (truncated)' : 'Raw Response Body'}
            </div>
            <pre class="scroll-box p-2.5 rounded border font-mono-num whitespace-pre-wrap break-words" style="background: var(--bg); border-color: var(--border);">{detail.response_body}</pre>
          </div>
        {/if}
      </div>
    {/if}
  </aside>
{/if}
