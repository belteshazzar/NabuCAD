/**
 * NabuCAD shared assistant: lets people with an invite code use the assistant on the owner's Claude API
 * credit. See README.md. Conversations are passed on, never logged or stored.
 */
import Anthropic from '@anthropic-ai/sdk';
import contract from './contract.json';
import { cleanMessages, Rejected } from './conversation.js';
import { PRICES, Meter, costOf, worstCase } from './pricing.js';

export { Ledger } from './ledger.js';

const MAX_BODY = 6 * 1024 * 1024;
const MAX_INPUT_TOKENS = 100_000;
const MAX_TOKENS = 16_000;
const DRAIN_MS = 25_000; // how long to wait for the final token count after the reader has gone
const CODE_RE = /^nabu(-[a-z2-9]{6}){4}$/;
const BETAS = ['server-side-fallback-2026-07-01', 'thinking-binding-controls-2026-08-01'];

const failure = (status, type, message, headers = {}) =>
  Response.json({ type: 'error', error: { type, message } }, { status, headers: { 'cache-control': 'no-store', ...headers } });
const refused = (r, cors) => failure(r.status, r.reason, r.message, { ...cors, ...(r.status === 429 ? { 'retry-after': '10' } : {}) });
const bearer = (request) => /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
const microOf = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0; }; // a bad setting means no spending

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const ledger = env.LEDGER.get(env.LEDGER.idFromName('ledger'));
    if (url.pathname.startsWith('/admin/')) return admin(request, env, url, ledger);

    const origin = request.headers.get('origin') ?? '';
    const cors = env.ALLOWED_ORIGINS.split(',').includes(origin)
      ? { 'access-control-allow-origin': origin, vary: 'origin', 'access-control-expose-headers': 'retry-after' } : { vary: 'origin' };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-max-age': '7200',
        'access-control-allow-headers': request.headers.get('access-control-request-headers') ?? 'authorization, content-type',
      } });
    }
    try {
      const code = bearer(request);
      if (url.pathname === '/v1/allowance' && request.method === 'GET') {
        const left = CODE_RE.test(code) ? await ledger.allowance(code) : invalidCode;
        return left.ok ? Response.json(left, { headers: { ...cors, 'cache-control': 'no-store' } }) : refused(left, cors);
      }
      if (url.pathname === '/v1/messages' && request.method === 'POST') return await messages(request, env, ctx, ledger, code, cors);
      return failure(404, 'not_found_error', 'Not found', cors);
    } catch (err) {
      if (err instanceof Rejected) return failure(400, 'shared_request', `The shared assistant can't use this conversation: ${err.message}. Start a new chat and try again.`, cors);
      console.error('request failed', err?.name, err?.status ?? '');
      return failure(500, 'shared_error', 'The shared assistant had a problem. Try again in a moment.', cors);
    }
  },
};

const invalidCode = { ok: false, status: 401, reason: 'shared_code', message: 'This invite code is not valid. Check it in Assistant settings.' };

async function readBody(request) {
  const tooBig = () => new Rejected('it is too large');
  if (+(request.headers.get('content-length') ?? 0) > MAX_BODY) throw tooBig();
  const chunks = []; let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY) throw tooBig();
    chunks.push(chunk);
  }
  try { return JSON.parse(await new Blob(chunks).text()); } catch { throw new Rejected('it could not be read'); }
}

async function messages(request, env, ctx, ledger, code, cors) {
  const admitted = CODE_RE.test(code) ? await ledger.admit(code) : invalidCode;
  if (!admitted.ok) return refused(admitted, cors);
  const price = PRICES[contract.model];
  if (!price) throw new Error('no price for the model');

  const body = await readBody(request);
  if (body?.stream !== true) throw new Rejected('replies must be streamed');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}) });
  const prompt = {
    model: contract.model,
    system: [{ type: 'text', text: contract.system, cache_control: { type: 'ephemeral' } }],
    tools: contract.tools,
    thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }, // chats started on another key or an older prompt still work
    output_config: { effort: contract.effort },
    messages: cleanMessages(body.messages),
    betas: BETAS,
  };

  let count;
  try { count = (await client.beta.messages.countTokens(prompt)).input_tokens; } catch (err) { return upstreamFailure(err, cors); }
  if (!(count <= MAX_INPUT_TOKENS)) return failure(413, 'shared_too_long', 'This conversation is too long for shared access. Start a new chat, or use your own API key in Assistant settings.', cors);

  const reserved = await ledger.reserve(admitted.id, worstCase(price, count, MAX_TOKENS), { daily: microOf(env.DAILY_USD), monthly: microOf(env.MONTHLY_USD) });
  if (!reserved.ok) return refused(reserved, cors);

  let upstream;
  try {
    upstream = await client.beta.messages.create({ ...prompt, max_tokens: MAX_TOKENS, cache_control: { type: 'ephemeral' }, stream: true }).asResponse();
  } catch (err) {
    await ledger.settle(reserved.hold, err instanceof Anthropic.APIError && err.status ? 0 : null); // an error reply is not billed; a lost connection might be
    return upstreamFailure(err, cors);
  }
  const { readable, writable } = new TransformStream();
  ctx.waitUntil(relay(upstream.body, writable, ledger, reserved.hold, price));
  return new Response(readable, { headers: { ...cors, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } });
}

/** Copy the stream to the app while metering it, then settle. If the app hangs up, read on for a while to learn the real cost. */
async function relay(from, to, ledger, hold, price) {
  const reader = from.getReader(), writer = to.getWriter(), meter = new Meter();
  let gone = null;
  writer.closed.catch(() => { gone ??= Date.now(); });
  try {
    for (;;) {
      const next = reader.read();
      const { done, value, late } = await (gone ? Promise.race([next, new Promise((r) => { setTimeout(r, Math.max(0, gone + DRAIN_MS - Date.now()), { late: true }); })]) : next);
      if (late) { await reader.cancel().catch(() => {}); break; }
      if (done) break;
      meter.feed(value);
      if (!gone) await writer.write(value).catch(() => { gone ??= Date.now(); });
    }
  } catch (err) {
    console.error('stream broke', err?.name);
  }
  await ledger.settle(hold, meter.usage ? costOf(price, meter.usage) : null);
  if (!gone) await writer.close().catch(() => {});
}

/** Never pass on the API's own words about the account behind the key. */
function upstreamFailure(err, cors) {
  const status = err?.status ?? 0;
  console.error('claude api', status, err?.type ?? err?.name);
  if (status === 429 || status === 529) return failure(status, 'shared_busy', 'Claude is busy at the moment. Try again shortly.', cors);
  if (status === 413) return failure(413, 'shared_too_long', 'This conversation is too long for shared access. Start a new chat.', cors);
  if (status === 400) return failure(400, 'shared_request', 'Claude could not accept this request. Start a new chat; if it keeps happening, shared access may be out of credit.', cors);
  return failure(503, 'shared_unavailable', 'Shared access is not available at the moment. You can use your own API key in Assistant settings.', cors);
}

async function sameSecret(a, b) {
  const digest = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b));
}

/** Used by scripts/invites.mjs. No CORS headers: browsers have no business here. */
async function admin(request, env, url, ledger) {
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 32) return failure(503, 'admin', 'ADMIN_TOKEN is not set, or is shorter than 32 characters');
  if (!(await sameSecret(bearer(request), env.ADMIN_TOKEN))) return failure(401, 'admin', 'Wrong admin token');
  const route = `${request.method} ${url.pathname}`;
  if (route === 'GET /admin/report') return Response.json(await ledger.report());
  const body = await request.json().catch(() => ({}));
  if (route === 'POST /admin/create') {
    const monthly = microOf(body.monthlyUsd);
    if (typeof body.label !== 'string' || !body.label.trim() || !monthly) return failure(400, 'admin', 'label and monthlyUsd are needed');
    return Response.json(await ledger.createCode(body.label.trim().slice(0, 80), monthly));
  }
  if (route === 'POST /admin/revoke') return (await ledger.revokeCode(String(body.id))) ? Response.json({ ok: true }) : failure(404, 'admin', 'No code with that id');
  if (route === 'POST /admin/pause') { await ledger.setPaused(body.paused === true); return Response.json({ paused: body.paused === true }); }
  return failure(404, 'admin', 'Not found');
}
