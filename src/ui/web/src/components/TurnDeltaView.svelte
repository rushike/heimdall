<script lang="ts">
  import type { TurnBlock, TurnBlockKind, TurnDeltaResponse } from '../lib/types';

  interface Props {
    delta: TurnDeltaResponse | null;
    loading: boolean;
    error: boolean;
    onSelectRequest?: (id: string) => void;
  }

  let { delta, loading, error, onSelectRequest }: Props = $props();

  const COLLAPSE_CHARS = 500;

  function badgeMeta(kind: TurnBlockKind): { label: string; color: string } {
    switch (kind) {
      case 'thinking':
        return { label: 'Thinking', color: 'var(--amber)' };
      case 'redacted_thinking':
        return { label: 'Thinking (encrypted)', color: 'var(--amber)' };
      case 'tool_call':
        return { label: 'Tool Call', color: 'var(--accent)' };
      case 'tool_result':
        return { label: 'Tool Result', color: 'var(--muted)' };
      case 'assistant_text':
        return { label: 'Assistant', color: 'var(--green)' };
      case 'user':
        return { label: 'User', color: 'var(--text)' };
      case 'system':
        return { label: 'System', color: 'var(--muted)' };
      default:
        return { label: 'Block', color: 'var(--muted)' };
    }
  }

  function shouldCollapse(block: TurnBlock): boolean {
    return block.kind === 'tool_result' && block.text.length > COLLAPSE_CHARS;
  }

  function shortId(id: string): string {
    return id.length > 10 ? `${id.slice(0, 8)}…` : id;
  }
</script>

{#if loading}
  <p class="text-xs" style="color: var(--muted);">Computing turn delta…</p>
{:else if error}
  <p class="text-xs" style="color: var(--amber);">Failed to compute turn delta.</p>
{:else if !delta}
  <p class="text-xs" style="color: var(--muted);">No raw request payload available for delta view.</p>
{:else}
  <div class="space-y-4 text-xs">
    <div
      class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded border"
      style="background: var(--bg); border-color: var(--border);"
    >
      <div class="flex flex-wrap items-center gap-2">
        {#if delta.prev_request_id}
          <span>
            vs prev
            {#if onSelectRequest}
              <button
                type="button"
                class="underline font-mono-num cursor-pointer"
                style="color: var(--accent);"
                onclick={() => onSelectRequest?.(delta.prev_request_id!)}
              >
                {shortId(delta.prev_request_id)}
              </button>
            {:else}
              <code class="font-mono-num">{shortId(delta.prev_request_id)}</code>
            {/if}
          </span>
          <span style="color: var(--muted);">
            ({delta.match_mode === 'conv_id' ? 'linked conv' : 'prefix match'})
          </span>
        {:else}
          <span style="color: var(--muted);">No prior turn matched (showing tail)</span>
        {/if}
      </div>
      <div class="font-mono-num" style="color: var(--muted);">
        {delta.common_prefix_blocks} unchanged · {delta.new_request_blocks.length} new / {delta.total_request_blocks}
      </div>
    </div>

    {#if delta.request_truncated || delta.response_truncated}
      <div
        class="px-2.5 py-1.5 rounded border text-[11px]"
        style="border-color: var(--amber); color: var(--amber);"
      >
        Body was truncated at capture time ({delta.request_truncated ? 'request' : ''}{delta.request_truncated && delta.response_truncated ? ' + ' : ''}{delta.response_truncated ? 'response' : ''}).
      </div>
    {/if}

    <div>
      <div class="flex items-center justify-between mb-1.5">
        <span class="font-medium" style="color: var(--muted);">
          Added in Request ({delta.new_request_blocks.length})
        </span>
        {#if delta.has_new_reasoning}
          <span class="text-[11px] font-medium" style="color: var(--amber);">Includes reasoning</span>
        {/if}
      </div>

      {#if delta.new_request_blocks.length === 0}
        <div
          class="p-2.5 rounded border"
          style="background: var(--bg); border-color: var(--border); color: var(--muted);"
        >
          Identical request blocks to previous turn.
        </div>
      {:else}
        <div class="space-y-2">
          {#each delta.new_request_blocks as block, idx (`req-${idx}-${block.hash}`)}
            <div
              class="rounded border overflow-hidden"
              style="background: var(--bg); border-color: var(--border);"
            >
              {#if shouldCollapse(block)}
                <details>
                  <summary class="flex items-center gap-2 px-2.5 py-1.5 cursor-pointer select-none">
                    <span class="font-semibold uppercase text-[10px]" style="color: {badgeMeta(block.kind).color};">
                      {badgeMeta(block.kind).label}
                    </span>
                    {#if block.label}
                      <code class="text-[11px]" style="color: var(--text);">{block.label}</code>
                    {/if}
                    <span class="ml-auto text-[10px] font-mono-num" style="color: var(--muted);">
                      {block.text.length.toLocaleString()} chars (expand)
                    </span>
                  </summary>
                  <pre class="scroll-box p-2.5 border-t font-mono-num whitespace-pre-wrap break-words" style="border-color: var(--border);">{block.text}</pre>
                </details>
              {:else}
                <div
                  class="flex items-center gap-2 px-2.5 py-1.5 border-b"
                  style="border-color: var(--border);"
                >
                  <span class="font-semibold uppercase text-[10px]" style="color: {badgeMeta(block.kind).color};">
                    {badgeMeta(block.kind).label}
                  </span>
                  {#if block.label}
                    <code class="text-[11px]" style="color: var(--text);">{block.label}</code>
                  {/if}
                  <span class="ml-auto text-[10px] font-mono-num" style="color: var(--muted);">
                    {block.role}
                  </span>
                </div>
                <pre
                  class="scroll-box p-2.5 font-mono-num whitespace-pre-wrap break-words"
                  style={block.redacted ? 'color: var(--muted); font-style: italic;' : ''}
                >{block.text}</pre>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div>
      <div class="flex items-center justify-between mb-1.5">
        <span class="font-medium" style="color: var(--muted);">
          Generated in Response ({delta.response_blocks.length})
        </span>
        {#if delta.has_response_reasoning}
          <span class="text-[11px] font-medium" style="color: var(--amber);">Includes reasoning</span>
        {/if}
      </div>

      {#if delta.response_blocks.length === 0}
        <div
          class="p-2.5 rounded border"
          style="background: var(--bg); border-color: var(--border); color: var(--muted);"
        >
          No structured response blocks extracted.
        </div>
      {:else}
        <div class="space-y-2">
          {#each delta.response_blocks as block, idx (`res-${idx}-${block.hash}`)}
            <div
              class="rounded border overflow-hidden"
              style="background: var(--bg); border-color: var(--border);"
            >
              <div
                class="flex items-center gap-2 px-2.5 py-1.5 border-b"
                style="border-color: var(--border);"
              >
                <span class="font-semibold uppercase text-[10px]" style="color: {badgeMeta(block.kind).color};">
                  {badgeMeta(block.kind).label}
                </span>
                {#if block.label}
                  <code class="text-[11px]" style="color: var(--text);">{block.label}</code>
                {/if}
                <span class="ml-auto text-[10px] font-mono-num" style="color: var(--muted);">
                  {block.role}
                </span>
              </div>
              <pre
                class="scroll-box p-2.5 font-mono-num whitespace-pre-wrap break-words"
                style={block.redacted ? 'color: var(--muted); font-style: italic;' : ''}
              >{block.text}</pre>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}
