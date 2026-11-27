import { defineConfig } from "vitest/config";
import { fileURLToPath } from "url";

// Plugin unit tests only; the sync server (server/) has its own package and test run.
export default defineConfig({
	resolve: {
		// the real "obsidian" package has no runtime; integration tests use a disk-backed fake
		alias: { obsidian: fileURLToPath(new URL("./tests/mocks/obsidian.ts", import.meta.url)) },
	},
	test: {
		include: ["tests/**/*.test.ts"],
		setupFiles: ["tests-e2e/setup.ts"],
	},
});
