// «Daughters Fund» на Hetzner замість Vercel (з 02.12.2026): лише статика dist/ (дані — в IndexedDB телефона).
// Перед ним Caddy з TLS.
// Збірка: esbuild → server-dist/server.mjs (див. Dockerfile). Повернення на Vercel нічого тут не потребує.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';

const PORT = Number(process.env.PORT ?? 3000);
const DIST = process.env.DIST_DIR ?? join(process.cwd(), 'dist');

// Ті самі заголовки, що у vercel.json (+HSTS).
const SECURITY: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.webp': 'image/webp',
};

function file(req: IncomingMessage, res: ServerResponse, pathname: string) {
  const safe = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let p = join(DIST, safe);
  // SPA: усе, що не файл і без розширення, — index.html (як rewrite у vercel.json).
  if (!p.startsWith(DIST) || !existsSync(p) || statSync(p).isDirectory()) {
    if (extname(safe)) { res.writeHead(404, SECURITY).end(); return; }
    p = join(DIST, 'index.html');
  }
  const isAsset = safe.startsWith('/assets/');
  const noCache = p.endsWith('.html') || p.endsWith('sw.js') || p.endsWith('.webmanifest');
  res.writeHead(200, {
    ...SECURITY,
    'Content-Type': MIME[extname(p)] ?? 'application/octet-stream',
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : noCache ? 'no-cache' : 'public, max-age=3600',
    'Content-Length': String(statSync(p).size),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(p).pipe(res);
}

createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://x');
  if (pathname === '/healthz') { res.writeHead(200).end('ok'); return; }
  try { file(req, res, pathname); } catch (e) {
    console.error(new Date().toISOString(), req.method, pathname, e);
    if (!res.headersSent) res.writeHead(500, SECURITY);
    res.end();
  }
}).listen(PORT, () => console.log(`daughters-fund on :${PORT}`));
