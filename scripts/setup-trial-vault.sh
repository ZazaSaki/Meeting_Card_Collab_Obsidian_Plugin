#!/usr/bin/env bash
# (Re)creates the throw-away trial vault from tests/fixtures/vault and links the built plugin into it.
# Usage: scripts/setup-trial-vault.sh [--reset]   (--reset wipes the vault's notes first)
# Only ever touches ~/Projects/MeetingComposer-TestVault (or $MC_TRIAL_VAULT).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
VAULT="${MC_TRIAL_VAULT:-$HOME/Projects/MeetingComposer-TestVault}"
case "$VAULT" in
	*MeetingComposer-TestVault*) ;;
	*) echo "Refusing to write to $VAULT: not a trial vault" >&2; exit 1 ;;
esac
if [[ "${1:-}" == "--reset" ]]; then
	rm -rf "$VAULT/Atas" "$VAULT/Boards" "$VAULT/.obsidian/plugins/meeting-composer"
fi
PLUGIN="$VAULT/.obsidian/plugins/meeting-composer"
mkdir -p "$VAULT" "$PLUGIN"
cp -rn "$REPO/tests/fixtures/vault/Atas" "$REPO/tests/fixtures/vault/Boards" "$VAULT/"
for f in main.js manifest.json styles.css; do ln -sfn "$REPO/$f" "$PLUGIN/$f"; done
[[ -f "$PLUGIN/data.json" ]] || cp "$REPO/tests/fixtures/vault/plugin-data.json" "$PLUGIN/data.json"
[[ -f "$VAULT/.obsidian/community-plugins.json" ]] || echo '["meeting-composer"]' > "$VAULT/.obsidian/community-plugins.json"
echo "Trial vault ready: $VAULT"
