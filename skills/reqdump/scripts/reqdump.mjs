#!/usr/bin/env node
// Skill entry: runs the repo CLI (src/cli.mjs) so the skill directory stays a thin shim.
// Node resolves the real path of this file, so a symlinked/junctioned skill directory works.

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, '..', '..', '..', 'src', 'cli.mjs');
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(result.status ?? 1);
