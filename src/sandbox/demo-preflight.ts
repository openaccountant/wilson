/**
 * Pure decisions for `bun run demo:up` (scripts/sandbox/demo-up.ts), unit-tested in src/__tests__/demo-up.test.ts.
 * No I/O here: the caller reads the files, the clock and the network, and these say what to do about them.
 */

export const DEMO_MODEL = 'granite4.1:3b';
export const DEMO_MODEL_ID = `ollama:${DEMO_MODEL}`;
export const DEMO_DEFAULT_NAME = 'demo';
/** The warm-up question. Its answer is checked against the seeded rows (NN-09) before the demo is called ready. */
export const WARMUP_QUESTION = 'How much did I spend on dining this month?';
/** How many fresh-session tries the warm-up gets before demo:up gives up (a small local model is not deterministic). */
export const WARMUP_TRIES = 3;

export interface DemoArgs {
  name: string;
  auth: boolean;
  port?: number;
  rebuild: boolean;
}

export function parseDemoArgs(argv: string[]): DemoArgs {
  const known = new Set(['--auth', '--name', '--port', '--rebuild']);
  for (let i = 0; i < argv.length; i++) {
    if (!known.has(argv[i])) throw new Error(`unknown option ${argv[i]} (use --auth, --name NAME, --port N, --rebuild)`);
    if (argv[i] === '--name' || argv[i] === '--port') i++;
  }
  const opt = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`--${n} needs a value`);
    return v;
  };
  const name = opt('name') ?? DEMO_DEFAULT_NAME;
  if (!/^[\w-]+$/.test(name)) throw new Error(`bad --name ${name} (letters, digits, - and _ only)`);
  const portRaw = opt('port');
  const port = portRaw === undefined ? undefined : Number(portRaw);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error(`bad --port ${portRaw}`);
  return { name, auth: argv.includes('--auth'), port, rebuild: argv.includes('--rebuild') };
}

export type Step = { ok: true } | { ok: false; message: string };

/**
 * Ollama must be running and already have the demo model. We never pull it ourselves: the person decides what
 * lands on their disk. `tags` is the parsed GET /api/tags body, or null when Ollama did not answer.
 */
export function ollamaVerdict(tags: unknown, baseUrl: string): Step {
  if (tags === null) {
    return {
      ok: false,
      message:
        `Ollama is not answering at ${baseUrl}.\n` +
        'Start it (open the Ollama app, or run `ollama serve` in another terminal), then rerun `bun run demo:up`.',
    };
  }
  const models = (tags as { models?: { name?: unknown; model?: unknown }[] })?.models;
  const names = Array.isArray(models) ? models.flatMap((m) => [m?.name, m?.model]).filter((n): n is string => typeof n === 'string') : [];
  if (!names.includes(DEMO_MODEL)) {
    return {
      ok: false,
      message:
        `Ollama is running but does not have ${DEMO_MODEL} (the demo's local Chat model, about 2 GB).\n` +
        `Download it with:\n\n  ollama pull ${DEMO_MODEL}\n\nthen rerun \`bun run demo:up\`.`,
    };
  }
  return { ok: true };
}

/**
 * The dashboard UI must be built and newer than its sources. `outputs` are the build outputs' mtimes (null = missing);
 * `newestSource` is the newest mtime under the UI sources.
 */
export function uiBuildNeeded(outputs: (number | null)[], newestSource: number, force: boolean): { build: boolean; why: string } {
  if (force) return { build: true, why: '--rebuild' };
  if (outputs.some((m) => m === null)) return { build: true, why: 'the UI has not been built' };
  const oldest = Math.min(...(outputs as number[]));
  if (newestSource > oldest) return { build: true, why: 'the UI sources changed since the last build' };
  return { build: false, why: 'the UI build is up to date' };
}

/** What an existing sandbox of the same name means. demo:up never clobbers one. */
export function existingSandbox(info: { pid?: number; base?: string } | null, alive: (pid: number) => boolean, name: string): Step {
  if (!info) return { ok: true };
  const down = `bun run demo:down${name === DEMO_DEFAULT_NAME ? '' : ` --name ${name}`}`;
  if (typeof info.pid === 'number' && alive(info.pid)) {
    return { ok: false, message: `A demo sandbox named "${name}" is already running at ${info.base}.\nUse it, or stop it first: ${down}` };
  }
  return { ok: false, message: `A stopped demo sandbox named "${name}" is still on disk.\nRemove it first: ${down}` };
}

/**
 * NN-09 for the warm-up: the answer must state the dining total the seeded rows give (e.g. "$154.32"). A wrong or
 * missing figure means the demo model is not answering from the data, so the demo is not ready.
 */
export function warmupVerdict(answer: string, expectedDining: number): Step {
  const want = expectedDining.toFixed(2);
  const figures = [...answer.matchAll(/\$\s?([\d,]+(?:\.\d{1,2})?)/g)].map((m) => Number(m[1].replace(/,/g, '')).toFixed(2));
  if (figures.includes(want)) return { ok: true };
  return {
    ok: false,
    message: `The warm-up answer does not match the seeded rows (expected $${want} for dining this month).\nAnswer was: ${answer.slice(0, 300)}`,
  };
}

/** The walkthrough (docs/demo-walkthrough.md) with this sandbox's URL in place of the doc's `http://localhost:PORT`. */
export function renderWalkthrough(markdown: string, base: string): string {
  return markdown.replaceAll('http://localhost:PORT', base);
}

/** The sign-in lines printed above the walkthrough. */
export function loginLines(auth: boolean, users: { admin: { username: string; password: string }; viewer: { username: string; password: string } }): string[] {
  if (!auth) return ['Sign-in: none (auth is off). Rerun with --auth to try viewer vs admin.'];
  return [
    `Admin:  ${users.admin.username} / ${users.admin.password}`,
    `Viewer: ${users.viewer.username} / ${users.viewer.password}`,
  ];
}
