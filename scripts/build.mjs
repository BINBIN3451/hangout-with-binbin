import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const read = path => readFileSync(path, 'utf8');
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/server', { recursive: true });
mkdirSync('dist/.openai', { recursive: true });
const pages = [
  'const bookingPage = ' + JSON.stringify(read('public/index.html')) + ';',
  'const inboxPage = ' + JSON.stringify(read('public/inbox.html')) + ';'
];
writeFileSync('dist/server/index.js', pages.join('\n') + '\n' + read('server/worker.mjs'));
cpSync('.openai/hosting.json', 'dist/.openai/hosting.json');
cpSync('drizzle', 'dist/drizzle', { recursive: true });
