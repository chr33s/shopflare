import { canonicalShop, DurableObjectSessionStorage } from "@optizio/shopify-session-storage-do";
import { createGraphQLClient, type GraphQLClient } from "@shopify/graphql-client";
import { Session as ShopifySession } from "@shopify/shopify-api";
import { env, waitUntil } from "cloudflare:workers";
import { type JWTPayload, jwtVerify } from "jose";
import { data, redirect as routerRedirect } from "react-router";
import * as z from "zod/mini";

import { API_VERSION, APP_BRIDGE_URL, APP_HANDLE } from "./const";
import MetafieldNodeFragment from "./graphql/fragment.metafield-node.gql?raw";
import MetafieldNodesFragment from "./graphql/fragment.metafield-nodes.gql?raw";
import BulkOperationCancel from "./graphql/mutation.bulk-operation-cancel.gql?raw";
import BulkOperationRunMutation from "./graphql/mutation.bulk-operation-run-mutation.gql?raw";
import BulkOperationRunQuery from "./graphql/mutation.bulk-operation-run-query.gql?raw";
import FileCreate from "./graphql/mutation.file-create.gql?raw";
import MetafieldDefinitionCreate from "./graphql/mutation.metafield-definition-create.gql?raw";
import MetafieldDefinitionDelete from "./graphql/mutation.metafield-definition-delete.gql?raw";
import MetafieldDefinitionUpdate from "./graphql/mutation.metafield-definition-update.gql?raw";
import MetafieldDelete from "./graphql/mutation.metafield-delete.gql?raw";
import MetafieldsSet from "./graphql/mutation.metafields-set.gql?raw";
import MetaobjectDefinitionCreate from "./graphql/mutation.metaobject-definition-create.gql?raw";
import MetaobjectDefinitionDelete from "./graphql/mutation.metaobject-definition-delete.gql?raw";
import MetaobjectDefinitionUpdate from "./graphql/mutation.metaobject-definition-update.gql?raw";
import MetaobjectDelete from "./graphql/mutation.metaobject-delete.gql?raw";
import MetaobjectUpsert from "./graphql/mutation.metaobject-upsert.gql?raw";
import StagedUploadsCreate from "./graphql/mutation.staged-uploads-create.gql?raw";
import BillingCheck from "./graphql/query.billing-check.gql?raw";
import CurrentBulkOperation from "./graphql/query.current-bulk-operation.gql?raw";
import FileNode from "./graphql/query.file.gql?raw";
import MetafieldDefinition from "./graphql/query.metafield-definition.gql?raw";
import Metafield from "./graphql/query.metafield.gql?raw";
import Metafields from "./graphql/query.metafields.gql?raw";
import MetaobjectDefinition from "./graphql/query.metaobject-definition.gql?raw";
import Metaobject from "./graphql/query.metaobject.gql?raw";
import Metaobjects from "./graphql/query.metaobjects.gql?raw";
import { log } from "./shopify.shared";
import type {
	BillingCheckQuery,
	BulkOperationCancelMutation,
	BulkOperationRunMutationMutation,
	BulkOperationRunQueryMutation,
	CurrentBulkOperationQuery,
	FileCreateMutation,
	FileQuery,
	MetafieldDefinitionCreateMutation,
	MetafieldDefinitionDeleteMutation,
	MetafieldDefinitionQuery,
	MetafieldDefinitionUpdateMutation,
	MetafieldDeleteMutation,
	MetafieldQuery,
	MetafieldsQuery,
	MetafieldsSetMutation,
	MetaobjectDefinitionCreateMutation,
	MetaobjectDefinitionDeleteMutation,
	MetaobjectDefinitionQuery,
	MetaobjectDefinitionUpdateMutation,
	MetaobjectDeleteMutation,
	MetaobjectQuery,
	MetaobjectsQuery,
	MetaobjectUpsertMutation,
	StagedUploadsCreateMutation,
} from "./types/admin.generated";
import type {
	MetafieldDefinitionIdentifierInput,
	MetafieldDefinitionInput,
	MetafieldInput,
	MetafieldsSetInput,
	MetaobjectDefinition as MetaobjectDefinitionArgs,
	MetaobjectHandleInput,
	MetaobjectUpsertInput,
	MutationBulkOperationRunMutationArgs,
	MutationBulkOperationRunQueryArgs,
	StagedMediaUploadTarget,
} from "./types/admin.types";

const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;

export async function admin(request: Request) {
	async function authenticate() {
		utils.handleOptions(request);

		const { SHOPIFY_API_KEY, SHOPIFY_API_SECRET_KEY, SHOPIFY_APP_URL } = config();

		const url = new URL(request.url);
		let encodedSessionToken = null;
		let decodedSessionToken = null;
		try {
			encodedSessionToken = utils.getToken(request);
			decodedSessionToken = await utils.verifyToken(encodedSessionToken, {
				key: SHOPIFY_API_KEY,
				secretKey: SHOPIFY_API_SECRET_KEY,
			});
			if (!decodedSessionToken) {
				throw new Exception("Invalid session token", {
					status: 401,
					type: "REQUEST",
				});
			}
		} catch {
			const isDocumentRequest = !request.headers.has("Authorization");
			if (isDocumentRequest) {
				// Remove `id_token` from the query string to prevent an invalid session token sent to the redirect path.
				url.searchParams.delete("id_token");

				// Using shopify-reload path to redirect the bounce automatically.
				url.searchParams.append(
					"shopify-reload",
					`${SHOPIFY_APP_URL}${url.pathname}?${url.searchParams.toString()}`,
				);
				throw routerRedirect(`/shopify/session-token-bounce?${url.searchParams.toString()}`);
			}

			const response = new Response(undefined, {
				headers: new Headers({
					"X-Shopify-Retry-Invalid-Session-Request": "1",
				}),
				status: 401,
				statusText: "Unauthorized",
			});
			utils.addCorsHeaders(request, response.headers);
			throw response;
		}

		const shop = utils.sanitizeShopFromDest(decodedSessionToken.dest);
		if (!shop) {
			throw new Exception("Received invalid shop argument", {
				status: 400,
				type: "REQUEST",
			});
		}

		// NOTE: the shop's durable object refreshes the token, none here means exchange (again)
		const existing = await session().get(shop);
		if (existing?.accessToken) {
			return {
				client: client(existing).admin(),
				session: existing,
			};
		}

		const body = {
			client_id: SHOPIFY_API_KEY,
			client_secret: SHOPIFY_API_SECRET_KEY,
			expiring: "1",
			grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
			requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
			subject_token: encodedSessionToken,
			subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
		};

		let response: Response;
		try {
			response = await fetch(`https://${shop}/admin/oauth/access_token`, {
				body: JSON.stringify(body),
				headers: new Headers({
					Accept: "application/json",
					"Content-Type": "application/json",
				}),
				method: "POST",
				signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
			});
		} catch (error) {
			throw new Exception(`Token exchange request failed: ${(error as Error).message}`, {
				cause: error,
				status: 503,
				type: "SERVER",
			});
		}
		if (!response.ok) {
			// NOTE: error responses are not guaranteed to be json
			const body = await response.json<{ errors?: unknown }>().catch(() => null);

			const errorMessages: string[] = [];
			if (body?.errors) {
				errorMessages.push(JSON.stringify(body.errors, null, 2));
			}
			const xRequestId = response.headers.get("x-request-id");
			if (xRequestId) {
				errorMessages.push(`If you report this error, please include this id: ${xRequestId}`);
			}

			const errorMessage = errorMessages.length ? `:\n${errorMessages.join("\n")}` : "";

			switch (true) {
				case response.status === 429: {
					throw new Exception(`Shopify is throttling requests ${errorMessage}`, {
						status: response.status,
						type: "RESPONSE",
						// retryAfter: response.headers.has("Retry-After") ? parseFloat(response.headers.get("Retry-After")) : undefined,
					});
				}
				case response.status >= 500:
					throw new Exception(`Shopify internal error${errorMessage}`, {
						status: response.status,
						type: "SERVER",
					});
				default:
					throw new Exception(
						`Received an error response (${response.status} ${response.statusText}) from Shopify${errorMessage}`,
						{
							status: response.status,
							type: "RESPONSE",
						},
					);
			}
		}

		const accessTokenResponse = await response.json<{
			access_token: string;
			expires_in?: number;
			refresh_token?: string;
			refresh_token_expires_in?: number;
			scope: string;
		}>();
		const expiresAt = (seconds?: number) =>
			seconds ? new Date(Date.now() + seconds * 1000).toJSON() : undefined;
		const current: Session = {
			accessToken: accessTokenResponse.access_token,
			expires: expiresAt(accessTokenResponse.expires_in),
			id: shop,
			scope: accessTokenResponse.scope,
			shop,
		};
		// NOTE: the refresh token goes to the shop's durable object only, it is never handed back
		await session().set(shop, {
			...current,
			refreshToken: accessTokenResponse.refresh_token,
			refreshTokenExpires: expiresAt(accessTokenResponse.refresh_token_expires_in),
		});

		const installKey = `install:${shop}`;
		const installed = await env.SESSION_KV.get(installKey);
		if (!installed) {
			const installTimestamp = new Date().toJSON();

			// NOTE: kv has no compare-and-set, claiming the key up front narrows the
			// window where concurrent first requests both enqueue the synthetic webhook
			await env.SESSION_KV.put(installKey, installTimestamp);
			waitUntil(
				(async () => {
					// synthetic webhook
					const webhook = {
						apiVersion: API_VERSION,
						domain: shop,
						hmac: "n/a",
						payload: { timestamp: installTimestamp },
						topic: "APP_INSTALLED",
						webhookId: crypto.randomUUID(),
					};
					try {
						await env.WEBHOOK_QUEUE.send({ webhook }, { contentType: "json" });
					} catch (error) {
						await env.SESSION_KV.delete(installKey);
						throw error;
					}
				})(),
			);
		}

		return {
			client: client(current).admin(),
			session: current,
		};
	}

	const authenticated = await authenticate();
	return authenticated;
}

// NOTE: takes the authenticated session, the shop must never come from the request
export function billing(request: Request, session: Session) {
	async function check(plans: string[]) {
		const shop = utils.sanitizeShop(session.shop);
		if (!shop) {
			throw new Exception(`Shop ${session.shop} not found`, {
				status: 400,
				type: "REQUEST",
			});
		}

		if (await active(shop, plans)) return;

		return redirect(request, {
			shop,
			url: `shopify://admin/charges/${APP_HANDLE}/pricing_plans`,
		});
	}

	return { check };

	async function active(shop: string, plans: string[]) {
		const isTest = config().SHOPIFY_APP_TEST === "1";

		if (!session.accessToken) {
			throw new Exception(`Access token for ${shop} not found`, {
				status: 400,
				type: "REQUEST",
			});
		}
		const admin = client({
			accessToken: session.accessToken,
			shop,
		}).admin();

		let cursor: string | undefined;
		while (true) {
			const { data, errors } = await admin.request<BillingCheckQuery>(BillingCheck, {
				variables: { cursor },
			});
			if (errors || !data) {
				throw new Exception(errors?.message ?? "Unknown server error", {
					status: errors?.networkStatusCode ?? 500,
					type: errors?.networkStatusCode ? "RESPONSE" : "SERVER",
				});
			}

			const { activeSubscriptions, oneTimePurchases } = data.currentAppInstallation;
			if (
				[...activeSubscriptions, ...oneTimePurchases.nodes].some(
					(plan) => plans.includes(plan.name) && plan.status === "ACTIVE" && plan.test === isTest,
				)
			) {
				return true;
			}

			const { pageInfo } = oneTimePurchases;
			if (pageInfo.hasNextPage && pageInfo.endCursor) {
				cursor = pageInfo.endCursor;
				continue;
			}
			return false;
		}
	}
}

export function bulkOperation(client: Client) {
	async function query(query: string) {
		await runQuery({ query });
		await process("QUERY");
		return download("QUERY");
	}

	async function mutation(mutation: string, variables: object[]) {
		const buffer = utils.JSONL.stringify(variables);
		const digest = await crypto.subtle.digest(
			{ name: "SHA-1" },
			new TextEncoder().encode(JSON.stringify(variables)),
		);
		const key = utils.encode(digest, "hex");
		const filename = `shopflare.variables.${key}.jsonl`;
		const file = new File([buffer], filename, { type: "text/jsonl" });

		const target = await upload(client).target(file);
		const stagedUploadPath = target.parameters.find((v) => v.name === "key")!.value;

		await runMutation({ mutation, stagedUploadPath });
		await process("MUTATION");
		return download("MUTATION");
	}

	return {
		mutation,
		query,
	};

	// oxlint-disable-next-line no-unused-vars
	async function cancel(id: string) {
		return client
			.request<BulkOperationCancelMutation>(BulkOperationCancel, {
				variables: { id },
			})
			.then((res) => res.data?.bulkOperationCancel);
	}

	async function current(type: BulkOperationType) {
		return client
			.request<CurrentBulkOperationQuery>(CurrentBulkOperation, {
				variables: { type },
			})
			.then((res) => res.data?.currentBulkOperation);
	}

	async function runMutation(args: MutationBulkOperationRunMutationArgs) {
		return client
			.request<BulkOperationRunMutationMutation>(BulkOperationRunMutation, {
				variables: {
					clientIdentifier: "shopflare",
					...args,
				},
			})
			.then((res) => res.data?.bulkOperationRunMutation);
	}

	async function runQuery(args: MutationBulkOperationRunQueryArgs) {
		return client
			.request<BulkOperationRunQueryMutation>(BulkOperationRunQuery, {
				variables: { ...args },
			})
			.then((res) => res.data?.bulkOperationRunQuery);
	}

	async function download(type: BulkOperationType) {
		await process(type);

		const data = await current(type);
		if (!data?.url) return;

		const file = await fetch(data.url);
		if (!file.ok) return;

		const text = await file.text();

		return utils.JSONL.nest(utils.JSONL.parse(text));
	}

	async function process(type: BulkOperationType) {
		const deadline = Date.now() + BULK_OPERATION_TIMEOUT_MS;
		while (true) {
			const data = await current(type);
			const status = data?.status ?? "";
			if (!["CANCELING", "CREATED", "RUNNING"].includes(status)) return;

			if (Date.now() >= deadline) {
				throw new Exception(`Bulk operation ${type} did not finish, last status ${status}`, {
					status: 504,
					type: "RESPONSE",
				});
			}
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
		}
	}
}

const BULK_OPERATION_TIMEOUT_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 500;

export type BulkOperationType = "QUERY" | "MUTATION";

export function client({
	accessToken,
	apiVersion = API_VERSION,
	shop,
}: Record<"accessToken" | "shop", string> & Partial<Record<"apiVersion", string>>) {
	type Headers = Record<string, string | string[]>;

	function admin(headers?: Headers) {
		return client({
			headers: {
				"X-Shopify-Access-Token": accessToken,
				...headers,
			},
			url: `https://${shop}/admin/api/${apiVersion}/graphql.json`,
		});
	}

	function customer(headers?: Headers) {
		return client({
			headers: {
				Authorization: accessToken,
				...headers,
			},
			url: `https://shopify.com/${shop}/account/customer/api/${apiVersion}/graphql.json`,
		});
	}

	function storefront(headers?: Headers) {
		return client({
			headers: {
				"X-Shopify-Storefront-Access-Token": accessToken,
				...headers,
			},
			url: `https://${shop}/api/${apiVersion}/graphql.json`,
		});
	}

	return {
		admin,
		customer,
		storefront,
	};

	function client({ url, headers }: { url: string; headers: Headers }) {
		return createGraphQLClient({
			customFetchApi: fetch,
			headers: {
				"Content-Type": "application/json",
				...headers,
			},
			logger: (...args: unknown[]) => log.debug(...args),
			url,
		});
	}
}

export type Client = GraphQLClient;

export function customer(request: Request) {
	async function authenticate() {
		utils.handleOptions(request);

		const { SHOPIFY_API_KEY, SHOPIFY_API_SECRET_KEY } = config();

		let encodedSessionToken = null;
		let decodedSessionToken = null;
		try {
			encodedSessionToken = utils.getToken(request);
			decodedSessionToken = await utils.verifyToken(encodedSessionToken, {
				key: SHOPIFY_API_KEY,
				secretKey: SHOPIFY_API_SECRET_KEY,
			});
			if (!decodedSessionToken) {
				throw new Exception("Invalid session token", {
					status: 401,
					type: "REQUEST",
				});
			}
		} catch {
			const response = new Response(undefined, {
				headers: new Headers({
					"X-Shopify-Retry-Invalid-Session-Request": "1",
				}),
				status: 401,
				statusText: "Unauthorized",
			});
			utils.addCorsHeaders(request, response.headers);
			throw response;
		}

		const shop = utils.sanitizeShopFromDest(decodedSessionToken.dest);
		if (!shop) {
			throw new Exception("Received invalid shop argument", {
				status: 400,
				type: "REQUEST",
			});
		}

		const current = await session("customer").get(shop);
		if (!current) {
			throw new Exception("No session found", {
				status: 401,
				type: "REQUEST",
			});
		}

		return {
			client: client(current).customer(),
			customer: { id: decodedSessionToken.sub },
			session: current,
		};
	}

	return { authenticate };
}

export function config() {
	const schema = z.object({
		SHOPIFY_API_KEY: z.string().check(z.minLength(32)),
		SHOPIFY_API_SECRET_KEY: z.string().check(z.minLength(32)),
		SHOPIFY_APP_HANDLE: z.string().check(z.minLength(1)),
		SHOPIFY_APP_TEST: z._default(z.enum(["0", "1"]), "0"),
		SHOPIFY_APP_URL: z.string().check(z.url()),
	});

	const config = schema.parse(env);
	return config;
}

export type Config = ReturnType<typeof config>;

// NOTE: @deprecated
export function createShopify() {
	return {
		admin: (request: Request) => admin(request).then(({ client }) => client),
		config: config(),
		proxy: (request: Request) => proxy(request).then(({ client }) => client),
		redirect: (request: Request, init: Redirect) => redirect(request, init),
		session: session(),
		utils: {
			...utils,
			addCorsHeaders: (request: Request, responseHeaders: Headers) =>
				utils.addCorsHeaders(request, responseHeaders),
			log,
			validateHmac: (data: string, hmac: string, encoding: UtilEncoding) =>
				utils.validateHmac({ data, encoding, hmac }),
		},
		webhook: (request: Request) => webhook(request).then(({ webhook }) => webhook),
	};
}

// NOTE: @deprecated
export function createShopifyClient({
	apiVersion = API_VERSION,
	headers,
	shop,
}: {
	apiVersion?: string;
	headers: Record<string, string | string[]>;
	shop: string;
}) {
	const admin = "X-Shopify-Access-Token";
	const storefront = "X-Shopify-Storefront-Access-Token";
	if (!headers[admin] && !headers[storefront]) {
		throw new Exception(`Missing auth header [${admin}, ${storefront}]`, {
			status: 401,
			type: "REQUEST",
		});
	}

	const accessToken = (headers[admin] ?? headers[storefront]) as string;
	return client({
		accessToken,
		apiVersion,
		shop,
	})[headers[storefront] ? "storefront" : "admin"](headers);
}

export class Exception extends Error {
	errors?: unknown[];
	status = 500;
	type: "REQUEST" | "RESPONSE" | "SERVER" = "SERVER";

	constructor(
		message: string,
		options?: ErrorOptions & {
			errors?: unknown[];
			status: number;
			type: string;
		},
	) {
		super(message);

		Object.setPrototypeOf(this, new.target.prototype);
		Object.assign(this, {
			errors: [],
			name: this.constructor.name,
			...options,
		});
	}
}

export async function handler<T>(fn: () => Promise<T>) {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof Exception) {
			switch (error.type) {
				case "RESPONSE":
				case "REQUEST": {
					return data(
						{
							data: undefined,
							errors: error.errors,
							message: error.message,
						},
						{ status: error.status },
					);
				}

				default: {
					return new Response(error.message, {
						status: error.status,
					});
				}
			}
		}

		// NOTE: the only record of an unexpected error, the response body cannot carry it
		log.error(error);
		throw data(
			{
				data: undefined,
				errors: [{ message: "Unknown Error" }],
			},
			500,
		);
	}
}

export { log };

export function metafield(client: Client) {
	function definition() {
		async function get(identifier: MetafieldDefinitionIdentifierInput) {
			return client
				.request<MetafieldDefinitionQuery>(MetafieldDefinition, {
					variables: { identifier },
				})
				.then((res) => res.data?.metafieldDefinition);
		}

		async function set(
			identifier: MetafieldDefinitionIdentifierInput,
			definition: Omit<MetafieldDefinitionInput, "key" | "namespace" | "ownerType"> | null,
		) {
			if (definition === null) {
				return destroy(identifier);
			}
			const existing = await get(identifier);
			return existing
				? update({ ...identifier, ...definition })
				: create({ ...identifier, ...definition });
		}

		return {
			get,
			set,
		};

		async function create(definition: MetafieldDefinitionInput) {
			return client
				.request<MetafieldDefinitionCreateMutation>(MetafieldDefinitionCreate, {
					variables: { definition },
				})
				.then((res) => res.data?.metafieldDefinitionCreate);
		}

		async function update(definition: MetafieldDefinitionInput) {
			return client
				.request<MetafieldDefinitionUpdateMutation>(MetafieldDefinitionUpdate, {
					variables: { definition },
				})
				.then((res) => res.data?.metafieldDefinitionUpdate);
		}

		async function destroy(identifier: MetafieldDefinitionIdentifierInput, cascade = false) {
			return client
				.request<MetafieldDefinitionDeleteMutation>(MetafieldDefinitionDelete, {
					variables: {
						deleteAllAssociatedMetafields: cascade,
						identifier,
					},
				})
				.then((res) => res.data?.metafieldDefinitionDelete);
		}
	}

	async function get(identifier: MetafieldGetOne): ReturnType<typeof getOne>;
	async function get(identifier: MetafieldGetAll): ReturnType<typeof getAll>;
	async function get(identifier: MetafieldGetOne | MetafieldGetAll) {
		return "key" in identifier ? getOne(identifier) : getAll(identifier);
	}

	async function set(
		identifier: MetafieldInput,
		metafield:
			| (Omit<MetafieldsSetInput, "key" | "namespace" | "ownerId" | "value"> & {
					value: MetafieldsSetInput["value"] | null;
			  })
			| null,
	) {
		if (metafield === null) return destroy(identifier);

		return client
			.request<MetafieldsSetMutation>(MetafieldsSet, {
				variables: { metafields: [{ ...identifier, ...metafield }] },
			})
			.then((res) => res.data?.metafieldsSet);
	}

	return {
		definition,
		get,
		set,
	};

	async function destroy(identifier: MetafieldInput) {
		return client
			.request<MetafieldDeleteMutation>(MetafieldDelete, {
				variables: { metafields: [identifier] },
			})
			.then((res) => res.data?.metafieldsDelete);
	}

	async function getAll(identifier: MetafieldGetAll) {
		return client
			.request<MetafieldsQuery>(
				`
					${MetafieldNodesFragment}
					${Metafields}
				`,
				{ variables: identifier },
			)
			.then((res) => res.data?.node?.metafields.nodes);
	}

	async function getOne(identifier: MetafieldGetOne) {
		return client
			.request<MetafieldQuery>(
				`
					${MetafieldNodeFragment}
					${Metafield}
				`,
				{ variables: identifier },
			)
			.then((res) => res.data?.node?.metafield);
	}
}

export interface MetafieldGetAll {
	cursor?: string;
	first?: number;
	keys?: string[];
	namespace?: string;
	ownerId: string;
}

export interface MetafieldGetOne {
	key: string;
	namespace?: string;
	ownerId: string;
}

export function metaobject(client: Client) {
	function definition() {
		async function get(id: string) {
			return client
				.request<MetaobjectDefinitionQuery>(MetaobjectDefinition, {
					variables: { id },
				})
				.then((res) => res.data?.metaobjectDefinition);
		}

		async function set(id: string, definition: Omit<MetaobjectDefinitionArgs, "id"> | null) {
			if (definition === null) {
				return destroy(id);
			}
			const existing = await get(id);
			return existing ? update({ id, ...definition }) : create(definition);
		}

		return {
			get,
			set,
		};

		async function create(definition: Omit<MetaobjectDefinitionArgs, "id">) {
			return client
				.request<MetaobjectDefinitionCreateMutation>(MetaobjectDefinitionCreate, {
					variables: { definition },
				})
				.then((res) => res.data?.metaobjectDefinitionCreate);
		}

		async function update(definition: MetaobjectDefinitionArgs) {
			return client
				.request<MetaobjectDefinitionUpdateMutation>(MetaobjectDefinitionUpdate, {
					variables: { definition },
				})
				.then((res) => res.data?.metaobjectDefinitionUpdate);
		}

		async function destroy(id: string) {
			return client
				.request<MetaobjectDefinitionDeleteMutation>(MetaobjectDefinitionDelete, {
					variables: { id },
				})
				.then((res) => res.data?.metaobjectDefinitionDelete);
		}
	}

	async function get(identifier: MetaobjectGetOne): ReturnType<typeof getOne>;
	async function get(identifier: MetaobjectGetAll): ReturnType<typeof getAll>;
	async function get(identifier: MetaobjectGetAll | MetaobjectGetOne) {
		return "handle" in identifier ? getOne(identifier) : getAll(identifier);
	}

	async function set(
		handle: MetaobjectHandleInput,
		metaobject: Omit<MetaobjectUpsertInput, "handle"> | null,
	) {
		if (metaobject === null) return destroy(handle);

		return client
			.request<MetaobjectUpsertMutation>(MetaobjectUpsert, {
				variables: { handle, metaobject },
			})
			.then((res) => res.data?.metaobjectUpsert);
	}

	return {
		definition,
		get,
		set,
	};

	async function destroy(handle: MetaobjectHandleInput) {
		const metaobject = await get({ handle });
		if (!metaobject) return;

		return client
			.request<MetaobjectDeleteMutation>(MetaobjectDelete, {
				variables: { id: metaobject.id },
			})
			.then((res) => res.data?.metaobjectDelete);
	}

	async function getOne({ handle }: MetaobjectGetOne) {
		return client
			.request<MetaobjectQuery>(Metaobject, { variables: { handle } })
			.then((res) => res.data?.metaobjectByHandle);
	}

	async function getAll(identifier: MetaobjectGetAll) {
		return client
			.request<MetaobjectsQuery>(Metaobjects, { variables: identifier })
			.then((res) => res.data?.metaobjects.nodes);
	}
}

export interface MetaobjectGetAll {
	cursor?: string;
	first?: number;
	query?: string;
	type: string;
}

export interface MetaobjectGetOne {
	handle: MetaobjectHandleInput;
}

export function upload(client: Client) {
	async function stage(file: File) {
		const res = await client.request<StagedUploadsCreateMutation>(StagedUploadsCreate, {
			variables: {
				input: [
					{
						filename: file.name,
						httpMethod: "POST",
						mimeType: file.type,
						resource: resource(file.type),
					},
				],
			},
		});

		switch (true) {
			case res.errors === undefined && res.data === undefined:
			case res.errors !== undefined:
				throw new Exception(res.errors?.message ?? "Failed to stage upload", {
					errors: res.errors?.graphQLErrors,
					status: res.errors?.networkStatusCode ?? 500,
					type: res.errors?.networkStatusCode ? "RESPONSE" : "SERVER",
				});

			case Boolean(res.data?.stagedUploadsCreate?.userErrors[0]):
			case !res.data?.stagedUploadsCreate?.stagedTargets?.[0]:
				throw new Exception(`Failed to stage upload`, {
					errors: res.data?.stagedUploadsCreate?.userErrors,
					status: 400,
					type: "RESPONSE",
				});
		}

		const target = res.data.stagedUploadsCreate.stagedTargets[0];
		return target;
	}

	async function target(file: File) {
		const target = await stage(file);

		const body = new FormData();
		target.parameters.forEach(({ name, value }) => body.set(name, value));
		body.set("file", file, file.name);

		if (!target.url) {
			throw new Exception(`Failed to upload data`, {
				status: 500,
				type: "RESPONSE",
			});
		}

		const res = await fetch(target.url, {
			body,
			method: "POST",
		});
		if (!res.ok) {
			throw new Exception(`Failed to upload data`, {
				status: 500,
				type: "RESPONSE",
			});
		}

		return target;
	}

	async function process(file: File) {
		const targeted = await target(file);
		const created = await create(file, targeted);
		const processed = await wait(created.id);
		return processed;
	}

	return {
		process,
		stage,
		target,
	};

	async function create(file: File, target: StagedMediaUploadTarget) {
		const res = await client.request<FileCreateMutation>(FileCreate, {
			variables: {
				files: [
					{
						contentType: resource(file.type),
						duplicateResolutionMode: "REPLACE",
						filename: file.name,
						originalSource: target.resourceUrl,
					},
				],
			},
		});

		switch (true) {
			case res.errors === undefined && res.data === undefined:
			case res.errors !== undefined:
				throw new Exception(res.errors?.message ?? "Failed to create upload", {
					errors: res.errors?.graphQLErrors,
					status: res.errors?.networkStatusCode ?? 500,
					type: res.errors?.networkStatusCode ? "RESPONSE" : "SERVER",
				});

			case Boolean(res.data?.fileCreate?.userErrors[0]):
			case Boolean(res.data?.fileCreate?.files?.[0].fileErrors[0]):
			case !res.data?.fileCreate?.files?.[0]:
				throw new Exception(`Failed to create upload`, {
					errors: res.data?.fileCreate?.userErrors ?? res.data?.fileCreate?.files?.[0].fileErrors,
					status: 400,
					type: "RESPONSE",
				});
		}

		return res.data.fileCreate.files[0];
	}

	async function wait(id: string) {
		const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
		while (true) {
			const node = await client
				.request<FileQuery>(FileNode, { variables: { id } })
				.then((res) => res.data?.node);
			if (!node) return;

			switch (node.fileStatus) {
				case "FAILED":
					return;
				case "READY": {
					let url: string | undefined;
					switch (node.__typename) {
						case "GenericFile":
							url = node.url ?? undefined;
							break;
						case "MediaImage":
							url = node.image?.url;
							break;
						case "Model3d":
						case "Video":
							url = node.originalSource?.url;
							break;
					}

					return {
						id: node.id,
						url,
					};
				}
			}

			if (Date.now() >= deadline) {
				throw new Exception(`Upload ${id} did not finish, last status ${node.fileStatus}`, {
					status: 504,
					type: "RESPONSE",
				});
			}
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
		}
	}

	function resource(type: File["type"]) {
		switch (true) {
			case type.startsWith("image/"):
			case type.startsWith("application/x-photoshop"):
				return "IMAGE";
			case type.startsWith("model/"):
				return "MODEL_3D";
			case type.startsWith("video/"):
				return "VIDEO";
			default:
				return "FILE";
		}
	}
}

const UPLOAD_TIMEOUT_MS = 2 * 60_000;

const PROXY_SINGLE_VALUE_PARAMS = new Set(["hmac", "shop", "signature", "timestamp"]);

export async function proxy(request: Request) {
	async function authenticate() {
		const url = new URL(request.url);

		// NOTE: params Shopify only ever sends once, a repeat is an injection attempt
		const params = new Map<string, string | string[]>();
		for (const [key, value] of url.searchParams) {
			const current = params.get(key);
			if (current === undefined) {
				params.set(key, value);
				continue;
			}
			if (PROXY_SINGLE_VALUE_PARAMS.has(key)) {
				throw new Exception(`Proxy ${key} param must not appear more than once`, {
					status: 400,
					type: "REQUEST",
				});
			}
			params.set(key, Array.isArray(current) ? [...current, value] : [current, value]);
		}

		const hmac = params.get("signature");
		if (!hmac || typeof hmac !== "string") {
			throw new Exception("Proxy signature param is missing", {
				status: 400,
				type: "REQUEST",
			});
		}

		const timestamp = Number(params.get("timestamp"));
		if (
			!Number.isInteger(timestamp) ||
			// HMAC_TIMESTAMP_PERMITTED_CLOCK_TOLERANCE_SEC
			Math.abs(Math.trunc(Date.now() / 1000) - timestamp) > 90
		) {
			throw new Exception("Proxy timestamp param is expired", {
				status: 400,
				type: "REQUEST",
			});
		}

		// NOTE: https://shopify.dev/docs/apps/build/online-store/display-dynamic-data#calculate-a-digital-signature
		const data = [...params.entries()]
			.filter(([key]) => key !== "signature")
			.map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : value}`)
			.sort((a, b) => a.localeCompare(b))
			.join("");

		const valid = await utils.validateHmac({
			data,
			encoding: "hex",
			hmac,
		});
		if (!valid) {
			throw new Exception("Invalid hmac", {
				status: 401,
				type: "REQUEST",
			});
		}

		// shop is value due to hmac validation
		const shop = utils.sanitizeShop((params.get("shop") as string | undefined) ?? null);
		if (!shop) {
			throw new Exception("No shop param", {
				status: 400,
				type: "REQUEST",
			});
		}

		const current = await session().get(shop);
		if (!current) {
			throw new Exception("No session found", {
				status: 401,
				type: "REQUEST",
			});
		}
		return {
			client: client(current).admin(),
			session: current,
		};
	}

	const authenticated = await authenticate();
	return authenticated;
}

interface Redirect extends ResponseInit {
	url: string;
	shop?: string;
	target?: "_self" | "_parent" | "_blank" | "_top";
}

export function redirect(request: Request, { shop, url, target, ...init }: Redirect) {
	const headers = new Headers(init.headers);
	headers.set("content-type", "text/html;charset=utf-8");

	const { SHOPIFY_API_KEY, SHOPIFY_APP_URL } = config();

	let windowTarget = target ?? "_self";
	let windowUrl = new URL(url, SHOPIFY_APP_URL);

	const isSameOrigin = SHOPIFY_APP_URL === windowUrl.origin;
	const isRelativePath = url.startsWith("/");
	if (isSameOrigin || isRelativePath) {
		for (const [key, value] of new URL(request.url).searchParams.entries()) {
			if (!windowUrl.searchParams.has(key)) {
				windowUrl.searchParams.set(key, value);
			}
		}
	}

	const adminLinkRegExp = /^shopify:\/*admin\//i;
	const isAdminLink = adminLinkRegExp.test(url);
	if (isAdminLink) {
		const shopUrl = utils.sanitizeShop(shop ?? new URL(request.url).searchParams.get("shop")) ?? "";
		const shopHandle = shopUrl.replace(".myshopify.com", "");
		const adminUri = url.replace(adminLinkRegExp, "/");
		windowUrl = new URL(`https://admin.shopify.com/store/${shopHandle}${adminUri}`);

		const remove = [
			// sent when clicking rel="home" nav item
			"appLoadId",
			"hmac",
			"host",
			"embedded",
			"id_token",
			"locale",
			"protocol",
			"session",
			"shop",
			"timestamp",
		];
		for (const param of remove) {
			if (windowUrl.searchParams.has(param)) {
				windowUrl.searchParams.delete(param);
			}
		}

		if (!target) {
			windowTarget = "_parent";
		}
	}

	switch (true) {
		case target === "_self" && isBounce(request):
		case target !== "_self" && isEmbedded(request): {
			const response = new Response(
				/* html */ `<head>
					<script data-api-key="${SHOPIFY_API_KEY}" src="${APP_BRIDGE_URL}"></script>
					<script>
						window.open(
							${JSON.stringify(windowUrl.toString())},
							${JSON.stringify(windowTarget)},
						)
					</script>
				</head>`,
				{
					...init,
					headers,
				},
			);
			utils.addCorsHeaders(request, response.headers);
			throw response;
		}

		case isData(request): {
			const response = new Response(undefined, {
				headers: new Headers({
					"X-Shopify-API-Request-Failure-Reauthorize-Url": windowUrl.toString(),
				}),
				status: 401,
				statusText: "Unauthorized",
			});
			utils.addCorsHeaders(request, response.headers);
			throw response;
		}

		default: {
			return routerRedirect(url, init);
		}
	}

	function authorizationHeader(request: Request) {
		return request.headers.get("authorization")?.replace(/Bearer\s?/, "");
	}

	function isBounce(request: Request) {
		return Boolean(authorizationHeader(request)) && request.headers.has("X-Shopify-Bounce");
	}

	function isData(request: Request) {
		return (
			Boolean(authorizationHeader(request)) &&
			!isBounce(request) &&
			(!isEmbedded(request) || request.method !== "GET")
		);
	}

	function isEmbedded(request: Request) {
		return new URL(request.url).searchParams.get("embedded") === "1";
	}
}

const SESSION_SHOP_OPTIONS = { allowMyshopifyIo: true };

// NOTE: admin (offline) sessions live in the shop's durable object, which encrypts,
// refreshes and rotates the token. customer and storefront sessions remain in kv
export function session(type: Sessiontype = "admin") {
	const kv = env.SESSION_KV;
	const storage = new DurableObjectSessionStorage({
		...SESSION_SHOP_OPTIONS,
		namespace: env.SHOP_SESSIONS,
	});

	async function get(id: string): Promise<Session | null | undefined> {
		if (!id) return;

		if (type !== "admin") {
			const session = await kv.get<Session>(key(id), "json");
			// NOTE: an expired session is no session, callers re-authenticate
			if (!session || utils.expired(session)) return null;

			return session;
		}

		const shop = canonicalShop(id, SESSION_SHOP_OPTIONS);
		if (!shop) return null;

		// NOTE: anything but ok (not installed, needs reauth, unavailable) is no session
		const result = await storage.loadOfflineSession(shop);
		if (result.status !== "ok" || !result.session.accessToken) return null;

		return {
			accessToken: result.session.accessToken,
			expires: result.session.expires?.toJSON(),
			id: shop,
			scope: result.session.scope ?? "",
			shop,
		};
	}

	async function set(
		id: string,
		data: SessionInput | null,
		options: { uninstalledAt?: Date } = {},
	) {
		if (type !== "admin") {
			if (data === null) return kv.delete(key(id));
			return kv.put(key(id), JSON.stringify(data));
		}

		const shop = canonicalShop(id, SESSION_SHOP_OPTIONS);
		if (data === null) {
			if (shop) await storage.deleteShop(shop, options);
			return;
		}
		if (!shop) {
			throw new Exception(`Shop ${id} is not a valid session shop`, {
				status: 400,
				type: "SESSION",
			});
		}

		await storage.storeSession(
			new ShopifySession({
				accessToken: data.accessToken,
				expires: date(data.expires),
				id: `offline_${shop}`,
				isOnline: false,
				refreshToken: data.refreshToken,
				refreshTokenExpires: date(data.refreshTokenExpires),
				scope: data.scope,
				shop,
				state: "",
			}),
		);
	}

	// NOTE: writes back the session the storage issued, a copy would read as a new token exchange
	async function scope(id: string, scope: string) {
		const shop = canonicalShop(id, SESSION_SHOP_OPTIONS);
		if (type !== "admin" || !shop) return;

		const result = await storage.loadOfflineSession(shop);
		if (result.status !== "ok" || result.source === "app_token") return;

		result.session.scope = scope;
		await storage.storeSession(result.session);
	}

	return {
		get,
		scope,
		set,
		storage,
	};

	function date(value?: string) {
		if (!value) return undefined;
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? undefined : date;
	}

	function key(id: string) {
		return `${type}:${id}`;
	}
}

export interface Session {
	id: string;
	shop: string;
	scope: string;
	// NOTE: an iso string
	expires?: string;
	accessToken: string;
}

// NOTE: refresh tokens are write-only, the storage never returns them
export interface SessionInput extends Session {
	refreshToken?: string;
	refreshTokenExpires?: string;
}

export type Sessiontype = "admin" | "customer" | "storefront";

type UtilEncoding = "base64" | "hex";

export const utils = {
	addCorsHeaders(request: Request, responseHeaders: Headers) {
		const origin = request.headers.get("Origin");
		if (origin && origin !== config().SHOPIFY_APP_URL) {
			if (!responseHeaders.has("Access-Control-Allow-Headers")) {
				responseHeaders.set("Access-Control-Allow-Headers", "Authorization");
			}
			if (!responseHeaders.has("Access-Control-Allow-Origin")) {
				responseHeaders.set("Access-Control-Allow-Origin", origin);
			}
			if (responseHeaders.get("Access-Control-Allow-Origin") !== "*") {
				responseHeaders.set("Vary", "Origin");
			}
			if (!responseHeaders.has("Access-Control-Expose-Headers")) {
				responseHeaders.set(
					"Access-Control-Expose-Headers",
					"X-Shopify-API-Request-Failure-Reauthorize-Url",
				);
			}
		}
	},

	addHeaders(request: Request, responseHeaders: Headers) {
		const url = new URL(request.url);
		const shop = utils.sanitizeShop(url.searchParams.get("shop"));
		if (shop && !url.pathname.startsWith("/apps")) {
			responseHeaders.set("Link", `<${APP_BRIDGE_URL}>; rel="preload"; as="script";`);
		}
	},

	allowedDomains: ["myshopify.com", "myshopify.io", "shop.dev", "shopify.com"]
		// escape
		.map((v) => v.replace(/\./g, "\\."))
		.join("|"),

	encode(value: ArrayBuffer, encoding: UtilEncoding) {
		switch (encoding) {
			case "base64":
				return btoa(String.fromCharCode(...new Uint8Array(value)));

			case "hex":
				return [...new Uint8Array(value)].reduce((a, b) => a + b.toString(16).padStart(2, "0"), "");
		}
	},

	expired(session: Session) {
		if (!session.expires) return false;

		const expires = Date.parse(session.expires);
		return !Number.isNaN(expires) && expires <= Date.now();
	},

	getToken(request: Request) {
		return (
			request.headers.get("Authorization")?.replace("Bearer ", "") ||
			new URL(request.url).searchParams.get("id_token") ||
			""
		);
	},

	gid(gid: string) {
		const parts = gid.split("/");
		return {
			id: parts.at(-1),
			ownerType: parts.at(-2),
		};
	},

	gidFrom(ownerType: string, id: string) {
		return `gid://shopify/${ownerType}/${id}`;
	},

	handleOptions(request: Request) {
		if (request.method !== "OPTIONS") return;

		const response = new Response(null, {
			headers: new Headers({
				"Access-Control-Max-Age": "7200",
			}),
			status: 204,
		});
		utils.addCorsHeaders(request, response.headers);
		throw response;
	},

	JSONL: {
		// NOTE: bulk operation results are flat, every child points at its parent by id
		nest(json: JSONL[]) {
			const nodes = new Map(json.map((node) => [node.id, node]));
			for (const obj of json) {
				if (Object.prototype.toString.call(obj) !== "[object Object]") continue;
				if (!obj.__parentId) continue;

				const parent = nodes.get(obj.__parentId);
				if (!parent) continue;

				const parentKey = parent.id.split("/").at(3);
				if (!parentKey) continue;

				const child = Object.fromEntries(
					Object.entries(obj).filter(([key]) => key !== "__parentId"),
				);
				const childKey = obj.id
					.split("/")
					.at(3)
					?.replace(parentKey, "")
					.toLocaleLowerCase()
					.concat("s");
				if (!childKey) continue;

				parent[childKey] ??= [];
				if (!Array.isArray(parent[childKey])) continue;
				parent[childKey].push(child);
			}
			return json.filter((node) => !node.__parentId);
		},

		parse(jsonl: string) {
			return jsonl
				.split("\n")
				.filter((string) => string !== "")
				.map<JSONL>((string) => JSON.parse(string));
		},

		stringify(array: object[]): string {
			return array.map((object) => JSON.stringify(object)).join("\n");
		},
	},

	legacyUrlToShopAdminUrl(shop: string) {
		const shopUrl = shop.replace(/^https?:\/\//, "").replace(/\/$/, "");
		const regExp = /(.+)\.myshopify\.com$/;

		const matches = regExp.exec(shopUrl);
		if (matches && matches.length === 2) {
			const shopName = matches[1];
			return `admin.shopify.com/store/${shopName}`;
		}
		return null;
	},

	sanitizeHost(host: string | null) {
		if (!host) return null;

		const base64RegExp = /^[0-9a-z+/]+={0,2}$/i;
		if (!base64RegExp.test(host)) return null;

		let hostname: string;
		try {
			// NOTE: the regexp is looser than atob, and the decoded value need not be a url
			({ hostname } = new URL(`https://${atob(host)}`));
		} catch {
			return null;
		}

		const hostRegExp = new RegExp(`\\.(${utils.allowedDomains})$`);
		if (!hostRegExp.test(hostname)) return null;

		return host;
	},

	sanitizeShop(shop: string | null) {
		if (!shop) return null;

		let sanitizedShop = shop;

		const shopAdminRegExp = new RegExp(
			`^admin\\.(${utils.allowedDomains})/store/([a-zA-Z0-9][a-zA-Z0-9-_]*)$`,
		);
		if (shopAdminRegExp.test(shop)) {
			sanitizedShop = shop.replace(/^https?:\/\//, "").replace(/\/$/, "");
			if (sanitizedShop.split(".").at(0) !== "admin") {
				return null;
			}

			const regex = /admin\..+\/store\/([^/]+)/;
			const matches = regex.exec(sanitizedShop);
			if (matches && matches.length === 2) {
				sanitizedShop = `${matches.at(1)}.myshopify.com`;
			} else {
				return null;
			}
		}

		const shopRegExp = new RegExp(`^[a-zA-Z0-9][a-zA-Z0-9-_]*\\.(${utils.allowedDomains})[/]*$`);
		if (!shopRegExp.test(sanitizedShop)) return null;

		// NOTE: normalized, a trailing slash keys a second session for the same shop
		return sanitizedShop.replace(/\/+$/, "");
	},

	sanitizeShopFromDest(dest: string) {
		// NOTE: `dest` is a url on admin session tokens, a bare hostname elsewhere
		try {
			return utils.sanitizeShop(new URL(dest).hostname);
		} catch {
			return utils.sanitizeShop(dest);
		}
	},

	async validateHmac(request: { data: string; hmac: string; encoding: UtilEncoding }) {
		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			"raw",
			encoder.encode(config().SHOPIFY_API_SECRET_KEY),
			{
				hash: "SHA-256",
				name: "HMAC",
			},
			false,
			["sign"],
		);
		const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(request.data));

		const computed = utils.encode(signature, request.encoding);
		const bufA = encoder.encode(computed);
		const bufB = encoder.encode(request.hmac);
		if (bufA.byteLength !== bufB.byteLength) return false;

		const valid = (crypto.subtle as any).timingSafeEqual(bufA, bufB) as boolean;
		return valid;
	},

	async verifyToken(encoded: string, config: Record<"key" | "secretKey", string>) {
		const { payload: decoded } = await jwtVerify<JWTPayload & { dest: string }>(
			encoded,
			new TextEncoder().encode(config.secretKey),
			{
				algorithms: ["HS256"],
				clockTolerance: 10,
			},
		);

		// The exp and nbf fields are validated by the JWT library
		if (decoded.aud !== config.key) return null;

		return decoded;
	},
};

export type JSON = string | number | boolean | null | { [key: string]: JSON } | JSON[];

export type JSONL = Record<"__parentId" | "id", string> & Record<string, JSON | JSON[]>;

export async function webhook(request: Request) {
	async function authenticate() {
		const hmac = request.headers.get("X-Shopify-Hmac-Sha256");
		if (!hmac) {
			throw new Exception("Webhook header is missing", {
				status: 400,
				type: "REQUEST",
			});
		}

		const data = await request.clone().text();
		if (!data) {
			throw new Exception("Webhook body is missing", {
				status: 400,
				type: "REQUEST",
			});
		}

		const valid = await utils.validateHmac({
			data,
			encoding: "base64",
			hmac,
		});
		if (!valid) {
			throw new Exception("Invalid hmac", {
				status: 401,
				type: "REQUEST",
			});
		}

		const requiredHeaders = {
			apiVersion: "X-Shopify-API-Version",
			domain: "X-Shopify-Shop-Domain",
			hmac: "X-Shopify-Hmac-Sha256",
			topic: "X-Shopify-Topic",
			webhookId: "X-Shopify-Webhook-Id",
		};
		if (!Object.values(requiredHeaders).every((header) => request.headers.get(header))) {
			throw new Exception("Webhook required header is missing", {
				status: 400,
				type: "REQUEST",
			});
		}
		const optionalHeaders = {
			subTopic: "X-Shopify-Sub-Topic",
			triggeredAt: "X-Shopify-Triggered-At",
		};
		const headers = { ...requiredHeaders, ...optionalHeaders };
		const webhook = Object.entries(headers).reduce(
			(headers, [key, value]) => ({
				...headers,
				[key]: request.headers.get(value),
			}),
			{} as typeof headers,
		);

		const current = await session().get(webhook.domain);
		if (!current) {
			throw new Exception("No session found", { status: 401, type: "SESSION" });
		}

		return {
			client: client(current),
			session: current,
			webhook: {
				payload: JSON.parse(data),
				...webhook,
			},
		};
	}

	const authenticated = await authenticate();
	return authenticated;
}
