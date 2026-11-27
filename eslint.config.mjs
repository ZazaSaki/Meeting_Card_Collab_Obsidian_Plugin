// Lint with the official Obsidian rules (eslint-plugin-obsidianmd), the same rule set the community
// plugin review uses. Run from the repository root: `npm run lint`.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	// build output and Node build / test-driver scripts are not plugin code
	globalIgnores(["node_modules", "dist", "main.js", "esbuild.config.mjs", "version-bump.mjs", "tests-e2e/obsidian/**"]),
	...obsidianmd.configs.recommended,
	{
		// Tests run in Node against a fake "obsidian" module (tests/mocks) and are not shipped:
		// relax the type-safety and browser-only rules there. Plugin code keeps the full rule set.
		files: ["tests/**", "tests-e2e/**"],
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/no-unsafe-argument": "off",
			"@typescript-eslint/no-unsafe-assignment": "off",
			"@typescript-eslint/no-unsafe-call": "off",
			"@typescript-eslint/no-unsafe-member-access": "off",
			"@typescript-eslint/no-unsafe-return": "off",
			"@typescript-eslint/no-unnecessary-type-assertion": "off",
			"@typescript-eslint/no-base-to-string": "off",
			"no-unsanitized/method": "off",
			"no-restricted-globals": "off",
			"obsidianmd/no-global-this": "off",
			"obsidianmd/prefer-window-timers": "off",
			"obsidianmd/no-misused-promises": "off",
		},
	},
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.*"],
				},
			},
		},
	},
]);
