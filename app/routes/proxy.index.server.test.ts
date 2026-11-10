import type { UNSAFE_DataWithResponseInit as DataWithResponseInit } from "react-router";
import { describe, expect, test } from "vitest";

import { getHmacFromSearchParams as getHmac } from "#app/utils.test";
import * as shopify from "../shopify.server";

import type { Route } from "./+types/proxy.index";
import { loader } from "./proxy.index";

describe("loader", () => {
	test("error on param missing", async () => {
		const response = await runLoader();
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(400);
		expect(response.data.message).toBe("Proxy signature param is missing");
	});

	test("error on proxy timestamp is expired", async () => {
		const url = new URL("http://localhost");
		url.searchParams.set("signature", "123");
		url.searchParams.set("timestamp", `${Math.trunc(Date.now() / 1_000 - 91)}`);

		const request = new Request(url, { method: "POST" });

		const response = await runLoader({ request });
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(400);
		expect(response.data.message).toBe("Proxy timestamp param is expired");
	});

	test("error on proxy timestamp is missing", async () => {
		const url = new URL("http://localhost");
		url.searchParams.set("signature", "123");

		const request = new Request(url, { method: "POST" });

		const response = await runLoader({ request });
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(400);
		expect(response.data.message).toBe("Proxy timestamp param is expired");
	});

	test("error on proxy timestamp is not numeric", async () => {
		const url = new URL("http://localhost");
		url.searchParams.set("signature", "123");
		url.searchParams.set("timestamp", "not-a-number");

		const request = new Request(url, { method: "POST" });

		const response = await runLoader({ request });
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(400);
		expect(response.data.message).toBe("Proxy timestamp param is expired");
	});

	test("error on duplicate single value param", async () => {
		const timestamp = Math.trunc(Date.now() / 1_000).toString();
		const shop = "test.myshopify.com";

		const url = new URL("http://localhost");
		url.searchParams.set("signature", await getHmac({ shop, timestamp }));
		url.searchParams.set("timestamp", timestamp);
		url.searchParams.append("shop", "attacker.myshopify.com");
		url.searchParams.append("shop", shop);

		const request = new Request(url, { method: "POST" });

		const response = await runLoader({ request });
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(400);
		expect(response.data.message).toBe("Proxy shop param must not appear more than once");
	});

	test("error on encoded byte length mismatch", async () => {
		const url = new URL("http://localhost");
		url.searchParams.set("signature", "123");
		url.searchParams.set("timestamp", `${Math.trunc(Date.now() / 1_000)}`);
		const request = new Request(url, { method: "POST" });

		const response = await runLoader({ request });
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(401);
		expect(response.data.message).toBe("Invalid hmac");
	});

	test("error on invalid hmac", async () => {
		const url = new URL("http://localhost");
		url.searchParams.set(
			"signature",
			"548e324a5420c20bffa1d81318b5790de43731c278d0435108e5bcdbdc20795d",
		);
		url.searchParams.set("timestamp", `${Math.trunc(Date.now() / 1_000)}`);

		const request = new Request(url, { method: "POST" });

		const response = await runLoader({ request });
		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(401);
		expect(response.data.message).toBe("Invalid hmac");
	});

	test("error on no session access token", async () => {
		const timestamp = Math.trunc(Date.now() / 1_000).toString();
		const shop = "test.myshopify.com";

		const url = new URL("http://localhost");
		url.searchParams.set("signature", await getHmac({ shop, timestamp }));
		url.searchParams.set("timestamp", timestamp);
		url.searchParams.set("shop", shop);

		const request = new Request(url, { method: "POST" });
		const response = await runLoader({ request });

		expect(response.type).toBe("DataWithResponseInit");
		expect(response.init?.status).toBe(401);
		expect(response.data.message).toBe("No session found");
	});

	test("success", async () => {
		const shop = "test.myshopify.com";
		await shopify.session().set(shop, {
			accessToken: "123",
			expires: new Date(Date.now() + 60 * 60_000).toJSON(),
			id: shop,
			refreshToken: "refresh-123",
			refreshTokenExpires: new Date(Date.now() + 90 * 24 * 60 * 60_000).toJSON(),
			scope: "read_products",
			shop,
		});

		const timestamp = Math.trunc(Date.now() / 1_000).toString();
		const url = new URL("http://localhost");
		url.searchParams.set("signature", await getHmac({ shop, timestamp }));
		url.searchParams.set("timestamp", timestamp);
		url.searchParams.set("shop", shop);

		const request = new Request(url, { body: "{}", method: "POST" });

		const response = await runLoader({ request });
		expect(response).toStrictEqual({ data: {} });

		await shopify.session().set(shop, null);
	});

	test("success with repeated multi value param", async () => {
		const shop = "test.myshopify.com";
		await shopify.session().set(shop, {
			accessToken: "123",
			expires: new Date(Date.now() + 60 * 60_000).toJSON(),
			id: shop,
			refreshToken: "refresh-123",
			refreshTokenExpires: new Date(Date.now() + 90 * 24 * 60 * 60_000).toJSON(),
			scope: "read_products",
			shop,
		});

		const timestamp = Math.trunc(Date.now() / 1_000).toString();
		const url = new URL("http://localhost");
		url.searchParams.set("signature", await getHmac({ ids: ["1", "2"], shop, timestamp }));
		url.searchParams.set("timestamp", timestamp);
		url.searchParams.set("shop", shop);
		url.searchParams.append("ids", "1");
		url.searchParams.append("ids", "2");

		const request = new Request(url, { body: "{}", method: "POST" });

		const response = await runLoader({ request });
		expect(response).toStrictEqual({ data: {} });

		await shopify.session().set(shop, null);
	});
});

async function runLoader(args?: Partial<Route.LoaderArgs>) {
	const textArgs = {
		request: new Request("http://localhost"),
		...args,
	} as Route.LoaderArgs;

	return loader(textArgs) as Promise<DataWithResponseInit<{ message: string }>>;
}
