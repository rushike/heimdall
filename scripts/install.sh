#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

cd "$ROOT_DIR"
npm install
npm run build
node scripts/build-release.mjs --pack --skip-build

TARBALL="$(ls -t "$ROOT_DIR"/dist-release/heimdall-*.tgz | head -n 1)"
npm install -g "$TARBALL"

echo "Installed heimdall globally from $TARBALL"
echo "Run: heimdall start -d"
