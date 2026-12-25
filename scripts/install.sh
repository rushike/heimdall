#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_MODE=""
INSTALL_PREFIX="${PREFIX:-}"
RUN_INIT=1
INIT_ARGS=()

if [[ -n "$INSTALL_PREFIX" ]]; then
  INSTALL_MODE="prefix"
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --global|-g)
      INSTALL_MODE="global"
      shift
      ;;
    --local)
      INSTALL_MODE="local"
      shift
      ;;
    --prefix)
      INSTALL_PREFIX="${2:-}"
      if [[ -z "$INSTALL_PREFIX" ]]; then
        echo "Error: --prefix requires a directory path" >&2
        exit 1
      fi
      INSTALL_MODE="prefix"
      shift 2
      ;;
    --prefix=*)
      INSTALL_PREFIX="${1#--prefix=}"
      INSTALL_MODE="prefix"
      shift
      ;;
    --no-init)
      RUN_INIT=0
      shift
      ;;
    --)
      shift
      INIT_ARGS+=("$@")
      break
      ;;
    *)
      INIT_ARGS+=("$1")
      shift
      ;;
  esac
done

# Prompt for install target when not specified and running interactively
if [[ -z "$INSTALL_MODE" ]]; then
  if [[ -t 0 && -t 1 ]]; then
    echo "Where should Heimdall be installed?"
    echo "  1) global  (npm install -g) [default]"
    echo "  2) prefix  (custom directory, no root needed)"
    echo "  3) local   (run from this repo's dist/cli.js)"
    read -r -p "Choose [1/2/3]: " CHOICE
    case "${CHOICE:-1}" in
      1|global)
        INSTALL_MODE="global"
        ;;
      2|prefix)
        INSTALL_MODE="prefix"
        read -r -p "Install prefix directory: " INSTALL_PREFIX
        if [[ -z "$INSTALL_PREFIX" ]]; then
          echo "Error: prefix directory cannot be empty" >&2
          exit 1
        fi
        ;;
      3|local)
        INSTALL_MODE="local"
        ;;
      *)
        echo "Invalid choice: $CHOICE" >&2
        exit 1
        ;;
    esac
  else
    INSTALL_MODE="global"
  fi
fi

cd "$ROOT_DIR"
npm install
npm run build

HEIMDALL_BIN=""
if [[ "$INSTALL_MODE" == "local" ]]; then
  HEIMDALL_BIN="node $ROOT_DIR/dist/cli.js"
  echo "Built Heimdall locally at $ROOT_DIR/dist/cli.js"
else
  node scripts/build-release.mjs --pack --skip-build
  TARBALL="$(ls -t "$ROOT_DIR"/dist-release/heimdall-*.tgz | head -n 1)"

  if [[ "$INSTALL_MODE" == "prefix" ]]; then
    mkdir -p "$INSTALL_PREFIX"
    npm install -g --prefix "$INSTALL_PREFIX" "$TARBALL"
    HEIMDALL_BIN="$INSTALL_PREFIX/bin/heimdall"
    echo "Installed heimdall to $INSTALL_PREFIX from $TARBALL"
    echo "Add to PATH: export PATH=\"$INSTALL_PREFIX/bin:\$PATH\""
  else
    npm install -g "$TARBALL"
    HEIMDALL_BIN="heimdall"
    echo "Installed heimdall globally from $TARBALL"
  fi
fi

if [[ "$RUN_INIT" -eq 0 ]]; then
  echo "Skipping init (--no-init). Run later: $HEIMDALL_BIN init"
  exit 0
fi

echo ""
if [[ "$INSTALL_MODE" == "local" ]]; then
  exec node "$ROOT_DIR/dist/cli.js" init "${INIT_ARGS[@]}"
else
  exec "$HEIMDALL_BIN" init "${INIT_ARGS[@]}"
fi
