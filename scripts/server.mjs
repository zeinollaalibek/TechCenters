// Сервер для Render (и локального запуска): отдаёт public/ и вызывает api/**/*.js так же, как Vercel Functions.
// Запуск: node scripts/server.mjs (PORT из окружения).
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pub = join(root, 'public');
const PORT = Number(process.env.PORT || 3000);
// Ни один эндпоинт не принимает больше 256 КБ; всё сверх 1 МБ режем до разбора, чтобы не держать в памяти.
const MAX_BODY = 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };
const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
const ADMIN_HEADERS = { 'x-robots-tag': 'noindex, nofollow', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };

// IP клиента. Перед Render стоит Cloudflare: его cf-connecting-ip клиент подделать не может.
// Если его нет, берём крайнюю правую запись X-Forwarded-For (её добавил ближайший прокси), а не первую, которую мог прислать сам клиент.
export function realIp(headers, socketIp) {
  const cf = headers['cf-connecting-ip'] || headers['true-client-ip'];
  if (cf) return String(cf).trim();
  const fwd = String(headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fwd.at(-1) || socketIp || 'unknown';
}

const modules = new Map();
async function handlerFor(pathname, method) {
  const parts = pathname.slice(5).replace(/\/$/, '').split('/');
  if (!parts.every((x) => /^[a-z-]+$/.test(x))) return null;
  const file = join(root, 'api', ...parts) + '.js';
  if (!modules.has(file)) modules.set(file, await import(file).catch(() => null));
  const mod = modules.get(file);
  return mod ? mod[method] || 'method' : null;
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) return null; chunks.push(c); }
  return Buffer.concat(chunks);
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  try {
    if (url.pathname === '/healthz') {
      // ВРЕМЕННО: диагностика заголовков IP на Render, показывает запрашивающему только его собственные заголовки. Убрать после настройки.
      if (url.searchParams.get('debug') === 'ip') { const h = req.headers; res.writeHead(200, { 'content-type': 'application/json', ...BASE_HEADERS }).end(JSON.stringify({ cf: h['cf-connecting-ip'] || null, tci: h['true-client-ip'] || null, xff: h['x-forwarded-for'] || null, xreal: h['x-real-ip'] || null, socket: req.socket.remoteAddress, used: realIp(h, req.socket.remoteAddress) })); return; }
      res.writeHead(200, { 'content-type': 'text/plain', ...BASE_HEADERS }).end('ok'); return;
    }

    if (url.pathname.startsWith('/api/')) {
      const handler = await handlerFor(url.pathname, req.method);
      if (!handler) { res.writeHead(404, BASE_HEADERS).end(); return; }
      if (handler === 'method') { res.writeHead(405, BASE_HEADERS).end(); return; }
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      if (body === null) { res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', ...BASE_HEADERS }).end('{"error":"Слишком большой запрос"}'); return; }
      const headers = { ...req.headers, 'x-forwarded-for': realIp(req.headers, req.socket.remoteAddress), 'x-forwarded-proto': proto };
      const request = new Request(`${proto}://${req.headers.host || 'localhost'}${req.url}`, { method: req.method, headers, body });
      const out = await handler(request);
      const extra = url.pathname.startsWith('/api/admin/') ? ADMIN_HEADERS : {};
      const outHeaders = { ...BASE_HEADERS, ...extra };
      out.headers.forEach((v, k) => { if (k !== 'set-cookie') outHeaders[k] = v; });
      const cookies = out.headers.getSetCookie?.() || [];
      if (cookies.length) outHeaders['set-cookie'] = cookies;
      res.writeHead(out.status, outHeaders);
      if (out.body) {
        req.on('close', () => { if (!res.writableEnded) out.body.cancel().catch(() => {}); });
        for await (const c of out.body) res.write(c);
      }
      res.end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, BASE_HEADERS).end(); return; }
    const admin = /^\/admin\/?$/.test(url.pathname);
    const route = url.pathname === '/' ? 'index.html' : admin ? 'admin/index.html' : decodeURIComponent(url.pathname);
    const file = normalize(join(pub, route));
    if (!file.startsWith(pub + sep)) { res.writeHead(403, BASE_HEADERS).end(); return; }
    const info = await stat(file);
    if (!info.isFile()) { res.writeHead(404, BASE_HEADERS).end(); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600', ...BASE_HEADERS, ...(admin || url.pathname.startsWith('/admin/') ? ADMIN_HEADERS : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(e);
    if (!res.headersSent) res.writeHead(e.code === 'ENOENT' ? 404 : 500, BASE_HEADERS);
    res.end();
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) server.listen(PORT, '0.0.0.0', () => console.log(`listening on :${PORT}`));
