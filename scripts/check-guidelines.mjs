// Checks the Obsidian community plugin rules that eslint does not cover. Exit 1 on any failure.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const fails = [];
const check = (ok, msg) => {
	if (!ok) fails.push(msg);
};
const read = (p) => readFileSync(p, "utf8");

const m = JSON.parse(read("manifest.json"));
const pkg = JSON.parse(read("package.json"));
const versions = JSON.parse(read("versions.json"));
for (const k of ["id", "name", "version", "minAppVersion", "description", "author", "isDesktopOnly"]) check(k in m, `manifest.json: missing ${k}`);
check(/^[a-z0-9-]+$/.test(m.id) && !m.id.includes("obsidian"), "manifest id: lowercase, no 'obsidian'");
check(!/obsidian/i.test(m.name) && !/plugin/i.test(m.name), "manifest name: no 'Obsidian' or 'Plugin'");
check(m.description.endsWith(".") && m.description.length <= 250, "manifest description: ends with a period, at most 250 chars");
check(!/^this plugin/i.test(m.description) && !/obsidian/i.test(m.description), "manifest description: no 'This plugin', no 'Obsidian'");
check(/^\d+\.\d+\.\d+$/.test(m.version), "manifest version: x.y.z with no 'v'");
check(m.version === pkg.version, "manifest and package.json versions differ");
check(versions[m.version] === m.minAppVersion, "versions.json: no entry for this version with its minAppVersion");
check(m.isDesktopOnly === false, "isDesktopOnly must be false: the plugin is for tablets");
check(existsSync("LICENSE") && /MIT License/.test(read("LICENSE")), "LICENSE: MIT text missing");

const src = readdirSync("src").filter((f) => f.endsWith(".ts")).map((f) => [f, read(join("src", f))]);
for (const [f, t] of src) {
	check(!/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\(/.test(t), `${f}: HTML string written to the DOM`);
	check(!/from\s+["'](node:)?(fs|path|child_process|os|crypto)["']/.test(t), `${f}: Node module import breaks mobile`);
	check(!/console\.log\(/.test(t), `${f}: console.log left in`);
	check(!/hotkeys\s*:/.test(t), `${f}: default hotkey set on a command`);
	check(!/name:\s*["'][^"']*\b[Ii]nkback\b/.test(t), `${f}: command or setting name repeats the plugin name`);
	check(!/\bvault\.adapter\b/.test(t), `${f}: use the Vault API, not the adapter`);
	check(!/workspace\.activeLeaf\b/.test(t), `${f}: workspace.activeLeaf is deprecated`);
}
const css = read("styles.css");
check(!/backdrop-filter/.test(css), "styles.css: backdrop-filter ghosts on transparent macOS windows");
check(!/!important/.test(css), "styles.css: !important");
if (existsSync("main.js")) {
	const js = read("main.js");
	check(!/require\(["'](fs|path|child_process)["']\)/.test(js), "main.js: Node module required in the bundle");
}

if (fails.length) {
	for (const f of fails) console.error(`FAIL ${f}`);
	process.exit(1);
}
console.log(`guidelines: ${src.length} source files, manifest ${m.id} ${m.version}, all checks pass`);
