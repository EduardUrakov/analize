#!/usr/bin/env node
/**
 * Static file server for the fixture stand.
 *
 * The checks work against URLs, so the fixture needs to be served over HTTP
 * rather than opened as file:// — several checks rely on real layout metrics
 * and resource timing.
 *
 * Usage:
 *   node checks/fixture/serve.js
 *   → http://127.0.0.1:8787/layout.html
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8787);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const server = createServer(async (req, res) => {
  // Strip query string and prevent path traversal.
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  const relative = normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(HERE, relative === '/' ? 'layout.html' : relative);

  try {
    const body = await readFile(filePath);
    const type = MIME[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Fixture stand: http://127.0.0.1:${PORT}/`);
  console.log('Pages: layout.html touch.html a11y.html funnel.html');
});