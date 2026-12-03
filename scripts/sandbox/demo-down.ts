#!/usr/bin/env bun
/** `bun run demo:down [--name NAME]`: stop and delete a sandbox started by `bun run demo:up` (default name "demo"). */
import { resolve } from 'node:path';
import { DEMO_DEFAULT_NAME } from '../../src/sandbox/demo-preflight.js';

const i = process.argv.indexOf('--name');
const name = i >= 0 ? process.argv[i + 1] : DEMO_DEFAULT_NAME;
const r = Bun.spawnSync(['bun', 'run', 'scripts/sandbox/down.ts', '--name', name], {
  cwd: resolve(import.meta.dir, '../..'),
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(r.exitCode ?? 1);
