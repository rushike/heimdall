<div align="center">
  <img src="assets/heimdall-logo.svg" alt="Heimdall Logo" width="128" height="128" />
  <h1>Heimdall</h1>
  <p><em>The all-seeing watchman at the bridge — observing every LLM request, token, and prompt crossing the wire.</em></p>
</div>

<p align="center">
  Universal, fail-open HTTP/MITM telemetry proxy and SQLite dashboard for tracking LLM token usage, cache hits, latency/TTFT, and prompt metadata across providers (OpenAI, Anthropic, Gemini).
</p>

## How It Looks

### Dashboard Overview
KPI cards, dual-axis token timeline (Input / Cache Read vs Output / Reasoning), and breakdowns by model, client, tag, and conversation:

![Heimdall Dashboard Overview](assets/dashboard-overview.png)

### Recent Requests
Live filterable request log showing client, provider, model, mode, status, token counts, context messages, TTFT, and latency:

![Heimdall Recent Requests](assets/recent-requests.png)

## Build & Test

Run standalone from the repository root (builds both backend `tsc` and the Svelte 5 + Tailwind v4 + tree-shaken Chart.js dashboard via Vite into `dist/ui/public/`):

```bash
pnpm install
pnpm build
pnpm test
```

*(If used inside a pnpm monorepo workspace, you can also run `pnpm --filter heimdall build` and `pnpm --filter heimdall test`.)*

For live frontend HMR during UI development (proxies `/api` to `http://127.0.0.1:8788`):

```bash
pnpm dev:ui
```

## Starting the Server

### Local (macOS / Linux)

```bash
APP_DIR="heimdall" # can be placed anywhere
cd "$APP_DIR"
node dist/cli.js start --port 8787 --ui-port 8788
```

Restart the local macOS `launchd` service (if configured):

```bash
launchctl kickstart -k "gui/$(id -u)/<your-launchd-label>"
```

Optional environment variables:

| Env Var | Default | Purpose |
| :--- | :--- | :--- |
| `HEIMDALL_HOST` | `127.0.0.1` | Proxy bind host (`0.0.0.0` for LAN) |
| `HEIMDALL_UI_HOST` | `127.0.0.1` | Dashboard bind host (`0.0.0.0` for LAN) |
| `HEIMDALL_DATA_DIR` | macOS `~/Library/Application Support/heimdall` | Directory for CA cert/key, CA bundle, `packs/`, and `proxy.db` |
| `CAPTURE_BODIES` | `true` | Persist raw request/response bodies to `text_chunks`/`.pack` (`--no-capture-bodies` to disable) |
| `CDC_THRESHOLD_BYTES` | `16384` | FastCDC split threshold for request message elements (and non-JSON fallbacks) |
| `RESPONSE_CDC_THRESHOLD_BYTES` | `16384` | FastCDC split threshold for raw response bodies (`< threshold` stored as 1 compressed chunk) |

First-time Root CA trust on macOS:

```bash
node dist/cli.js trust --macos-keychain
```

Print proxy env exports for a client shell:

```bash
node dist/cli.js env --port 8787
```

### Remote Linux / Raspberry Pi (`heimdall.service`)

```bash
APP_DIR="heimdall"           # can be placed anywhere on the host
DATA_DIR="data/heimdall"     # adjust to your preferred data directory
REMOTE="<user>@<host>"
```

- App dir: `$APP_DIR` (can be placed anywhere)
- Data dir: `$DATA_DIR`
- Proxy: `http://<host>:8787`
- Dashboard: `http://<host>:8788`

Manage the service:

```bash
sudo systemctl status heimdall.service
sudo systemctl restart heimdall.service
journalctl -u heimdall.service -f
```

Redeploy after building:

```bash
pnpm build && \
rsync -avz --delete dist/ "$REMOTE:$APP_DIR/dist/" && \
rsync -avz package.json "$REMOTE:$APP_DIR/package.json" && \
ssh "$REMOTE" 'sudo systemctl restart heimdall.service'
```

*(Frontend deps like Svelte 5, Tailwind v4, Vite, and Chart.js are `devDependencies` bundled into `dist/ui/public/` — only `better-sqlite3`, `commander`, and `node-forge` are needed at runtime on the Pi.)*

## Architecture & Dashboard UI Decisions

### High-Level Architecture

```text
LLM Client (Antigravity / IDE / CLI)
   │  HTTP/HTTPS (MITM or direct)
   ▼
heimdall proxy (:8787)
   ├── Parses usage metadata (tokens, model, client, latency, TTFT)
   ├── Stores raw request/response (up to 50 MB) as deduped compressed chunks
   │     ├── request_refs:  lossless JSON message-array split + 16 KB FastCDC
   │     └── response_refs: 16 KB FastCDC (single chunk when < 16 KB)
   ├── Keeps prompt_refs / first_prompt_refs for quick snippet access
   └── Writes UUIDv7-keyed rows to SQLite (proxy.db) + framed packs/*.pack
   ▼
Dashboard Server (:8788)
   ├── Serves bundled Svelte 5 SPA from dist/ui/public/
   ├── /api/stats?sinceSec=          → KPI totals + group summaries
   ├── /api/timeseries?sinceSec=     → exact per-request token observations
   ├── /api/requests                 → metadata list (fast, no bodies)
   ├── /api/requests/:id             → reconstructed bodies & prompts
   ├── /api/requests/:id/context     → on-demand getEntireContext()
   └── /api/events (SSE)             → debounced live dashboard refresh
   ▼
Offline CLI Jobs (run manually or via cron)
   ├── link-convs  → deterministic UUIDv7 conv_id via trimmed request_refs prefix
   ├── pack        → compact loose chunks into solid-compressed .pack files
   ├── search      → scan unique compressed chunks
   └── gc          → prune orphaned / expired chunks (keeps token stats)
```

*Pure v0 simplicity: legacy uncompressed `payloads` / inline `*_text` / `context_refs` writes are decommissioned (DDL columns remain temporarily until a v1 schema recreation).*

### Dashboard UI Decisions (`src/ui/web/`)

- **Stack & bundling**: Built with **Svelte 5 + Vite 6 + Tailwind v4 + tree-shaken Chart.js 4**. Only the Chart.js controllers/scales/plugins actually used are registered (`LineController`, `BarController`, `Tooltip`, `Filler`), and `chart.js` is split into its own cacheable chunk (`~61 kB` gzip). All frontend libraries live in `devDependencies`, keeping runtime deployments lean on the Raspberry Pi.
- **Themes (`Light` / `Dark` / `Terminal`)**: Driven purely by CSS custom properties (`data-theme` on `<html>`, persisted in `localStorage` with a pre-paint inline script to avoid FOUT). Chart.js reads those CSS variables directly via `readThemeChartColors()` so switching themes updates the graph instantly with no duplicate color tables or re-fetches.
- **Single top time filter**: Presets (`5m`, `15m`, `1h`, `6h`, `24h`, `7d`, `All`) plus a custom duration input (`30s`, `5m`, `1h30m`, `2d`, `1w`, or bare seconds) convert to seconds (`sinceSec`) and filter individual timeline observations.
- **Exact request timeline**: Each request is plotted at its original timestamp with its reported token counts; there is no bucketing, averaging, or synthetic zero points. The linear time axis preserves gaps between requests, and straight lines connect observations.
- **Dual Y-axis with standardized color families** (`Timeline` mode):
  - **Left axis (`y`) — Prompt tokens (`Input`, `Cache Read`)**: solid lines, cool family (Blue/Cyan in Light & Dark; Green/Cyan in Terminal).
  - **Right axis (`yRight`) — Generated tokens (`Output`, `Reasoning`)**: dashed lines (`[5, 3]`), warm family (Amber/Rose in Light & Dark; Yellow/Pink in Terminal).
  - Either axis auto-hides when both of its series are toggled off. Toggle states persist in `localStorage`.
- **Views & drill-down**: Switch between `Timeline` (4-line dual-axis), `By Model` (stacked bar), and `By Client` (stacked bar). Clicking any bar or summary table row drills into a filtered `Timeline`.
- **Server static serving**: `dist/ui/public/` is served directly by Node with MIME mapping, path-traversal protection, and `immutable` caching on `/assets/*`.

## Enriching `conv_id` and `conv_tag` (Background CLI Tasks)

### 1. Link Conversations (`conv_id`)

The proxy generates time-ordered **UUIDv7** `requests.id` values (so ordering only needs `ORDER BY id ASC`), leaves `conv_id` as `NULL` on ingest, and stores ordered integer chunk IDs in `request_refs` using byte-level lossless JSON message-array splitting.

Run the deterministic prefix-based linker from `$APP_DIR` to assign UUIDv7 `conv_id` values:

```bash
# Preview without modifying SQLite
node dist/cli.js link-convs --relink --dry-run

# Link unprocessed rows (WHERE conv_id IS NULL)
node dist/cli.js link-convs

# Wipe all conv_id values and re-run from scratch
node dist/cli.js link-convs --relink

# Customize max conversation matching window (default: 24h)
node dist/cli.js link-convs --window-hours 12
```

On a remote host, run over SSH with your data dir:

```bash
ssh "$REMOTE" "HEIMDALL_DATA_DIR=$DATA_DIR node $APP_DIR/dist/cli.js link-convs --relink"
```

How linking works:
1. Scans requests in chronological order (`ORDER BY id ASC` via UUIDv7) and tracks the latest active head for each `conv_id`.
2. Trims the trailing closing chunk from each row's `request_refs` (`slice(0, -1)`) so changing tail fields (`]}` / `generationConfig` / `max_tokens`) never break prefix matching.
3. Matches any active head within `(client_hint, provider, windowMs)` where `head.refs` is an **exact prefix** of `row.refs` (handles arbitrarily many interleaved rows from other chats/harnesses, and ignores `model` so mid-chat model switches stay linked).
4. When trimmed `refs` are identical length (e.g. tool-call turns adding no text blocks), requires non-decreasing `context_messages_count` and blocks `is_compacted` transitions from `0 → 1`.
5. Tie-breaks deterministically by: longest matching prefix → non-decreasing message count → non-decreasing `input_tokens` → latest timestamp → largest `id`.
6. No matching head (including `/compact`, which replaces history) starts a new UUIDv7 `conv_id`. Subsequent post-compaction turns stay linked to that new `conv_id`.
7. Rows with all-null token usage (`input_tokens`, `output_tokens`, `cache_read_tokens`) or missing/single-chunk `request_refs` are skipped (`conv_id` left `NULL`).

#### Run `link-convs` on a schedule (cron)

```bash
crontab -e
```

Add (runs every 5 minutes; replace `$APP_DIR` and `$DATA_DIR` with absolute paths):

```cron
*/5 * * * * HEIMDALL_DATA_DIR=$DATA_DIR /usr/local/bin/node $APP_DIR/dist/cli.js link-convs >> $DATA_DIR/link-convs.log 2>&1
```

### 2. Enrich Human-Readable Labels (`conv_tag`)

Manual `[conv:<label>]` prompt parsing has been removed, while the `requests.conv_tag` column and dashboard **By Tag** view remain intact for a future background summarizer ETL (e.g. grouping by `conv_id`, sending the first 1–3 `prompt_text` values to a small local model, and writing a short slug back to `requests.conv_tag`).

## Checking Stats

```bash
HEIMDALL_DATA_DIR="$DATA_DIR" \
  node "$APP_DIR/dist/cli.js" stats --since 24h --by conv

# Other groupings: model | client | provider | tag | conv
HEIMDALL_DATA_DIR="$DATA_DIR" \
  node "$APP_DIR/dist/cli.js" stats --since 7d --by tag
```

## Compressed Raw Storage (Lossless JSON Msg-Split + FastCDC + `.pack`)

Raw HTTP request and response bodies (up to **50 MB** per body) are stored by default in the SHA-256 deduplicated, compressed `text_chunks` store (alongside `prompt_refs` and `first_prompt_refs`). Separate `context_text`/`context_refs` and uncompressed `payloads` writes are decommissioned; full structured context is extracted on demand via `getEntireContext()`:

- **Raw requests (`request_refs`)**: Byte-level lossless split on top-level `"contents"` / `"messages"` array elements; individual elements `>= 16 KB` are further split with **LBFS-style FastCDC** (`min 4 KB`, `avg 16 KB`, `max 32 KB`). Non-JSON payloads fall back to FastCDC.
- **Raw responses (`response_refs`)**: Stored as a single compressed deduplicated chunk when `< 16 KB`, or split with **FastCDC** when `>= 16 KB`.
- **Truncation flags**: `request_truncated` / `response_truncated` mark bodies that hit the `50 MB` inspection cap.
- **On-demand extraction**: `GET /api/requests/:id/context` (and `node dist/cli.js context <requestId>`) parses `request_refs` + `response_refs` into `context_text`, `prompt_text`, `first_prompt_text`, `message_blocks`, and `assistant_text`.
- **Background `.pack` compaction**: `pack` compacts loose SQLite chunks into framed, solid-compressed `<dataDir>/packs/*.pack` files (`zstd` on Node `>= 22.15`, auto-fallback to `deflate`).
- **Fast dashboard API**: `GET /api/requests` returns metadata only; `GET /api/requests/:id` reconstructs raw bodies and prompts transparently.

```bash
# Inspect storage usage and compression ratio
node dist/cli.js storage-stats

# Extract structured context & assistant response on demand for a request
node dist/cli.js context <request-id>
node dist/cli.js context <request-id> --json

# Compact loose chunks into framed .pack files (use --min-age-hours 0 to pack everything now)
node dist/cli.js pack --min-age-hours 0

# Search across unique compressed chunks (request, response, prompt, first_prompt)
node dist/cli.js search "fastcdc" --limit 20

# Remove orphaned loose chunks (optionally prune refs older than N days while keeping token stats)
node dist/cli.js gc --dry-run
node dist/cli.js gc --prune-older-than 30
```
