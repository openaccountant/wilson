#!/usr/bin/env bun
/**
 * One command to a demo someone else can walk through: `bun run demo:up [--auth] [--name NAME] [--port N] [--rebuild]`.
 *
 *   1. Refuses if a sandbox of the same name already exists (running or not): it never clobbers one.
 *   2. Checks Ollama is running and already has granite4.1:3b. If not, prints the exact `ollama pull` line and stops;
 *      it never downloads a model itself.
 *   3. Builds the dashboard UI (build + build:hybrid) when the build is missing or older than its sources.
 *   4. Starts a throwaway sandbox (scripts/sandbox/up.ts --seed demo): HOME under /private/tmp, the demo story's
 *      obviously fake rows, the keychain shim; with --auth, the demo-only admin and viewer.
 *   5. Sets the Chat and categorization models to ollama:granite4.1:3b and checks Agent access is on.
 *   6. Asks one warm-up question, checks the answer against the seeded rows (NN-09), and prints the URL, the logins
 *      and the walkthrough (docs/demo-walkthrough.md).
 *
 * Stop and delete it with `bun run demo:down [--name NAME]`. Local models only: no cloud model, no cloud key.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEMO_MODEL_ID,
  WARMUP_QUESTION,
  WARMUP_TRIES,
  existingSandbox,
  loginLines,
  ollamaVerdict,
  parseDemoArgs,
  renderWalkthrough,
  uiBuildNeeded,
  warmupVerdict,
} from '../../src/sandbox/demo-preflight.js';
import { SANDBOX_USERS } from './users.js';

const ROOT = '/private/tmp/claude-501/wilson-sandbox';
const repo = resolve(import.meta.dir, '../..');
const ui = join(repo, 'src/dashboard/ui');

function fail(message: string): never {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}
const step = (s: string) => console.log(`→ ${s}`);

let args: ReturnType<typeof parseDemoArgs>;
try {
  args = parseDemoArgs(process.argv.slice(2));
} catch (e) {
  fail((e as Error).message);
}
const home = join(ROOT, args.name);

// 1. Never clobber a sandbox of the same name.
const infoFile = join(home, 'sandbox.json');
const existing = existsSync(infoFile) ? (JSON.parse(readFileSync(infoFile, 'utf8')) as { pid?: number; base?: string }) : null;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const clash = existingSandbox(existing, alive, args.name);
if (!clash.ok) fail(clash.message);

// 2. Ollama + the demo model, before any slow work.
const ollamaBase = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
step(`Checking Ollama at ${ollamaBase}`);
let tags: unknown = null;
try {
  const r = await fetch(`${ollamaBase}/api/tags`, { signal: AbortSignal.timeout(3000) });
  if (r.ok) tags = await r.json();
} catch { /* not running */ }
const ollama = ollamaVerdict(tags, ollamaBase);
if (!ollama.ok) fail(ollama.message);

// 3. The UI build.
function newestMtime(dir: string): number {
  let newest = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs);
  }
  return newest;
}
const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : null);
const sources = Math.max(
  newestMtime(join(ui, 'src')),
  ...['index.html', 'package.json', 'vite.config.ts', 'vite.hybrid.config.ts', 'vite.prelabel.config.ts'].map((f) => mtime(join(ui, f)) ?? 0),
);
const outputs = ['dist/index.html', 'dist-hybrid/hybrid-chat.js', 'dist-hybrid/prelabel-worker.js'].map((f) => mtime(join(ui, f)));
const build = uiBuildNeeded(outputs, sources, args.rebuild);
if (build.build) {
  if (!existsSync(join(ui, 'node_modules'))) fail(`The UI needs building but its dependencies are missing. Run:\n\n  cd src/dashboard/ui && npm ci --ignore-scripts\n\nthen rerun \`bun run demo:up\`.`);
  step(`Building the dashboard UI (${build.why}); this takes a minute`);
  for (const script of ['build', 'build:hybrid']) {
    const r = Bun.spawnSync(['npm', 'run', script], { cwd: ui, stdout: 'inherit', stderr: 'inherit' });
    if (r.exitCode !== 0) fail(`npm run ${script} failed in src/dashboard/ui (exit ${r.exitCode}).`);
  }
} else {
  step(`UI: ${build.why}`);
}

// 4. The sandbox, seeded with the demo story.
step(`Starting sandbox "${args.name}" with the demo seed`);
const upArgs = ['--seed', 'demo', '--name', args.name, ...(args.auth ? ['--auth'] : []), ...(args.port ? ['--port', String(args.port)] : [])];
const up = Bun.spawnSync(['bun', 'run', 'scripts/sandbox/up.ts', ...upArgs], { cwd: repo, stdout: 'pipe', stderr: 'pipe' });
if (up.exitCode !== 0) fail(`sandbox:up failed:\n${up.stdout.toString()}${up.stderr.toString()}`);
const info = JSON.parse(up.stdout.toString().slice(up.stdout.toString().indexOf('{'))) as { base: string; log: string };
const base = info.base;

const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: base };
const stopAndFail = (message: string): never => {
  Bun.spawnSync(['bun', 'run', 'scripts/sandbox/down.ts', '--name', args.name], { cwd: repo, stdout: 'ignore', stderr: 'ignore' });
  fail(`${message}\n(The sandbox was stopped and removed. Dashboard log was ${info.log}.)`);
};
if (args.auth) {
  const r = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username: SANDBOX_USERS.admin.username, password: SANDBOX_USERS.admin.password }),
  });
  if (!r.ok) stopAndFail(`Could not sign in as ${SANDBOX_USERS.admin.username} (HTTP ${r.status}).`);
  headers.Authorization = `Bearer ${((await r.json()) as { token: string }).token}`;
}

// 5. Local models only, and Agent access on.
step(`Setting Chat and categorization to ${DEMO_MODEL_ID}`);
for (const task of ['chat', 'categorization']) {
  const r = await fetch(`${base}/api/models`, { method: 'POST', headers, body: JSON.stringify({ task, model: DEMO_MODEL_ID }) });
  if (!r.ok) stopAndFail(`Could not set the ${task} model (HTTP ${r.status}): ${await r.text()}`);
}
const access = (await (await fetch(`${base}/api/chat/access`, { headers })).json()) as { agentAccess?: boolean };
// A fresh profile starts with access on. Turning it on needs a person in the browser (the switch's browser proof),
// so if it is ever off here, stop rather than work around that.
if (access.agentAccess !== true) stopAndFail('Agent access is off in the new sandbox, so Chat cannot answer. Turn it on in Settings → Agent access.');

// 6. Warm the model with one question and check the answer against the rows. A small local model is not
// deterministic, so a wrong answer is shown and the question asked again in a fresh session, up to WARMUP_TRIES times.
step(`Warming up Chat with "${WARMUP_QUESTION}" (about 30 s the first time)`);
const budgets = (await (await fetch(`${base}/api/budgets`, { headers })).json()) as { category: string; actual: number }[];
const dining = budgets.find((b) => b.category === 'Dining')?.actual ?? 0;
for (let attempt = 1; ; attempt++) {
  const t0 = Date.now();
  const chat = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: WARMUP_QUESTION, newSession: true }),
    signal: AbortSignal.timeout(240_000),
  }).catch((e: Error) => stopAndFail(`The warm-up question did not finish: ${e.message}`));
  const reply = (await chat.json()) as { answer?: string; failed?: boolean };
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (!chat.ok || reply.failed || !reply.answer) stopAndFail(`Chat could not answer the warm-up question (HTTP ${chat.status}): ${reply.answer ?? ''}`);
  const warm = warmupVerdict(reply.answer!, dining);
  if (warm.ok) {
    console.log(`  Chat answered in ${secs} s: ${reply.answer!.replace(/\*/g, '')}`);
    break;
  }
  if (attempt >= WARMUP_TRIES) stopAndFail(`${warm.message}\n(${WARMUP_TRIES} tries, none matched.)`);
  console.log(`  Try ${attempt} did not match the rows, asking again in a new chat. ${warm.message.split('\n')[1]}`);
}

const walkthrough = renderWalkthrough(readFileSync(join(repo, 'docs/demo-walkthrough.md'), 'utf8'), base);
console.log(`
✓ Demo ready: ${base}

${loginLines(args.auth, SANDBOX_USERS).join('\n')}
Stop and delete it: bun run demo:down${args.name === 'demo' ? '' : ` --name ${args.name}`}

${walkthrough}`);
process.exit(0);
