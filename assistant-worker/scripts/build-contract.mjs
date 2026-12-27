/** Writes src/contract.json: the model, system prompt and tools of the app's assistant, which the worker enforces. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));
const out = fileURLToPath(new URL('../src/contract.json', import.meta.url));
const vite = await createServer({ root, configFile: false, logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } });
try {
  const { assistantContract } = await vite.ssrLoadModule('/src/agent.js');
  const contract = assistantContract();
  if (!contract.system || !contract.tools.length || contract.tools.some((t) => !t.name || !t.input_schema)) throw new Error('incomplete contract');
  const text = JSON.stringify(contract);
  if (!existsSync(out) || readFileSync(out, 'utf8') !== text) writeFileSync(out, text); // wrangler dev watches src/: an unneeded write would rebuild for ever
  console.log(`contract: ${contract.model}, ${contract.tools.length} tools, ${contract.system.length} characters of system prompt`);
} finally { await vite.close(); }
