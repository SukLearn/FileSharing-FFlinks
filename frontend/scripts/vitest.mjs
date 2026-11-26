// Runs Vitest from the canonical (correctly cased) project path.
// On Windows a lower-case drive letter in the working directory (common in
// VS Code terminals) makes Vitest load two copies of itself and fail with
// "Cannot read properties of undefined (reading 'config')". Spawning Vitest
// in a child process with a canonical cwd and entry path avoids that.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';

const root = realpathSync.native(process.cwd()).replace(/^[a-z]:/, (d) => d.toUpperCase());
const entry = join(root, 'node_modules', 'vitest', 'vitest.mjs');
const result = spawnSync(process.execPath, [entry, 'run', ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
process.exit(result.status ?? 1);
