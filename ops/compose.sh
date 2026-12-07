#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
# Manual and browser upgrades both build the candidate release with this wrapper.
if [[ ${1:-} == build ]]; then ./ops/install-codex-apparmor.sh; fi
if [[ -f .install-mode && "$(cat .install-mode)" == --local ]]; then exec docker compose -f compose.yaml -f compose.local.yaml "$@"; else exec docker compose "$@"; fi
