#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "pnpm not found. Install it from https://pnpm.io and run again." >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  pnpm install --frozen-lockfile
fi

if [ "$#" -eq 0 ]; then
  read -r -p "What should Beaver do? " goal
  if [ -z "$goal" ]; then
    echo "No goal provided." >&2
    exit 2
  fi
  set -- run "$goal"
fi

exec pnpm beaver "$@"
