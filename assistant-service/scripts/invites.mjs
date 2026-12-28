/** Manage invite codes. Needs NABUCAD_ADMIN_TOKEN in the environment (the service's ADMIN_TOKEN secret). */
const base = process.env.NABUCAD_ASSISTANT_URL || 'https://5b6946f492afbb87.lamassu-js.com/assistant';
const token = process.env.NABUCAD_ADMIN_TOKEN;
const [command, ...args] = process.argv.slice(2);
const usage = `usage: invites.mjs list
       invites.mjs create <label> [dollars per month, default 2]
       invites.mjs revoke <id>
       invites.mjs pause | resume`;

async function call(method, path, body) {
  const res = await fetch(`${base}/admin/${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error?.message ?? `HTTP ${res.status}`);
  return json;
}
const commands = {
  async list() {
    const r = await call('GET', 'report');
    console.log(`${r.paused ? 'PAUSED. ' : ''}Spent today $${r.todayUsd.toFixed(2)}, this month $${r.monthUsd.toFixed(2)} (UTC)`);
    if (r.codes.length) console.table(r.codes);
  },
  async create(label, dollars = '2') {
    const c = await call('POST', 'create', { label, monthlyUsd: Number(dollars) });
    console.log(`${c.code}\n\nFor ${c.label} (id ${c.id}), $${c.monthlyUsd.toFixed(2)} a month. Copy it now: it can't be shown again.`);
  },
  async revoke(id) { await call('POST', 'revoke', { id }); console.log(`Revoked ${id}.`); },
  async pause() { await call('POST', 'pause', { paused: true }); console.log('Shared access is off.'); },
  async resume() { await call('POST', 'pause', { paused: false }); console.log('Shared access is on.'); },
};
if (!Object.hasOwn(commands, command ?? '') || (['create', 'revoke'].includes(command) && !args[0])) { console.error(usage); process.exit(1); }
if (!token) { console.error('Set NABUCAD_ADMIN_TOKEN first.'); process.exit(1); }
try { await commands[command](...args); } catch (err) { console.error(`Failed: ${err.message}`); process.exit(1); }
