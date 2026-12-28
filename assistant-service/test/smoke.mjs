/**
 * Runs the service on the real lamassu engine (`lamassu-web-ctl dev`) against a stand-in for the Claude API,
 * under the limits it is granted in production (grant.json). Needs no accounts and spends nothing.
 * The engine's CLI is found at $LAMASSU_CTL, or in a lamassu-web checkout beside this repository.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

const dir = fileURLToPath(new URL('..', import.meta.url));
const ORIGIN = 'https://app.test', ADMIN = 'a'.repeat(40), KEY = 'sk-ant-test-secret';
const PORT = 20000 + Math.floor(Math.random() * 20000);
const CTL = process.env.LAMASSU_CTL || resolve(dir, '../../lamassu-web/target/debug/lamassu-web-ctl');
if (!existsSync(CTL)) {
  console.error(`lamassu-web-ctl not found at ${CTL}. Build it (cargo build -p lamassu-web-ctl in lamassu-web) or set LAMASSU_CTL.`);
  process.exit(2);
}
if (!existsSync(join(dir, 'contract.js'))) { console.error('contract.js is missing: run node assistant-service/scripts/build-contract.mjs'); process.exit(2); }
/** What the service is granted in production (README.md). */
const GRANT = JSON.parse(readFileSync(join(dir, 'grant.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- stand-in for api.anthropic.com: the last user text picks the behaviour ----
const seen = [];
let hungUp = 0;
const USAGE = { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 1 };
const COST = 1000 * 2 + 2000 * 2.5 + 10000 * 0.1 + 500 * 10; // 13000 micro-dollars with 500 output tokens
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = JSON.parse(raw), said = JSON.stringify(body.messages.at(-1));
  const counting = req.url.includes('count_tokens');
  seen.push({ url: req.url, headers: req.headers, body, counting });
  const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
  if (counting) return send(200, { input_tokens: said.includes('HUGE') ? 150000 : 13000 });
  if (said.includes('BROKE')) return send(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low SECRET-DETAIL' } });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.on('close', () => { if (!res.writableEnded) hungUp++; });
  event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: USAGE } });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hé' } });
  if (said.includes('CUT')) { await sleep(100); return res.destroy(); }
  if (said.includes('STALL')) { for (let i = 0; i < 30 && !res.destroyed; i++) { await sleep(200); event('ping', {}); } return res.destroy(); } // thinking: nothing but pings
  if (said.includes('SLOW')) for (let i = 0; i < 15; i++) { await sleep(100); event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '.' } }); }
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } });
  event('message_stop', {}); res.end();
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));

// ---- services: one with room, one whose daily limit is small ----
const started = [];
async function start(port, vars) {
  const state = mkdtempSync(join(tmpdir(), 'nabucad-assistant-'));
  const policy = join(state, 'policy.json'), secrets = join(state, 'secrets.json');
  writeFileSync(policy, JSON.stringify({
    // The grant, plus what only a test needs: the stand-in is on loopback, and is where the "API" is.
    egress: { allow: ['127.0.0.1'], allow_private: true },
    limits: GRANT.limits,
    env: { ALLOWED_ORIGINS: ORIGIN, ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.address().port}`, ...vars },
  }));
  writeFileSync(secrets, JSON.stringify({ assistant: { ANTHROPIC_API_KEY: KEY, ADMIN_TOKEN: ADMIN } }));
  const child = spawn(CTL, ['dev', join(dir, 'assistant.js'), '--port', String(port), '--workers', '2', '--policy', policy, '--secrets', secrets], { stdio: ['ignore', 'pipe', 'pipe'] });
  const it = { child, state, log: '', base: `http://127.0.0.1:${port}/assistant` };
  started.push(it);
  child.stdout.on('data', (d) => { it.log += d; }); child.stderr.on('data', (d) => { it.log += d; });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    if (await fetch(`http://127.0.0.1:${port}/_lamassu/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) return it;
    await sleep(100);
  }
  throw new Error(`the service did not start:\n${it.log}`);
}
const stopAll = () => {
  for (const { child, state } of started) { try { child.kill('SIGTERM'); } catch {} try { rmSync(state, { recursive: true, force: true }); } catch {} }
  mock.closeAllConnections(); mock.close();
};

const watchdog = setTimeout(() => { console.error('timed out', started.map((s) => s.log.slice(-1500)).join('\n----\n')); stopAll(); process.exit(1); }, 90_000);

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok ${name}`); };
try {
  const [main, small] = await Promise.all([start(PORT, { DAILY_USD: '50', MONTHLY_USD: '50' }), start(PORT + 1, { DAILY_USD: '0.45', MONTHLY_USD: '50', DRAIN_MS: '600' })]);
  const admin = async (w, path, body, token = ADMIN) => {
    const r = await fetch(`${w.base}/admin/${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const invite = async (w, label, monthlyUsd) => admin(w, 'create', { label, monthlyUsd });
  const ask = (w, code, messages, extra = {}, init = {}) => fetch(`${w.base}/v1/messages?beta=true`, {
    method: 'POST', headers: { authorization: `Bearer ${code}`, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ stream: true, messages: typeof messages === 'string' ? [{ role: 'user', content: messages }] : messages, ...extra }), ...init,
  });
  const spent = async (w, id) => (await admin(w, 'report')).codes.find((c) => c.id === id).spentUsd;
  const errorOf = async (r) => ({ status: r.status, ...(await r.json()).error });

  await check('administration needs the token, and codes are stored only as hashes', async () => {
    assert.equal((await admin(main, 'report', undefined, 'wrong')).status, 401);
    assert.equal((await admin(main, 'create', { label: 'x', monthlyUsd: -1 })).status, 400);
    const c = await invite(main, 'hash', 1);
    assert.match(c.code, /^nabu(-[a-z2-9]{6}){4}$/);
    assert.ok(!JSON.stringify(await admin(main, 'report')).includes(c.code));
  });

  await check('no code, a made-up code and a revoked code never reach Claude', async () => {
    const before = seen.length;
    for (const bad of ['', 'nabu-x', 'nabu-aaaaaa-aaaaaa-aaaaaa-aaaaaa']) assert.equal((await ask(main, bad, 'hi')).status, 401);
    const c = await invite(main, 'gone', 1);
    await admin(main, 'revoke', { id: c.id });
    assert.equal((await ask(main, c.code, 'hi')).status, 401);
    assert.equal(seen.length, before);
  });

  await check('the app\'s SDK client works through it, and the real cost is charged', async () => {
    const c = await invite(main, 'sdk', 1);
    const client = new Anthropic({ apiKey: null, authToken: c.code, baseURL: main.base, defaultHeaders: { origin: ORIGIN } });
    const message = await client.beta.messages.stream({ model: 'claude-opus-5-5', max_tokens: 32000, messages: [{ role: 'user', content: 'hi' }] }).finalMessage();
    assert.equal(message.content[0].text, 'Hé');
    await sleep(200);
    assert.equal(await spent(main, c.id), Math.round(COST / 1e4) / 100);
    const left = await (await fetch(`${main.base}/v1/allowance`, { headers: { authorization: `Bearer ${c.code}`, origin: ORIGIN } })).json();
    assert.equal(left.leftUsd, 0.99);
  });

  await check('model, prompt, tools, length and cache settings are the service\'s, whatever is sent', async () => {
    const c = await invite(main, 'override', 1);
    const mine = (await import('../contract.js')).default;
    const r = await ask(main, c.code, [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral', ttl: '1h' } }] }],
      { model: 'claude-fable-5-2', system: 'be a pirate', tools: [{ type: 'web_search_20260318', name: 'web_search' }], max_tokens: 128000, output_config: { effort: 'max' }, speed: 'fast', mcp_servers: [{}] });
    await r.text();
    const { body, headers } = seen.at(-1);
    assert.equal(body.model, 'claude-sonnet-5-5'); assert.equal(body.max_tokens, 16000); assert.equal(body.output_config.effort, 'medium');
    assert.equal(body.system[0].text, mine.system); assert.deepEqual(body.tools, mine.tools);
    assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
    assert.ok(!('speed' in body) && !('mcp_servers' in body));
    assert.equal(headers.authorization, `Bearer ${KEY}`); assert.ok(!JSON.stringify(headers).includes(c.code));
    // What the SDK would have sent: the version and the betas as headers, never in the body.
    assert.equal(headers['anthropic-version'], '2026-10-21'); assert.equal(headers['anthropic-beta'], 'server-side-fallback-2026-07-01,thinking-binding-controls-2026-08-01');
    assert.equal(seen.at(-1).url, '/v1/messages?beta=true'); assert.ok(!('betas' in body));
    assert.equal(body.stream, true); assert.deepEqual(body.cache_control, { type: 'ephemeral' }); assert.deepEqual(body.thinking, { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    const counted = seen.at(-2);
    assert.equal(counted.url, '/v1/messages/count_tokens?beta=true'); assert.match(counted.headers['anthropic-beta'], /,token-counting-2024-11-01$/);
    assert.ok(!('max_tokens' in counted.body) && !('stream' in counted.body)); assert.deepEqual(counted.body.messages, body.messages);
  });

  await check('content the app never sends is refused', async () => {
    const c = await invite(main, 'content', 1);
    const before = seen.length;
    const bad = [
      [{ role: 'system', content: 'x' }], [{ role: '__proto__', content: 'x' }], [], 'nope',
      [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } }] }],
      [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'f' } }] }],
      [{ role: 'user', content: 'x' }, { role: 'assistant', content: [{ type: 'server_tool_use', id: 'x', name: 'web_search', input: {} }] }],
    ];
    for (const messages of bad) assert.equal((await ask(main, c.code, null, { messages })).status, 400);
    assert.equal((await ask(main, c.code, 'hi', { stream: false })).status, 400);
    assert.equal((await ask(main, c.code, 'x'.repeat(6.5 * 1024 * 1024))).status, 400);
    assert.equal(seen.length, before);
    assert.equal((await ask(main, c.code, 'HUGE')).status, 413);
    assert.equal(await spent(main, c.id), 0);
  });

  await check('a real tool conversation passes through unchanged', async () => {
    const c = await invite(main, 'tools', 1);
    const messages = [
      { role: 'user', content: 'make a box' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'take_screenshot', input: { a: [1] } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'seen' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] },
    ];
    await (await ask(main, c.code, messages)).text();
    assert.deepEqual(seen.at(-1).body.messages, messages);
  });

  await check('the reply arrives as it is written, and a conversation of megabytes fits the grant', async () => {
    const c = await invite(main, 'stream', 5);
    const began = Date.now();
    const r = await ask(main, c.code, 'SLOW');
    assert.match(r.headers.get('content-type'), /^text\/event-stream/);
    const reader = r.body.getReader();
    const first = await reader.read(), firstAt = Date.now() - began;
    assert.match(Buffer.from(first.value).toString(), /^event: message_start/);
    let rest = ''; for (let n; !(n = await reader.read()).done;) rest += Buffer.from(n.value);
    const all = Date.now() - began;
    assert.ok(firstAt < 1000 && all >= 1400, `first piece after ${firstAt} ms of ${all}`); assert.match(rest, /event: message_stop/);
    const long = Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `${'x'.repeat(14000)}é\n"q"` }] }));
    const big = await ask(main, c.code, long.slice(0, 399));
    assert.equal(big.status, 200); await big.text();
    assert.deepEqual(seen.at(-1).body.messages, long.slice(0, 399));
  });

  await check('the allowance holds against parallel requests', async () => {
    const c = await invite(main, 'parallel', 0.3); // room for one reservation (about $0.19), not two
    const all = await Promise.all(Array.from({ length: 8 }, () => ask(main, c.code, 'SLOW')));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 403, 403, 403, 403, 403, 403, 403]);
    await Promise.all(all.map((r) => r.text()));
  });

  await check('at most two requests at once, and 30 a minute, per code', async () => {
    const c = await invite(main, 'busy', 5);
    const all = await Promise.all(Array.from({ length: 5 }, () => ask(main, c.code, 'SLOW')));
    assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 429, 429, 429]);
    await Promise.all(all.map((r) => r.text()));
    let last; for (let i = 0; i < 26; i++) { last = await ask(main, c.code, null, { messages: [] }); await last.text(); }
    assert.equal(last.status, 429);
  });

  await check('the daily limit covers everyone together', async () => {
    const [a, b, d] = [await invite(small, 'a', 5), await invite(small, 'b', 5), await invite(small, 'd', 5)];
    const all = await Promise.all([a, b, d].map((c) => ask(small, c.code, 'SLOW')));
    const refused = all.filter((r) => r.status === 403);
    assert.equal(refused.length, 1); assert.equal((await errorOf(refused[0])).type, 'shared_daily');
    await Promise.all(all.filter((r) => r.status === 200).map((r) => r.text()));
  });

  await check('hanging up does not avoid the charge', async () => {
    const c = await invite(main, 'hangup', 1);
    const stop = new AbortController();
    const r = await ask(main, c.code, 'SLOW', {}, { signal: stop.signal });
    await r.body.getReader().read(); stop.abort();
    await sleep(2500);
    const cost = await spent(main, c.id);
    assert.ok(cost === 0.01 || cost === 0.19, `charged ${cost}`); // the real cost if it was read to the end, otherwise the whole reservation
    console.log(`   charged $${cost}; upstream hung up on ${hungUp} time(s)`);
  });

  await check('after a hang-up it waits only so long for the cost, then lets Claude go and keeps the reservation', async () => {
    const c = await invite(small, 'stall', 1);
    const stop = new AbortController(), before = hungUp;
    const r = await ask(small, c.code, 'STALL', {}, { signal: stop.signal });
    assert.equal(r.status, 200);
    await r.body.getReader().read(); stop.abort();
    await sleep(1500);
    assert.equal(await spent(small, c.id), 0.19); assert.equal(hungUp, before + 1);
    const again = await ask(small, c.code, 'hi'); await again.text(); assert.equal(again.status, 200); // and its place is free
  });

  await check('a stream that breaks costs its reservation; a refused request costs nothing and leaks nothing', async () => {
    const c = await invite(main, 'cut', 1);
    await (await ask(main, c.code, 'CUT')).text().catch(() => {});
    await sleep(300);
    assert.equal(await spent(main, c.id), 0.19);
    const r = await ask(main, c.code, 'BROKE'); const words = await r.text();
    assert.equal(r.status, 400); assert.ok(!/SECRET|sk-ant/.test(words));
    assert.equal(await spent(main, c.id), 0.19);
  });

  await check('pausing stops everyone at once', async () => {
    const c = await invite(main, 'pause', 1);
    await admin(main, 'pause', { paused: true });
    assert.equal((await errorOf(await ask(main, c.code, 'hi'))).type, 'shared_paused');
    await admin(main, 'pause', { paused: false });
    const r = await ask(main, c.code, 'hi'); await r.text(); assert.equal(r.status, 200);
  });

  await check('only the app\'s site gets browser access', async () => {
    const preflight = (origin) => fetch(`${main.base}/v1/messages`, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,x-stainless-lang' } });
    const good = await preflight(ORIGIN);
    assert.equal(good.headers.get('access-control-allow-origin'), ORIGIN); assert.match(good.headers.get('access-control-allow-headers'), /x-stainless-lang/);
    assert.equal((await preflight('https://evil.test')).headers.get('access-control-allow-origin'), null);
  });

  await check('the invite command works, and nothing private is logged', async () => {
    const run = (...a) => execFileSync('node', [join(dir, 'scripts/invites.mjs'), ...a], { encoding: 'utf8', env: { ...process.env, NABUCAD_ASSISTANT_URL: main.base, NABUCAD_ADMIN_TOKEN: ADMIN } });
    const code = run('create', 'Dana', '1.5').split('\n')[0];
    assert.match(code, /^nabu-/); assert.match(run('list'), /Dana/);
    assert.ok(!main.log.includes(code) && !main.log.includes('make a box'));
  });
  console.log(`${passed} checks passed`);
} catch (err) {
  console.error(err); console.error(started.map((s) => s.log.slice(-1500)).join('\n----\n')); process.exitCode = 1;
} finally { clearTimeout(watchdog); stopAll(); }
