import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The obsidian package ships types only; store tests run against a small stand-in.
export default defineConfig({
	test: { include: ["tests/**/*.test.ts"] },
	resolve: { alias: { obsidian: fileURLToPath(new URL("./tests/obsidian-stub.ts", import.meta.url)) } },
});
