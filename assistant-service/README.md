# Shared assistant service

Lets people with an invite code use the app's assistant on the owner's Claude API credit. People with their own API key don't go through it. It runs on [lamassu-web](https://lamassu-js.com) as the service `assistant`, and is the `assistant-worker/` Cloudflare Worker moved there: the same routes, replies and invite command.

It needs prepaid API credit from the Claude Console. A Claude Pro or Max subscription can't be used.

## What protects the credit

- **Invite codes**, each with a monthly allowance in dollars. Only a hash is stored; a code can be revoked at any time.
- **Limits for everyone together**: `DAILY_USD` and `MONTHLY_USD` at the top of `assistant.js` (UTC days and months).
- **Reservations**: before each request the service counts its tokens and sets the worst-case cost aside, so parallel requests can't pass the limits. The real cost replaces it when the reply ends. If the real cost can't be learned, the reservation stands. A code is therefore refused once it has less than a full request left (roughly $0.20 to $0.40).
- **A fixed request**: the model, system prompt, tools and reply length come from `src/agent.js` at deploy time, never from the caller. The conversation is rebuilt from the fields the app uses, up to 6 MB and 100,000 tokens.
- **Rates**: 30 requests a minute and two at a time per code.
- **The Console**: a spend limit on the key's workspace, and auto-reload off, hold even if this service has a bug.

Someone with a code can still ask about other things, within their allowance. Conversations are not stored or logged here; they are sent to Anthropic under the owner's account.

Unlike requests with a personal key, shared ones don't use a fallback model when Claude declines, because a second run would cost more than was reserved.

## How it differs from the worker

- **The ledger** (codes, spending, reservations) is one document in the service's key-value store, changed with `kv.swap`, where the worker had a Durable Object. It lives on the platform's server: codes are not carried over from the worker, so they are issued again.
- **The Claude API is called with `fetch`**, with the headers the SDK sends, because the SDK does not run on the engine. `test/smoke.mjs` checks them.
- **Settings are constants** in `assistant.js` (allowed origin, daily and monthly limits), as a service there has no environment variables.
- **A reply may run for ten minutes** (`stream_ms` in the grant). If the platform restarts its servers during a reply, the reply is cut and its reservation stands.

## Deploy

1. In the Claude Console, create a workspace for this alone, give it a monthly spend limit, and create an API key in it. Turn auto-reload off under Billing.
2. From the repository root, after `npm install`, with an API key of the lamassu-web account (made in its console, for all services):

   ```sh
   LAMASSU_API_KEY=lam_… node assistant-service/deploy.mjs
   LAMASSU_API_KEY=lam_… node assistant-service/deploy.mjs secret ANTHROPIC_API_KEY
   openssl rand -hex 32                 # make an admin token and keep it in a password manager
   LAMASSU_API_KEY=lam_… node assistant-service/deploy.mjs secret ADMIN_TOKEN
   ```
3. The platform's operator gives it the grant in `grant.json` (`<tenant>` is the account's id, the first label of the service's address):

   ```sh
   curl -X PUT http://127.0.0.1:9803/api/tenants/<tenant>/services/assistant/grant \
     -H "authorization: Bearer $LAMASSU_INTERNAL_TOKEN" -H 'content-type: application/json' \
     -d "{\"grant\": $(cat assistant-service/grant.json)}"
   ```

   A script there starts with no outbound HTTP, one second per request and a small body. The grant lets this one reach `api.anthropic.com`, take a conversation of 6 MB, and stream a reply for up to ten minutes.
4. Set `DEFAULT_ASSISTANT_URL` in `src/config.js` to the service's address and deploy the app.

Neither the grant nor a secret needs a redeploy: the running service has them within about ten seconds. `deploy.mjs` says so if either is still missing.

Deploy again whenever the assistant's prompt or tools change in `src/agent.js`, `src/assistant-rules.txt` or `api.html`: `deploy.mjs` rebuilds `contract.js` from them. When `SHARED_MODEL` changes, add its price to `pricing.js`.

## Invite codes

With `NABUCAD_ADMIN_TOKEN` set in the environment, from the repository root:

```sh
node assistant-service/scripts/invites.mjs create "Dana" 2      # $2 a month; prints the code once
node assistant-service/scripts/invites.mjs list                 # what each code has spent
node assistant-service/scripts/invites.mjs revoke <id>
node assistant-service/scripts/invites.mjs pause                # stop all shared access; `resume` turns it back on
```

`NABUCAD_ASSISTANT_URL` points it at another address.

## Test

`npm run assistant-service:test` runs the service on the real engine (`lamassu-web-ctl dev`) under the limits in `grant.json`, against a stand-in for the Claude API. It needs a built `lamassu-web-ctl`: in a lamassu-web checkout beside this repository (`cargo build -p lamassu-web-ctl`), or at `$LAMASSU_CTL`. It needs no account and spends nothing. It does not prove the real Claude API accepts the requests: watch the first real message.
