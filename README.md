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

## New Machine Setup (Step-by-Step)

### Prerequisites
- **Node.js `>= 22.0.0`** (uses `better-sqlite3` `13.x`).
- **Optional (corporate proxy with Kerberos/Negotiate)**: active ticket via `kinit` plus an already-installed `kerberos` package, system `python3` (`gssapi`/`kerberos`), or a custom `upstreamProxy.tokenCommand` script.

### Step 1: Install Heimdall

Pick **one** method:

```bash
# Option A: Pre-built release branch (fast, no devDependencies)
npm install git+https://github.com/rushike/heimdall.git#release

# Option B: Release .tgz tarball
npm install https://<host>/heimdall-<version>.tgz

# Option C: Local source clone (prompts global/prefix/local, installs, then runs `heimdall init` automatically)
git clone https://github.com/rushike/heimdall.git
cd heimdall
./scripts/install.sh

# Non-interactive examples:
./scripts/install.sh --prefix ~/dev/heimdall -- --yes --upstream http://proxy.corp.local:8080 --auth negotiate
./scripts/install.sh --local --no-init   # build only, skip init
```

> **Tip for `npm exec`**: Always put `--` before Heimdall flags so `npm` doesn't consume them:
> `npm exec heimdall -- start -d --config ~/.heimdall/config.json`
> After a global install (`npm install -g ...`), omit `--` (`heimdall start -d --config ...`).

### Step 2: Initialize with `heimdall init` (Recommended)

Run the interactive setup wizard (shows current/default values — press Enter to keep them):

```bash
npm exec heimdall -- init
```

Or run it non-interactively in one command:

```bash
npm exec heimdall -- init --yes \
  --data-dir "/path/to/heimdall-data" \
  --upstream "http://proxy.corp.local:8080" \
  --auth negotiate \
  --bypass "127.0.0.1,localhost,.corp.local" \
  --extra-ca "/path/to/corp-ca.pem" \
  --use-system-ca \
  --start
```

What `heimdall init` handles for you:
- Writes `~/.heimdall/config.json` atomically (`dataDir`, `host`, `proxyPort`, `uiPort`, `captureBodies`, `verbose`, `upstreamProxy`, `llmHosts`, `rules`).
- Generates `<dataDir>/ca-cert.pem` and `<dataDir>/ca-bundle.pem` — and if you pass `--extra-ca <path>` (or enter a cert path during the prompt), merges your corporate CA directly into `ca-bundle.pem` and saves it to `upstreamProxy.caFile`.
- Keeps `--trust` (macOS login keychain) strictly opt-in; it isn't needed when clients use `NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE` / `ca-bundle.pem`.
- Runs quick self-checks for SQLite write access and (when `auth=negotiate`) Kerberos token generation (`--skip-checks` to skip).
- Optionally starts or restarts the daemon with `--use-system-ca` (when enabled on Node `>= 22.15` / `24+`).
- For Basic Auth, set `HEIMDALL_UPSTREAM_PASS` in your environment instead of storing a plaintext password in `config.json`.

#### Manual Alternative: Edit `~/.heimdall/config.json` with `config`

`postinstall` (and first run) creates `~/.heimdall/config.json` and keeps `~/.heimdall/config.default.json` synced as a reference — user edits are never overwritten.

```bash
# Inspect current config
npm exec heimdall -- config list

# Optional: change data directory (proxy.db, packs/, Root CA, PID, log)
npm exec heimdall -- config dataDir="/path/to/heimdall-data"

# Optional: set upstream corporate proxy with Kerberos/Negotiate auth and CA options
npm exec heimdall -- config upstreamProxy.url="http://proxy.corp.local:8080" upstreamProxy.auth=negotiate
npm exec heimdall -- config upstreamProxy.caFile="/path/to/corp-ca.pem" upstreamProxy.useSystemCa=true

# Optional: load LLM hosts or site restriction/mock rules from JSON files
npm exec heimdall -- config llmHosts="/path/llmhosts.json"
npm exec heimdall -- config rules="@/path/rules.json"
```

### Step 3: Start Heimdall (Foreground or Daemon)

```bash
# Start in the background (recommended for daily use)
npm exec heimdall -- start -d

# Check status and logs
npm exec heimdall -- status
npm exec heimdall -- logs -n 50

# Restart or stop
npm exec heimdall -- restart
npm exec heimdall -- stop
```

*(Run `npm exec heimdall -- start` without `-d` for foreground mode under `launchd`, `systemd`, or `Ctrl+C`.)*

### Step 4: Trust the Local Root CA (for HTTPS MITM)

Starting Heimdall once generates `ca-cert.pem` and `ca-bundle.pem` inside your `dataDir` (macOS default: `~/Library/Application Support/heimdall`).

- **macOS** (adds to login keychain, no `sudo`):
  ```bash
  npm exec heimdall -- trust --macos-keychain
  ```
- **Linux (Debian/Ubuntu)**:
  ```bash
  sudo cp "<dataDir>/ca-cert.pem" /usr/local/share/ca-certificates/heimdall.crt
  sudo update-ca-certificates
  ```
- **Windows (PowerShell as Admin)**:
  ```powershell
  certutil -addstore -f "Root" "<dataDir>\ca-cert.pem"
  ```
- **Or per-process (no OS trust change)**: export `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and `REQUESTS_CA_BUNDLE` (see Step 5).

### Step 5: Route an LLM Client Through Heimdall

```bash
# Option A: Wrap a single command automatically
npm exec heimdall -- run --config ~/.heimdall/config.json -- <your-command>

# Option B: Export proxy + CA env vars into your shell
npm exec heimdall -- env --config ~/.heimdall/config.json
```

*(Both `run` and `env` honor `--config <path>` and `config.json`'s `proxyPort` unless you override with `--port`. Zero-TLS alternative: point OpenAI/Anthropic/Gemini SDK base URLs to `http://127.0.0.1:8787/openai/v1`, `/anthropic`, or `/gemini`. Note that `run` and `env` automatically include `upstreamProxy.bypass` entries in `NO_PROXY`.)*

### Step 6: Verify Everything Works

1. Open the dashboard at **http://127.0.0.1:8788**.
2. Send a request from your client and confirm it appears under **Recent Requests**.
3. Check CLI health/stats:
   ```bash
   npm exec heimdall -- status
   npm exec heimdall -- stats --since 1h --by model
   ```
4. *(Optional)* Link conversations and compact storage periodically:
   ```bash
   npm exec heimdall -- link-convs
   npm exec heimdall -- pack
   ```

### Uninstall

Remove the daemon/service, `configDir`, `dataDir`, optional macOS keychain CA, and installed `heimdall` package:

```bash
# Interactive (prompts before deleting configDir, dataDir, keychain cert, and package)
heimdall uninstall
# Or from a source clone:
./scripts/uninstall.sh

# Preview what would be removed without deleting anything
heimdall uninstall --dry-run

# Non-interactive cleanup for a custom prefix install
./scripts/uninstall.sh --prefix ~/dev/heimdall -- --yes
```

---

## Install & CLI Reference

### Option 1: Install pre-built `release` branch (no `devDependencies`)

```bash
npm install git+https://github.com/rushike/heimdall.git#release
```

### Option 2: Install from a release `.tgz` tarball

```bash
npm install https://<host>/heimdall-<version>.tgz
```

### Option 3: Local source clone

```bash
git clone https://github.com/rushike/heimdall.git
cd heimdall
./scripts/install.sh
```

> **Note on `npm exec`**: Always pass `--` before Heimdall flags so `npm` forwards them to `heimdall` instead of consuming them:
>
> ```bash
> npm exec heimdall -- start -d --config ~/.heimdall/config.json
> npm exec heimdall -- status --config ~/.heimdall/config.json
> npm exec heimdall -- logs -n 50
> npm exec heimdall -- restart --config ~/.heimdall/config.json
> npm exec heimdall -- stop --config ~/.heimdall/config.json
> ```
>
> After a global install (`npm install -g ...`), you can omit `--` (`heimdall start -d --config ...`).

### Configuration (`~/.heimdall/config.json`)

On install (`postinstall`) and first run, Heimdall syncs `config.default.json` → `~/.heimdall/config.default.json` and creates `~/.heimdall/config.json` once (never overwriting user edits).

Precedence (highest → lowest): **CLI flags > `HEIMDALL_*` env vars > `~/.heimdall/config.json` > bundled `config.default.json`**.

Runtime data (`proxy.db`, `packs/`, Root CA, `heimdall.pid`, `heimdall.log`) lives in the OS default app-data dir (`~/Library/Application Support/heimdall` on macOS) unless overridden by `dataDir` / `HEIMDALL_DATA_DIR` / `--data-dir`.

#### Updating & Inspecting Config via CLI

Write directly to `~/.heimdall/config.json` (or `--config <path>`):

```bash
# Set scalars
npm exec heimdall -- config dataDir="/etc/heimdall"
npm exec heimdall -- config proxyPort=9090 verbose=true

# Set nested keys using dotted notation (key1.key2)
npm exec heimdall -- config upstreamProxy.auth=negotiate upstreamProxy.spn="HTTP@proxy.corp.local"

# Load JSON files for array/object keys (replaces the target key value)
npm exec heimdall -- config llmHosts="/path/llmhosts.json"
npm exec heimdall -- config rules="@/path/rules.json"
npm exec heimdall -- config upstreamProxy="/path/upstream.json"

# Clear nullable keys
npm exec heimdall -- config upstreamProxy=null
npm exec heimdall -- config dataDir=null

# List all effective config, or inspect a specific (nested) key
npm exec heimdall -- config list
npm exec heimdall -- config list upstreamProxy
npm exec heimdall -- config list upstreamProxy.auth
npm exec heimdall -- config list llmHosts
```

- Unknown keys and invalid value types fail fast without modifying `config.json`.
- For array/object keys (`llmHosts`, `rules`, `upstreamProxy`, `upstreamProxy.bypass`, `upstreamProxy.routes`), existing `.json` paths, `@/path/file.json`, and inline JSON are all accepted and **replace** the target key.
- Writes are atomic (temp file + rename) and preserve all other keys in `config.json`.

### Upstream Proxy (Kerberos / Negotiate), Per-Host/URL Routing & Site Restriction Rules

Configure in `~/.heimdall/config.json`:

```json
{
  "upstreamProxy": {
    "url": "http://proxy.corp.local:8080",
    "auth": "negotiate",
    "spn": "HTTP@proxy.corp.local",
    "tokenCommand": null,
    "bypass": ["127.0.0.1", "localhost", "*.internal"],
    "routes": [
      {
        "match": "https://internal.corp/ai/*",
        "proxy": "default"
      },
      {
        "match": "api.openai.com",
        "proxy": "http://llm-proxy.corp.local:8080"
      },
      {
        "match": "https://telemetry.example.com/events*",
        "method": "POST",
        "proxy": "direct"
      },
      {
        "match": "*.eu.example.com",
        "proxy": {
          "url": "http://eu-proxy.corp.local:8080",
          "auth": "basic",
          "username": "alice",
          "password": "secret"
        }
      }
    ]
  },
  "rules": [
    {
      "match": "telemetry.example.com",
      "status": 200,
      "body": { "ok": true }
    },
    {
      "match": "https://api.openai.com/v1/blocked*",
      "method": "POST",
      "status": 403,
      "body": { "error": "Blocked by Heimdall" }
    }
  ]
}
```

- **Upstream routing guarantee**: When `upstreamProxy.url` is set, **all** requests go through that proxy unless a `routes` rule specifies `"direct"` or a different proxy (or an explicit `upstreamProxy.bypass` entry matches).
- **Per-host / exact-URL routing (`upstreamProxy.routes`)**: Evaluated first-match-wins **before** `upstreamProxy.bypass` and the default `upstreamProxy.url`:
  - `proxy: "direct"` bypasses upstream proxies (including exact-URL bypasses).
  - `proxy: "default"` explicitly uses the top-level `upstreamProxy.url` (overrides `bypass` on both HTTP/MITM and non-MITM HTTPS tunnels).
  - `proxy: "http://host:port"` uses that proxy unauthenticated (`auth: "none"`).
  - `proxy: { url, auth, spn, tokenCommand, username, password, caFile }` uses an inline proxy config with its own auth/CA.
  - `upstreamProxy.url` is optional when `routes` is set — unmatched traffic defaults to `direct`.
  - For non-LLM HTTPS hosts, URL-path or `method` routes auto-enable TLS MITM (set `"mitm": false` to opt out). Host-only routes stay blind-tunneled.
  - Set via CLI: `npm exec heimdall -- config upstreamProxy.routes=@routes.json`.
- **Custom CA (`upstreamProxy.caFile`)**: In addition to being merged into `<dataDir>/ca-bundle.pem` for clients, `caFile` is merged with Node's root certificates (`tls.rootCertificates`) and applied to Heimdall's own outbound TLS connections (upstream proxy `CONNECT` tunnels, HTTPS upstream agents, and plain-HTTP-over-`https://`-proxy requests). Missing `caFile` paths fail explicitly.
- **Large plain-HTTP bodies via upstream proxy**: Outbound request bodies sent over plain HTTP through an upstream proxy are buffered in full (separately from the `50 MB` `maxInspectBytes` inspection cap) so bodies aren't truncated on the wire during `407` auth retries.

- **Kerberos without native `kerberos` addon**: `scripts/kerberos-token.mjs` tries any already-installed `kerberos` package or system `python3` (`gssapi` / `kerberos`), or you can point `upstreamProxy.tokenCommand` (or `HEIMDALL_UPSTREAM_TOKEN_CMD`) to a custom script accepting `[spn, challengeBase64]` and printing the base64 token to stdout. Commands with spaces/arguments are supported consistently in both `heimdall doctor` and runtime (via `/bin/sh -c` on POSIX / `shell: true` on Windows).
- **Malformed JSON warnings**: Invalid user `config.json` or `--rules-file` JSON logs a warning to `stderr` instead of silently dropping `upstreamProxy` or `rules`.
- **SQLite driver**: Uses `better-sqlite3` `13.x` directly (requires Node.js `>= 22.0.0`).
- **Publishing a release**: Run `node scripts/build-release.mjs --pack --stage-branch` to generate `dist-release/heimdall-<version>.tgz` and a clean `release-stage/` directory (only `dist/`, trimmed `package.json` without `devDependencies`/`prepare`, `config.default.json`, `scripts/`, `README.md`, `LICENSE`).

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
| `HEIMDALL_CONFIG_DIR` | `~/.heimdall` | Directory containing `config.json` and `config.default.json` |
| `HEIMDALL_CONFIG` | `~/.heimdall/config.json` | Explicit path to `config.json` |
| `HEIMDALL_PORT` | `8787` | Proxy listener port |
| `HEIMDALL_UI_PORT` | `8788` | Dashboard listener port |
| `HEIMDALL_HOST` | `127.0.0.1` | Bind host (`0.0.0.0` for LAN) |
| `HEIMDALL_DATA_DIR` | macOS `~/Library/Application Support/heimdall` | Directory for CA cert/key, CA bundle, `packs/`, `proxy.db`, `heimdall.pid`, and `heimdall.log` |
| `HEIMDALL_CAPTURE_BODIES` | `true` | Persist raw request/response bodies to `text_chunks`/`.pack` (`--no-capture-bodies` to disable) |
| `HEIMDALL_CDC_THRESHOLD_BYTES` | `16384` | FastCDC split threshold for request message elements (and non-JSON fallbacks) |
| `HEIMDALL_RESPONSE_CDC_THRESHOLD_BYTES` | `16384` | FastCDC split threshold for raw response bodies (`< threshold` stored as 1 compressed chunk) |
| `HEIMDALL_MAX_INSPECT_BYTES` | `52428800` | Per-body inspection cap (50 MB) |
| `HEIMDALL_VERBOSE` | `false` | Log tunnels, MITM handshakes, mocks/blocks, and tracked requests |
| `HEIMDALL_LLM_HOSTS` | *(bundled list)* | Comma-separated host patterns merged with `llmHosts` |
| `HEIMDALL_UPSTREAM_PROXY` | — | Upstream HTTP proxy URL |
| `HEIMDALL_UPSTREAM_AUTH` | `none` | Upstream auth mode: `none \| basic \| negotiate \| auto` |
| `HEIMDALL_UPSTREAM_SPN` | `HTTP@<proxyHost>` | Kerberos SPN override |
| `HEIMDALL_UPSTREAM_TOKEN_CMD` | — | Custom token wrapper command `[spn, challengeBase64]` |
| `HEIMDALL_NO_PROXY` | — | Comma-separated bypass patterns merged with `upstreamProxy.bypass` |
| `HEIMDALL_RULES_FILE` | — | Path to JSON file containing `MockRule[]` |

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

*(Frontend deps like Svelte 5, Tailwind v4, Vite, and Chart.js are `devDependencies` bundled into `dist/ui/public/`. Runtime uses `better-sqlite3` `13.x` and requires Node.js `>= 22.0.0`.)*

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
   ├── Keeps prompt_refs / first_prompt_refs / reasoning_summary_refs for quick snippet & summary access
   ├── Resolves conv_id in realtime (native header/body ID first, else trimmed request_refs prefix)
   └── Writes UUIDv7-keyed rows to SQLite (proxy.db) + framed packs/*.pack
   ▼
Dashboard Server (:8788)
   ├── Serves bundled Svelte 5 SPA from dist/ui/public/
   ├── /api/stats?sinceSec=          → KPI totals + group summaries
   ├── /api/timeseries?sinceSec=     → exact per-request token observations
   ├── /api/requests                 → metadata list (fast, no bodies)
   ├── /api/requests/:id             → reconstructed bodies & prompts
   ├── /api/requests/:id/context     → on-demand getEntireContext()
   ├── /api/requests/:id/delta       → structured turn delta & reasoning diff
   ├── /api/requests/:id/reasoning   → stored reasoning summary (TextStore refs)
   └── /api/stream (SSE)             → debounced live dashboard refresh
   ▼
Offline CLI Jobs (run manually or via cron)
   ├── link-convs  → retroactive link / --relink conv_id via trimmed request_refs prefix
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
- **Server static serving & security**: `dist/ui/public/` is served directly by Node with MIME mapping, path-traversal protection, and `immutable` caching on `/assets/*`. When bound to loopback (`127.0.0.1`, `localhost`, `::1`), non-loopback `Host` headers are rejected with `403 Forbidden` (DNS-rebinding protection), and malformed URLs or percent-encoding return `400 Bad Request`.
- **Turn Delta & Reasoning View (`src/parsers/turns.ts`, `TurnDeltaView.svelte`)**:
  - Agentic harnesses often send back-to-back stateless requests where `prompt_text` is identical. `GET /api/requests/:id/delta` computes the exact turn delta on demand from existing `request_refs` / `response_refs` (zero DB migration or extra storage).
  - Parses **Anthropic Messages** (`thinking`, `redacted_thinking`, `tool_use`, `tool_result`, non-stream & SSE), **OpenAI Chat Completions** (`reasoning_content`/`reasoning`, `tool_calls`, `role: "tool"`), **OpenAI Responses API** (`reasoning` summary / `encrypted_content`, `function_call`, `function_call_output`, SSE deltas), and **Gemini / Cloud Code** (`thought: true`, `thoughtSignature`, `functionCall`, `functionResponse`).
  - Matches the previous turn via `conv_id` (`id < current.id`), or falls back to scanning the last `20` rows with matching `(client_hint, provider)` within `2h` for the longest shared block prefix; if no prior turn matches, shows the tail after the last `user` message.
  - Gemini `thought: true` parts are now separated from `assistant_text` in `src/parsers/context.ts` and shown explicitly as **Thinking** blocks in the **Delta** tab.
- **Stored Reasoning Summaries (`reasoning_summary_refs`)**:
  - Heimdall stays strictly **passive** on the wire: it never injects parameters into outbound requests or strips/appends content on responses or next-turn inputs.
  - Readable (non-redacted) reasoning summaries emitted by the provider are extracted on ingest via `extractReasoningSummary()` and stored in `text_chunks` / `.pack` frames via `reasoning_summary_refs` (plus `reasoning_summary_chars INTEGER` on `requests`), participating in `search`, `pack`, and `gc`.
  - Summaries are captured even when `captureBodies: false`, and are readable via `GET /api/requests/:id/reasoning` and `GET /api/requests/:id` (`reasoning_summary`).
  - **How CLIs/clients can request readable reasoning summaries** (configure on the client side, not in Heimdall):
    - **OpenAI Responses API**: pass `"reasoning": { "summary": "auto" }` (or `"detailed"`) in the request body to receive readable `summary` items alongside `encrypted_content`.
    - **Gemini / Cloud Code**: pass `"generationConfig": { "thinkingConfig": { "includeThoughts": true } }` to receive readable `thought: true` parts alongside `thoughtSignature`.
    - **Anthropic Messages API**: enabled `"thinking": { "type": "enabled", "budget_tokens": ... }` returns plaintext `thinking` blocks by default (`redacted_thinking` only replaces safety-filtered blocks).
    - *Cost note*: You already pay for generated reasoning as output tokens whether summaries are displayed or hidden; however, avoid echoing readable summaries back into the next turn's message history if you don't want them counted as input tokens.
- **Request Detail Drawer UX (`RequestDrawer.svelte`)**:
  - Organized into **`Delta` | `Context` | `Raw`** tabs (`Delta` opens by default when new request blocks or response blocks exist, with an amber dot indicator when reasoning is present).
  - Uses a **single outer scroll** (`overscroll-contain` on the drawer `<aside>`, `672px` max width — `+5%` over `640px`) with a `sticky top-0` header so scrolling never gets trapped inside individual `<pre>` blocks or bleeds to the dashboard behind it.
  - Large `tool_result` blocks (`> 500` chars) and `Entire Context` / `Raw Request Body` / `Raw Response Body` sections (`> 2,000` chars) render collapsed inside `<details>` with char-count summaries.

### Caveats & Known Limitations

- **Turn Delta matching & performance**:
  - Heimdall resolves `conv_id` in realtime on ingest (native ID first, then chunk-ID prefix fallback). When `conv_id` is still `NULL` (e.g., single-chunk requests, OpenAI Responses `"input"` arrays, or older unlinked rows), the Delta view falls back to `(prefix match)` against the last `20` rows within `2 hours` for the same `(client_hint, provider)` requiring at least `min(2, prevBlocks.length)` matching leading blocks. Run `link-convs` to retroactively link older rows.
  - Unlinked fallback may decompress up to 20 candidate request bodies on demand, which can add latency for very large payloads.
  - Prefix diffing is strict: if a harness edits, trims, or reorders an earlier message (or compacts context), the diff stops at the first mismatch and marks all following blocks as new.
  - Truncated bodies (`request_truncated` / `response_truncated` at the `50 MB` cap) may fail JSON parsing and produce empty delta blocks.
  - Encrypted/opaque reasoning fields (`redacted_thinking`, `encrypted_content`, `thoughtSignature`) are rendered as size placeholders rather than plaintext.
- **Gemini `assistant_text` change**: `GET /api/requests/:id/context` now omits `thought: true` parts from `assistant_text`; inspect them under **Delta → Generated in Response** instead.
- **Drawer scrolling with huge payloads**: Removing inner `max-height` scrollboxes eliminates scroll traps, but expanding multi-MB raw JSON or context blocks renders the full text inline and produces a very tall scrollbar.
- **Storage & capture**: `GET /api/requests/:id`, `/context`, `/delta`, and `/reasoning` decompress stored chunks on demand. Set `captureBodies: false` (or `--no-capture-bodies`) if you only want token/latency metadata (readable `reasoning_summary_refs` are still captured when present in the provider response).
- **Conversation linking (`link-convs`)**: Rows with all-null token usage or single-chunk `request_refs` are skipped; `chunkJsonArrayLossless()` currently splits top-level `"messages"` / `"contents"` arrays (not OpenAI Responses API `"input"` arrays).
- **Upstream routing MITM**: URL-path and `method` rules in `upstreamProxy.routes` auto-enable TLS MITM for non-LLM HTTPS hosts (set `"mitm": false` to opt out).
- **No automatic log rotation or scheduled compaction**: `heimdall.log` does not auto-rotate, and `heimdall pack` / `heimdall gc --prune-older-than` are not scheduled automatically — run them manually or via cron if needed.
- **Runtime & legacy schema**: Requires Node.js `>= 22.0.0` (`better-sqlite3` `13.x`). Decommissioned legacy columns (`payloads`, inline `*_text`, `context_refs`) remain unused in SQLite DDL until a v1 schema recreation.

## Enriching `conv_id` and `conv_tag` (Background CLI Tasks)

### 1. Link Conversations (`conv_id`)

The proxy generates time-ordered **UUIDv7** `requests.id` values (so ordering only needs `ORDER BY id ASC`) and resolves `conv_id` **in realtime on ingest**:

1. **Native ID first**: If the client sends a conversation/session header or JSON field (`x-proxy-conversation-id`, `x-conversation-id`, `x-cascade-id`, `x-session-id`, `conversation_id`, `cascade_id`, `session_id`, etc.), Heimdall stores it directly as `conv_id`. Native IDs survive context compaction (`<CONTEXT_SUMMARY>`) automatically with zero heuristics.
2. **Realtime chunk-ID prefix fallback**: When no native ID is present, Heimdall runs `resolveRealtimeConvId()` against active `conv_id` heads (`24h` window) using trimmed `request_refs` chunk IDs (zero decompression). Rows with all-null token usage or single-chunk `request_refs` stay `conv_id = NULL`.
   - *Compaction caveat without a native ID*: Compaction replaces the leading history prefix, so chunk-ID prefix matching starts a new `conv_id` unless the client sends a native conversation/session ID.

Run the deterministic prefix-based linker from `$APP_DIR` to retroactively link or rebuild `conv_id` values:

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
6. No matching head (including `/compact` when no native `conv_id` is sent, since compaction replaces history) starts a new UUIDv7 `conv_id`. Subsequent post-compaction turns stay linked to that new `conv_id`. *(If the client sends a native conversation/session ID, it is kept across `/compact` automatically.)*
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

Raw HTTP request and response bodies (up to **50 MB** per body) are stored by default in the SHA-256 deduplicated, compressed `text_chunks` store (alongside `prompt_refs`, `first_prompt_refs`, and `reasoning_summary_refs`). Separate `context_text`/`context_refs` and uncompressed `payloads` writes are decommissioned; full structured context is extracted on demand via `getEntireContext()`:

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
