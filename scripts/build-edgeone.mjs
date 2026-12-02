import { copyFileSync, mkdirSync, rmSync } from 'node:fs';

const output = new URL('../dist-edgeone/', import.meta.url);
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
copyFileSync(new URL('../public/index.html', import.meta.url), new URL('index.html', output));
