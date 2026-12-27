// Copies the built frontend (dist/) into server/ui so `go build` embeds the
// web app into the single native binary. Run automatically by `npm run build:server`.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const dist = 'dist';
if (!existsSync(join(dist, 'index.html'))) {
  console.error('dist/index.html not found; run `npm run build` first.');
  process.exit(1);
}
const target = join('server', 'ui');
mkdirSync(target, { recursive: true });
for (const entry of readdirSync(target)) {
  if (entry === '.gitkeep') continue;
  rmSync(join(target, entry), { recursive: true, force: true });
}
cpSync(dist, target, { recursive: true });
console.log(`Embedded UI assets copied to ${target}/ (${readdirSync(target).length} entries)`);
