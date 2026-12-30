> [!NOTE]
>
> - [v2](https://github.com/chr33s/shopflare/tree/v2) branch tracks Polaris React changes
> - [shopify-app-js](https://github.com/chr33s/shopflare/tree/shopify-app-js) branch tracks Shopify changes

# ShopFlare

Minimalist Shopify app using React Router (v7) running on cloudflare (worker, durable objects, kv, queues). Only essential features, no future changes other than core upgrades & platform alignment.

## Rationale

- Needed a simple starter, than focusses on the basics (optional extensions [shoputils](https://github.com/chr33s/shoputils))
- @shopify/shopify-[api,app-remix/react-router] was to complex due to platform abstractions
- Wanted small code surface, easier audit, that focussed on stability over features
- Modular, extendable, tree shakable (remove factory functions) -> smaller bundle size
- Minimally opinionated, by supporting only:
  1.  Embedded app use-case
  2.  New Embedded Auth Strategy
  3.  Managed Pricing
- Optimized for Cloudflare stack
- Tested - (unit, browser, e2e)

## Assumptions

Familiarity with React, ReactRouter, Cloudflare, Shopify conventions.

## Requirements

1. Cloudflare account
2. Shopify Partner account
3. Node.js & NPM see package.json#engines `brew install node@22`
4. cloudflared cli `brew install cloudflared` (optional)
5. Github cli `brew install gh` (optional)

> [!NOTE]
>
> - For wss:// to work on a cloudflare tunnel, you need to set "Additional application settings" > "HTTP Settings" > "HTTP Host Header" to match the service URL (e.g. 127.0.0.1), otherwise the tunnel returns a 502 http status & client connection fails
> - To bypass caching set: Caching > Cache Rules ["Rule Name" = "bypass cache on tunnel", "Custom filter expression" = "", Field = Hostname, Operator = equals, Value = tunnel url, "Cache eligibility" = "Bypass cache", "Browser TTL" = "Bypass cache" ]

## Setup

```sh
npm install
cp .env.example .env                                    # update vars to match your env values from partners.shopify.com (Apps > All Apps > Create App)
# vi [cloudflare.config.ts, shopify.app.toml]           # update env[SHOPIFY_API_KEY, SHOPIFY_APP_URL], SHOPIFY_APP_URL is the cloudflare tunnel url (e.g. https://shopflare.trycloudflare.com) in development and the cloudflare worker url (e.g. https://shopflare.workers.dev) in other environments.
npx cf workers secrets update --name=SHOPIFY_API_SECRET_KEY
openssl rand -base64 32                                 # escrow in a password manager first, cloudflare secrets are write-only
npx cf workers secrets update --name=SHOPIFY_SESSION_ENCRYPTION_KEYS # comma-separated base64 keys (32 bytes), current first; also set in .env
npx cf kv namespaces create --title=shopflare           # update cloudflare.config.ts#worker.env.SESSION_KV.id
gh secret set --app=actions CLOUDFLARE_API_TOKEN        # value from dash.cloudflare.com (Manage Account > Account API Tokens > Create Token)
gh secret set --app=actions SHOPIFY_CLI_PARTNERS_TOKEN  # value from partners.shopify.com (Settings > CLI Token > Manage Tokens > Generate Token)
gh variable set SHOPIFY_API_KEY
```

## Development

```sh
# vi .env               # update vars[SHOPIFY_APP_LOG_LEVEL] sets logging verbosity.
npm run deploy:shopify  # only required on setup or config changes
npm run gen
npm run dev             # or npm run dev:shopify:tunnel
# open -a Safari ${SHOPIFY_APP_URL}
```

## Production

```sh
npm run build
npm run deploy
```

To split environments see [Cloudflare](https://developers.cloudflare.com/cf/projects/cloudflare-config/) and [Shopify](https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration) docs.

## Documentation

- [App Bridge](https://shopify.dev/docs/api/app-bridge-library/react-components)
- [Cloudflare](https://developers.cloudflare.com)
- [Next Gen Dev Platform](https://shopify.dev/docs/beta/next-gen-dev-platform)
- [Polaris](https://storybook.polaris-admin.shopify.dev/)
- [React](https://react.dev/reference/react)
- [React Router](https://reactrouter.com/)
- [Shopify](http://shopify.dev/)

### Usage

```js
import * as shopify from "~/shopify.server";

export async function loader({ request }) {
  return shopify.handler(async () => {
    const { client } = await shopify.admin(request); // shopify[admin|proxy|webhook](request);
    const { data, errors } = await client.request(/* GraphQL */ `
      query {
        shop {
          name
        }
      }
    `);

    shopify.config();
    await shopify.client({ accessToken, shop }).admin(); // [admin | storefront](headers?)
    await shopify.redirect(request, { shop, url });
    await shopify.session("admin").get(shop); // set(shop, value | null); scope(shop, scope); storage
    shopify.utils.addCorsHeaders(request, responseHeaders);

    await shopify.bulkOperation(client).query(); // .mutation(mutation, variables);
    await shopify.metafield(client).get(identifier); // .set(identifier, metafield || null);
    await shopify.metaobject(client).get({ handle }); // .set({handle}, metaobject || null);
    await shopify.upload(client).process(file); // .[stage,target](file)

    return { data, errors };
  });
}

// Alternative (Backwards compatible)

import { createShopify } from "~/shopify.server";

export async function loader({ request }) {
  const shopify = createShopify();
  const client = await shopify.admin(request);
  const { data, errors } = await client.request(/* GraphQL */ `
    query {
      shop {
        name
      }
    }
  `);

  shopify.config;
  await shopify.redirect(request, { shop, url });
  await shopify.session.get(shop); // set(shop, value | null);
  shopify.utils.addCorsHeaders(request, responseHeaders);

  const adminClient = createShopifyClient({
    accessToken,
    headers: { "X-Shopify-Access-Token": "?" },
    shop,
  });
  const storefrontClient = createShopifyClient({
    accessToken,
    headers: { "X-Shopify-Storefront-Access-Token": "?" },
    shop,
  });
}
```

#### Sessions

Admin (offline) sessions are stored by [shopify-session-storage-do](https://github.com/optizio/shopify-session-storage-do): one `ShopSessions` Durable Object per shop encrypts the expiring access token, is the only holder of its refresh token and refreshes it (also for idle shops, by alarm). `shopify.session().get(shop)` returns a currently valid access token, load it at the moment of use and never persist it. `shopify.session().storage` exposes the adapter (`loadOfflineSession`, `reportUnauthorized`, `describe`, `rollover`, ...). The `SESSION_KV` namespace keeps the registry of installed shops and operator rollover requests, which the cron trigger picks up; see the package README for key rotation and rollovers.

#### Experimental > DurableObject

```js
/// Direct api access

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (/[/]shopify[/](admin|storefront)([/])?/.test(url.pathname)) {
      const shop = url.searchParams.get('shop');
      const stub = env.SHOPIFY_DURABLE_OBJECT.getByName(shop);
      return stub.fetch(request);
    }
    // ... handler
  },
}

function Component() {
  useEffect(() => {
    fetch('/shopify/admin', { // /shopify/storefront
      body: JSON.stringify({
        query: /* GraphQL */ `
          #graphql
          query Shop {
            shop {
              name
            }
          }
        `,
        variables: {},
      }),
      credentials: 'include'
      method: 'POST',
    })
      .then<{data: ShopQuery}>((res) => res.json())
      // ...
  }, []);

  // .... jsx
}

export async function action({request}) {
  const shop = new URL(request.url).searchParams.get('shop');
  const stub = env.SHOPIFY_DURABLE_OBJECT.getByName(shop);
  const client = await stub.client('admin');
  return client.fetch(
    /* GraphQL */ `query Shop { shop { name } }`,
    {
      signal: request.signal,
      variables: undefined,
    },
  );
}
```

#### [proxy.tsx](./app/components/proxy.tsx)

Follow [Shopify App Proxy](https://shopify.dev/docs/api/shopify-app-remix/v3/app-proxy-components) docs but import from `~/components/proxy` instead of `@shopify/shopify-app-remix/react`

### Branching convention

- `issue/#` references an current issue / pull-request
- `extension/#` is a non core feature extension

## Copyright

Copyright (c) 2026 chr33s. See license for further details.
