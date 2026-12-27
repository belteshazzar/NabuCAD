# Shared assistant worker

A Cloudflare Worker that lets people with an invite code use the app's assistant on the owner's Claude API credit. People with their own API key don't go through it.

It needs prepaid API credit from the Claude Console. A Claude Pro or Max subscription can't be used.

## What protects the credit

- **Invite codes**, each with a monthly allowance in dollars. Only a hash is stored; a code can be revoked at any time.
- **Limits for everyone together**: `DAILY_USD` and `MONTHLY_USD` in `wrangler.toml` (UTC days and months).
- **Reservations**: before each request the worker counts its tokens and sets the worst-case cost aside, in one Durable Object, so parallel requests can't pass the limits. The real cost replaces it when the reply ends. If the real cost can't be learned, the reservation stands. A code is therefore refused once it has less than a full request left (roughly $0.20 to $0.40).
- **A fixed request**: the model, system prompt, tools and reply length come from `src/agent.js` at build time, never from the caller. The conversation is rebuilt from the fields the app uses, up to 6 MB and 100,000 tokens.
- **Rates**: 30 requests a minute and two at a time per code.
- **The Console**: a spend limit on the key's workspace, and auto-reload off, hold even if this worker has a bug.

Someone with a code can still ask about other things, within their allowance. Conversations are not stored or logged here; they are sent to Anthropic under the owner's account.

Unlike requests with a personal key, shared ones don't use a fallback model when Claude declines, because a second run would cost more than was reserved.

## Deploy

1. In the Claude Console, create a workspace for this alone, give it a monthly spend limit, and create an API key in it. Turn auto-reload off under Billing.
2. From this folder, after `npm install` in the repository root:

   ```sh
   wrangler deploy
   wrangler secret put ANTHROPIC_API_KEY
   openssl rand -hex 32                 # make an admin token and keep it in a password manager
   wrangler secret put ADMIN_TOKEN
   ```
3. Set `DEFAULT_ASSISTANT_URL` in `src/config.js` to the worker's address and deploy the app.

Deploy the worker again whenever the assistant's prompt or tools change in `src/agent.js`, `src/assistant-rules.txt` or `api.html`. When `SHARED_MODEL` changes, add its price to `src/pricing.js`.

## Invite codes

With `NABUCAD_ADMIN_TOKEN` set in the environment, from the repository root:

```sh
npm run invites -- create "Dana" 2      # $2 a month; prints the code once
npm run invites -- list                 # what each code has spent
npm run invites -- revoke <id>
npm run invites -- pause                # stop all shared access; `resume` turns it back on
```

## Test

`npm run assistant:test` (needs `wrangler` installed) runs the worker locally against a stand-in for the Claude API. It needs no account and spends nothing.
