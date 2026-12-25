#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_PREFIX="${PREFIX:-}"
FORWARD_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      INSTALL_PREFIX="${2:-}"
      if [[ -z "$INSTALL_PREFIX" ]]; then
        echo "Error: --prefix requires a directory path" >&2
        exit 1
      fi
      FORWARD_ARGS+=("--prefix" "$INSTALL_PREFIX")
      shift 2
      ;;
    --prefix=*)
      INSTALL_PREFIX="${1#--prefix=}"
      FORWARD_ARGS+=("--prefix" "$INSTALL_PREFIX")
      shift
      ;;
    --)
      shift
      FORWARD_ARGS+=("$@")
      break
      ;;
    *)
      FORWARD_ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ -n "$INSTALL_PREFIX" && -x "$INSTALL_PREFIX/bin/heimdall" ]]; then
  exec "$INSTALL_PREFIX/bin/heimdall" uninstall "${FORWARD_ARGS[@]}"
elif command -v heimdall >/dev/null 2>&1; then
  exec heimdall uninstall "${FORWARD_ARGS[@]}"
elif [[ -f "$ROOT_DIR/dist/cli.js" ]]; then
  exec node "$ROOT_DIR/dist/cli.js" uninstall "${FORWARD_ARGS[@]}"
else
  echo "Error: Could not find installed heimdall binary or $ROOT_DIR/dist/cli.js" >&2
  exit 1
fi
