#!/usr/bin/env bash
# Copy the built plugin into one or more vaults and turn it on.
#
#   scripts/install-local.sh [--disable ID]... VAULT [HOST:VAULT]...
#
# VAULT is a local vault folder; HOST:VAULT is a vault on another machine, reached with ssh.
# --disable ID turns another plugin off in the same vault (one that draws on the same notes).
# The vault's community-plugins.json is backed up first, so scripts/uninstall-local.sh can put it back.
# A running Obsidian picks the change up after a reload ("Reload app without saving").
set -euo pipefail
cd "$(dirname "$0")/.."

disable=()
targets=()
while [ $# -gt 0 ]; do
	case "$1" in
		--disable) disable+=("$2"); shift 2 ;;
		-h|--help) sed -n '2,10p' "$0"; exit 0 ;;
		*) targets+=("$1"); shift ;;
	esac
done
[ ${#targets[@]} -gt 0 ] || { echo "usage: $0 [--disable ID]... VAULT [HOST:VAULT]..." >&2; exit 2; }
for f in main.js manifest.json styles.css; do [ -f "$f" ] || { echo "missing $f: run npm run build" >&2; exit 1; }; done

id=$(node -p 'require("./manifest.json").id')
dis_json=$(printf '%s\n' "${disable[@]:-}" | node -e 'const l=require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean);process.stdout.write(JSON.stringify(l))')

# Runs on the target machine: back up the list once, add the plugin, drop the disabled ones.
enable_py='
import json, os, sys, shutil
cfg, pid, dis = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
path = os.path.join(cfg, "community-plugins.json")
lst = json.load(open(path)) if os.path.exists(path) else []
bak = path + ".inkback-bak"
if os.path.exists(path) and not os.path.exists(bak):
    shutil.copy2(path, bak)
lst = [p for p in lst if p not in dis]
if pid not in lst:
    lst.append(pid)
open(path, "w").write(json.dumps(lst, indent=2) + "\n")
print(path, "->", ", ".join(lst))
'

for t in "${targets[@]}"; do
	if [[ "$t" == *:* && ! -d "$t" ]]; then
		host=${t%%:*}; vault=${t#*:}
		ssh "$host" "mkdir -p \"$vault/.obsidian/plugins/$id\""
		scp -q main.js manifest.json styles.css "$host:$vault/.obsidian/plugins/$id/"
		ssh "$host" "python3 -c '$enable_py' \"$vault/.obsidian\" \"$id\" '$dis_json'"
	else
		mkdir -p "$t/.obsidian/plugins/$id"
		cp main.js manifest.json styles.css "$t/.obsidian/plugins/$id/"
		python3 -c "$enable_py" "$t/.obsidian" "$id" "$dis_json"
	fi
	echo "installed $id $(node -p 'require("./manifest.json").version') in $t"
done
