// Runs the app on your own computer. Voroa does not use this file.
import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const here = name => fileURLToPath(new URL(name, import.meta.url));
if (!existsSync(here('keys.txt'))) writeFileSync(here('keys.txt'),
  '# Paste your key after the = sign, save, then start the app again.\r\nYOUTUBE_API_KEY=\r\n');
process.loadEnvFile(here('keys.txt'));
process.env.NODE_ENV = 'development';
process.env.SITE_URL ||= 'http://localhost:3000';

const { createApp, setup } = await import('./server.js');
const db = new PGlite(here('local-data'));   // a small database kept in this folder
await setup(db);
createApp(db).listen(3000, '127.0.0.1', () =>
  console.log('\nOpen http://localhost:3000 in your browser. Close this window to stop.\n'));
