import { createShopSessionsDurableObject } from "@optizio/shopify-session-storage-do/durable-object";

// NOTE: one object per shop, the only holder of the shop's refresh token
export const ShopSessions = createShopSessionsDurableObject<Env>({
	allowMyshopifyIo: true,
	apiSecretKey: (env) => env.SHOPIFY_API_SECRET_KEY,
	registry: (env) => ({ kv: env.SESSION_KV }),
});
