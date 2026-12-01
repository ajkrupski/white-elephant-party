import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import { handleApi } from './api.mjs';
import { FileStore } from './file-store.mjs';
import { FileBucket } from './file-bucket.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicRoot = resolve(root, 'public');
const env = { ...process.env, DEVELOPMENT: 'true' };
try {
  const text = await readFile(resolve(root, '.dev.vars'), 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match && !Object.hasOwn(process.env, match[1])) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const usingDefaultKey = !env.HOST_KEY;
env.HOST_KEY ||= 'local-party-host';
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const store = await FileStore.open(resolve(root, '.local', 'rooms.json'));
env.BUCKET = new FileBucket(resolve(root, '.local', 'photos'));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.json': 'application/json; charset=utf-8' };

const server = createServer(async (incoming, outgoing) => {
  try {
    const origin = `http://${incoming.headers.host || `localhost:${port}`}`;
    const url = new URL(incoming.url, origin);
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) if (value != null) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    headers.set('cf-connecting-ip', incoming.socket.remoteAddress || 'local');
    const options = { method: incoming.method, headers };
    if (!['GET', 'HEAD'].includes(incoming.method)) { options.body = incoming; options.duplex = 'half'; }
    const request = new Request(url, options);
    let response = await handleApi(request, { store, env });
    if (!response) {
      if (!['GET', 'HEAD'].includes(incoming.method)) response = new Response('Method not allowed', { status: 405 });
      else {
        const pathname = decodeURIComponent(url.pathname);
        let path = pathname === '/game.mjs' ? resolve(root, 'shared', 'game.mjs') : resolve(publicRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
        if (path !== resolve(root, 'shared', 'game.mjs') && !path.startsWith(publicRoot + sep)) {
          response = new Response('Not found', { status: 404 });
        } else {
          try {
            const file = await stat(path);
            if (!file.isFile()) throw Object.assign(new Error(), { code: 'ENOENT' });
            response = new Response(await readFile(path), { headers: { 'Content-Type': types[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } });
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            response = new Response('Not found', { status: 404 });
          }
        }
      }
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (incoming.method === 'HEAD') outgoing.end();
    else outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Local request error:', error.name);
    if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain' });
    outgoing.end('The local server could not complete the request.');
  }
});

server.listen(port, host, () => {
  console.log(`White Elephant: http://${host}:${port}`);
  if (usingDefaultKey) console.log('Development host key: local-party-host (local preview only).');
  console.log('Game progress is saved in .local/rooms.json.');
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
