import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequest } from './api.js';
import { makeStore } from './store.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/admin': ['admin.html', 'text/html; charset=utf-8'],
  '/admin.html': ['admin.html', 'text/html; charset=utf-8'],
  '/upi-qr.png': ['upi-qr.png', 'image/png'],
};
const env = { ...process.env };
if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) env.RL = makeStore(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN);
else console.warn('UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are missing: the site will show a setup message.');

const readBody = req => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > 1e6) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

http.createServer(async (req, res) => {
  try {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const url = new URL(req.url, `${proto}://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

    if (url.pathname.startsWith('/api/')) {
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const request = new Request(url, { method: req.method, headers, body });
      const params = { path: url.pathname.slice(5).split('/').filter(Boolean) };
      const out = await onRequest({ request, env, params });
      const h = {};
      out.headers.forEach((v, k) => { if (k !== 'set-cookie') h[k] = v; });
      const sc = out.headers.getSetCookie ? out.headers.getSetCookie() : [];
      if (sc.length) h['Set-Cookie'] = sc;
      res.writeHead(out.status, h);
      return res.end(Buffer.from(await out.arrayBuffer()));
    }

    if (url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: ${proto}://${req.headers.host}/sitemap.xml\n`); }
    if (url.pathname === '/sitemap.xml') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${proto}://${req.headers.host}/</loc></url></urlset>`); }
    const page = PAGES[url.pathname];
    if (page && req.method === 'GET') {
      const data = fs.readFileSync(path.join(dir, page[0]));
      res.writeHead(200, { 'Content-Type': page[1], 'Cache-Control': page[0].endsWith('.png') ? 'public, max-age=86400' : 'no-cache' });
      return res.end(data);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Something went wrong. Please try again.' }));
  }
}).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('AI Rizzy is running'));

process.on('unhandledRejection', e => console.error('unhandled', e));
