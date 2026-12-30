import { bindings, defineConfig, exports, triggers } from "cf/config";

import * as entrypoint from "./app/server.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		compatibilityDate: "2026-12-30",
		entrypoint,
		env: {
			NODE_VERSION: bindings.json(24),
			SESSION_KV: bindings.kv({ id: "?" }),
			SHOP_SESSIONS: bindings.durableObject({
				exportName: "ShopSessions",
				worker: "shopflare",
			}),
			SHOPIFY_API_KEY: bindings.text(process.env.SHOPIFY_API_KEY ?? ""),
			SHOPIFY_API_SECRET_KEY: bindings.secret(),
			SHOPIFY_APP_HANDLE: bindings.text(process.env.SHOPIFY_APP_HANDLE ?? ""),
			SHOPIFY_APP_URL: bindings.text(process.env.SHOPIFY_APP_URL ?? ""),
			SHOPIFY_DURABLE_OBJECT: bindings.durableObject({
				exportName: "ShopifyDurableObject",
				worker: "shopflare",
			}),
			SHOPIFY_SESSION_ENCRYPTION_KEYS: bindings.secret(),
			WEBHOOK_QUEUE: bindings.queue({ name: "shopflare" }),
		},
		exports: {
			ShopSessions: exports.durableObject({ storage: "sqlite" }),
			ShopifyDurableObject: exports.durableObject({ storage: "sqlite" }),
		},
		logpush: true,
		name: "shopflare",
		observability: {
			enabled: true,
			headSamplingRate: 1,
		},
		placement: {
			mode: "smart",
		},
		triggers: [
			triggers.queue({ name: "shopflare" }),
			triggers.scheduled({ schedule: "*/5 * * * *" }),
		],
	},
});
