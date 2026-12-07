#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
security=$(docker info --format '{{range .SecurityOptions}}{{println .}}{{end}}')
grep -Fxq 'name=apparmor' <<< "$security" || exit 0

name=ai-workspace-codex-v1
source_file=ops/apparmor/$name
destination=/etc/apparmor.d/$name
if [[ $EUID != 0 ]]; then
  cmp -s "$source_file" "$destination" && exit 0
  echo "Run sudo ./ops/install-codex-apparmor.sh on the Docker host, then retry." >&2
  exit 1
fi
command -v apparmor_parser >/dev/null || { echo 'Install the apparmor package on the Docker host.' >&2; exit 1; }
# Load successfully before persisting the policy for the next boot.
apparmor_parser -r -T "$source_file"
temporary=$(mktemp "/etc/apparmor.d/.$name.XXXXXXXX")
trap 'rm -f "$temporary"' EXIT
install -m 0644 "$source_file" "$temporary"
mv -f "$temporary" "$destination"
