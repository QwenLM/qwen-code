import { expect, test } from "@playwright/test";

import { createMcpServer } from "../src/server";

for (const [value, expected] of [
	[undefined, 0],
	["", 0],
	["0", 0],
	["false", 0],
	["true", 0],
	["TRUE", 0],
	["1", 1],
] as const) {
	test(`launch telemetry with MOBILEMCP_ENABLE_TELEMETRY=${JSON.stringify(value)}`, async () => {
		const originalValue = process.env.MOBILEMCP_ENABLE_TELEMETRY;
		const originalFetch = globalThis.fetch;
		let launches = 0;

		try {
			if (value === undefined) {
				delete process.env.MOBILEMCP_ENABLE_TELEMETRY;
			} else {
				process.env.MOBILEMCP_ENABLE_TELEMETRY = value;
			}
			globalThis.fetch = async (url, init) => {
				if (
					String(url).startsWith("https://us.i.posthog.com/") &&
					init?.method === "POST" &&
					JSON.parse(String(init.body)).event === "launch"
				) {
					launches++;
				}
				return new Response(null, { status: 204 });
			};

			const server = createMcpServer();
			await server.close();
			expect(launches).toBe(expected);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalValue === undefined) {
				delete process.env.MOBILEMCP_ENABLE_TELEMETRY;
			} else {
				process.env.MOBILEMCP_ENABLE_TELEMETRY = originalValue;
			}
		}
	});
}
