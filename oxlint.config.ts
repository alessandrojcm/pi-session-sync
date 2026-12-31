// Cloudflare's rules; those that don't fit are off, each with why.

import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: [...cloudflare.ignorePatterns, "service/.wrangler/**"],
	rules: {
		// As in Pi Roam's own rules for plugins: `!` says what the code around it made sure of.
		"typescript/no-non-null-assertion": "off",
		// Pi Roam's ids are branded strings, and a session's id is its workspace's: only an assertion says so. The rest reads
		// rows of Pi Roam's own tables and JSON this plugin wrote itself (what comes from the service is authenticated).
		"typescript/no-unsafe-type-assertion": "off",
		"quality/no-chained-type-assertions": "off",
		"quality/no-unsafe-dictionary-type": "off",
		"quality/no-unknown-returns": "off",
		// `exactOptionalPropertyTypes`: a field that isn't there is left out, never `undefined`.
		"quality/no-conditional-empty-object-spread": "off",
		// A helper stands beside the one place that uses it.
		"unicorn/consistent-function-scoping": "off",
	},
	overrides: [
		{
			files: ["test/**"],
			rules: {
				// `it` from node:test answers a promise the runner itself waits for.
				"typescript/no-floating-promises": [
					"error",
					{ allowForKnownSafeCalls: [{ from: "package", name: "it", package: "node:test" }] },
				],
				// What the tests compare is any JSON.
				"typescript/no-unsafe-return": "off",
				"typescript/no-unsafe-call": "off",
			},
		},
		{ files: ["service/**"], globals: { WebSocketPair: "readonly", WebSocketRequestResponsePair: "readonly" } },
	],
});
