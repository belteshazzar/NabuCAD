// Deploys the assistant service to lamassu-web, or sets one of its secrets. See README.md.
//
//   LAMASSU_API_KEY=lam_… node assistant-service/deploy.mjs                         build the contract, deploy a new version
//   LAMASSU_API_KEY=lam_… node assistant-service/deploy.mjs secret ANTHROPIC_API_KEY   set a secret, its value read from stdin
//
// LAMASSU_API is the platform's API if it is not https://api.lamassu-js.com.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE = 'assistant';
const FILES = ['assistant.js', 'ledger.js', 'conversation.js', 'pricing.js', 'contract.js'];
const SECRETS = ['ANTHROPIC_API_KEY', 'ADMIN_TOKEN'];
const here = dirname(fileURLToPath(import.meta.url));
const API = (process.env.LAMASSU_API || 'https://api.lamassu-js.com').replace(/\/+$/, '');
const key = process.env.LAMASSU_API_KEY;
if (!key) { console.error('Set LAMASSU_API_KEY to an API key of the account the service belongs to.'); process.exit(2); }

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, out };
}
const must = (r, what) => { if (!r.ok) { console.error(`${what} failed: ${r.status} ${r.out.error ?? ''}${r.out.detail ? `\n${r.out.detail}` : ''}`); process.exit(1); } return r.out; };

const [command, name] = process.argv.slice(2);
if (command === 'secret') {
  if (!SECRETS.includes(name)) { console.error(`Which secret? ${SECRETS.join(', or ')}.`); process.exit(2); }
  if (process.stdin.isTTY) console.error(`Paste the value of ${name}, then Enter and Ctrl-D:`);
  let value = '';
  for await (const chunk of process.stdin) value += chunk;
  value = value.trim();
  if (!value) { console.error('No value given.'); process.exit(2); }
  const { service } = must(await call('PUT', `/v1/services/${SERVICE}/secrets/${encodeURIComponent(name)}`, { value }), `Setting ${name}`);
  console.log(`Set. ${SERVICE} has: ${service.secrets.map((s) => s.name).join(', ')}`);
} else if (command === undefined) {
  // The model, prompt and tools the service enforces are the app's, as they are in this checkout.
  execFileSync('node', [resolve(here, 'scripts/build-contract.mjs')], { stdio: 'inherit' });
  const existing = await call('GET', `/v1/services/${SERVICE}`);
  if (existing.status === 404) must(await call('POST', '/v1/services', { name: SERVICE }), 'Creating the service');
  else must(existing, 'Reading the service');
  const files = Object.fromEntries(FILES.map((f) => [f, readFileSync(resolve(here, f), 'utf8')]));
  const deployed = must(await call('POST', `/v1/services/${SERVICE}/versions`, { files }), 'Deploying');
  // The app calls it from a browser with an invite code and no platform token, so it has to be public.
  const { service } = must(await call('PATCH', `/v1/services/${SERVICE}`, { visibility: 'public' }), 'Making it public');
  console.log(`Deployed version ${deployed.version}: ${service.url}`);
  const wanted = JSON.parse(readFileSync(resolve(here, 'grant.json'), 'utf8'));
  if (JSON.stringify(service.grant) !== JSON.stringify(wanted)) console.log('Its grant is not the one in grant.json: until the platform\'s operator sets that, it cannot reach the Claude API. See README.md.');
  for (const s of SECRETS) if (!service.secrets.some((x) => x.name === s)) console.log(`It has no ${s}: set it with \`node assistant-service/deploy.mjs secret ${s}\`.`);
} else {
  console.error('Usage: deploy.mjs [secret <NAME>]');
  process.exit(2);
}
