import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(path);
    else if (/\.(js|mjs)$/.test(path)) {
      const r = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
      if (r.status) process.exit(r.status);
    }
  }
}
for (const dir of ['src', 'bin', 'test', 'scripts']) walk(dir);
console.log('All JavaScript syntax checks passed (no third-party lint dependencies).');
