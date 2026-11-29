#!/usr/bin/env bash
# Undo scripts/install-local.sh: restore community-plugins.json from its backup and remove the plugin folder.
#
#   scripts/uninstall-local.sh VAULT [HOST:VAULT]...
set -euo pipefail
cd "$(dirname "$0")/.."
id=$(node -p 'require("./manifest.json").id')
undo='
cfg="$1/.obsidian"; id="$2"
if [ -f "$cfg/community-plugins.json.inkback-bak" ]; then
	mv "$cfg/community-plugins.json.inkback-bak" "$cfg/community-plugins.json"
elif [ -f "$cfg/community-plugins.json" ]; then
	python3 -c "import json,sys;p=sys.argv[1];l=[x for x in json.load(open(p)) if x!=sys.argv[2]];open(p,\"w\").write(json.dumps(l,indent=2)+\"\\n\")" "$cfg/community-plugins.json" "$id"
fi
rm -rf "$cfg/plugins/$id"
echo "removed $id from $1"
'
[ $# -gt 0 ] || { echo "usage: $0 VAULT [HOST:VAULT]..." >&2; exit 2; }
for t in "$@"; do
	if [[ "$t" == *:* && ! -d "$t" ]]; then
		ssh "${t%%:*}" "bash -s -- \"${t#*:}\" \"$id\"" <<<"$undo"
	else
		bash -c "$undo" _ "$t" "$id"
	fi
done
