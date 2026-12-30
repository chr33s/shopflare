import { rolloverShops } from "@optizio/shopify-session-storage-do";
import { createContext, createRequestHandler, RouterContextProvider } from "react-router";

import { queueHandler, type QueueHandlerMessage } from "#app/queues";

const fetchHandler = createRequestHandler(
	() => import("virtual:react-router/server-build"),
	import.meta.env.MODE,
);

const cloudflareContext = createContext<{ ctx: ExecutionContext; env: Env }>();

export default {
	async fetch(request, env, ctx) {
		const context = new RouterContextProvider();
		context.set(cloudflareContext, { ctx, env });
		context.cloudflare = { ctx, env };
		return fetchHandler(request, context);
	},

	async queue(batch): Promise<void> {
		return queueHandler(batch);
	},

	// NOTE: idle (one kv read) unless an operator requested a credential rollover
	async scheduled(_controller, env) {
		const result = await rolloverShops({
			allowMyshopifyIo: true,
			kv: env.SESSION_KV,
			namespace: env.SHOP_SESSIONS,
		});
		if (result.status !== "idle") console.log(JSON.stringify({ rollover: result }));
	},
} satisfies ExportedHandler<Env, QueueHandlerMessage>;

export * from "#app/durable-objects";
