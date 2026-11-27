import { defineConfig } from "vitest/config";

// Headless two-vault sync test against a real server process (build the server first).
export default defineConfig({
	test: {
		include: ["tests-e2e/**/*.test.ts"],
		setupFiles: ["tests-e2e/setup.ts"],
		testTimeout: 60000,
		hookTimeout: 60000,
		fileParallelism: false,
	},
});
