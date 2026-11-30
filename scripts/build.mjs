import { build } from 'esbuild';
import { readFile, writeFile, mkdir, cp, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backendOrigin = process.env.API_BASE || 'https://white-elephant-party-ajk.alexander-j-krupski.chatgpt.site';
if (!/^https:\/\/[a-zA-Z0-9.-]+$/.test(backendOrigin)) throw new Error('API_BASE must be an HTTPS origin.');
const source = path.join(root, 'public');
const docs = path.join(root, 'docs');
const out = path.join(root, 'dist');
await mkdir(docs, { recursive: true });
await mkdir(path.join(out, 'server'), { recursive: true });
await mkdir(path.join(out, '.openai'), { recursive: true });
await cp(source, docs, { recursive: true });
await cp(path.join(root, 'shared/game.mjs'), path.join(docs, 'game.mjs'));
await writeFile(path.join(docs, '.nojekyll'), '');
const index = await readFile(path.join(source, 'index.html'), 'utf8');
const inject = (html, origin) => html.replace('</head>', `<script>window.__API_BASE__=${JSON.stringify(origin)};</script></head>`);
await writeFile(path.join(docs, 'index.html'), inject(index, backendOrigin));

// Embed small static assets in the Worker so the same app runs on either host.
// The GitHub Pages copy talks to the public backend; the Worker copy is same-origin.
const assets = {};
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
async function collect(dir, prefix = '') {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory()) await collect(path.join(dir, item.name), `${prefix}/${item.name}`);
    else {
      const name = `${prefix}/${item.name}`;
      const bytes = await readFile(path.join(dir, item.name));
      assets[name] = { data: bytes.toString('base64'), type: types[path.extname(name)] || 'application/octet-stream' };
    }
  }
}
await collect(source);
assets['/index.html'] = { data: Buffer.from(inject(index, '')).toString('base64'), type: types['.html'] };
assets['/game.mjs'] = { data: (await readFile(path.join(root, 'shared/game.mjs'))).toString('base64'), type: types['.mjs'] };
const wrapper = `import api from './server/worker.mjs';
const assets = ${JSON.stringify(assets)};
export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if(url.pathname.startsWith('/api/')) return api.fetch(request, env, ctx);
  if(request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', {status:405});
  const asset = assets[url.pathname === '/' ? '/index.html' : url.pathname];
  if(!asset) return new Response('Not found', {status:404});
  const headers = {'Content-Type':asset.type,'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-cache','Permissions-Policy':'camera=(), microphone=(), geolocation=()'};
  return new Response(request.method === 'HEAD' ? null : Uint8Array.from(atob(asset.data), c => c.charCodeAt(0)), {headers});
}};`;
await build({ stdin: { contents: wrapper, resolveDir: root, sourcefile: 'worker-entry.mjs', loader: 'js' }, outfile: path.join(out, 'server/index.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: false, legalComments: 'none' });
await cp(path.join(root, '.openai/hosting.json'), path.join(out, '.openai/hosting.json'));
console.log('Built GitHub Pages frontend in docs/ and Cloudflare Worker in dist/server/index.js');
