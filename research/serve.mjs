// Localhost HTTP server for browser research terminal.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {engineSourcePaths} from './engine-source-paths.mjs';

const JS = 'text/javascript; charset=utf-8', HTML = 'text/html; charset=utf-8';
const files = new Map([
  ['/', ['index.html', HTML]], ['/index.html', ['index.html', HTML]], ['/app.mjs', ['app.mjs', JS]],
  ['/integer.mjs', ['integer.mjs', JS]], ['/position-input.mjs', ['position-input.mjs', JS]],
  ...engineSourcePaths.map(p => ['/' + p.slice(9), [p.slice(9), JS]])
]);
const port = Number(process.env.PORT ?? '8787');
if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error(`Invalid PORT: ${process.env.PORT}`);
const HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; connect-src 'none'"
};
const server = createServer(async (req, res) => {
  try {
    let pathname;
    try { pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; } catch { return void res.writeHead(400).end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    const item = files.get(pathname);
    if (!item) return void res.writeHead(404).end();
    const data = await readFile(new URL(item[0], import.meta.url));
    res.writeHead(200, { 'Content-Type': item[1], ...HEADERS }).end(req.method === 'HEAD' ? undefined : data);
  } catch {
    if (!res.headersSent) res.writeHead(500).end();
    else res.end();
  }
});
[server.headersTimeout, server.requestTimeout] = [10000, 15000];
server.listen(port, '127.0.0.1', () => console.log('Research terminal: http://127.0.0.1:' + server.address().port));
