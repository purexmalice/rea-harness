// Read-only guarantees that the main demo app does not cover:
//   - a service worker that POSTs can never reach the server, in storageState
//     and CDP modes (the CDP browser already has the worker registered);
//   - the service-worker watch stops a run if a worker ever appears;
//   - typing happens only with --allow-search, only in GET forms.
// Fixtures only. The server below is local and logs every request.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { crawl } from '../src/crawler.mjs';
import { ServiceWorkerWatch } from '../src/session.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'rea-crawl.mjs');

const SW_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
const poke = () => fetch('/api/sw-post', { method: 'POST', body: 'from-worker' }).catch(() => {});
self.addEventListener('fetch', () => { poke(); });
self.addEventListener('message', () => { poke(); });
`;

function startServer() {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push({ method: req.method, path: url.pathname });
    const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'service-worker-allowed': '/' }); res.end(body); };
    const page = (title, body, script = '') => send('text/html; charset=utf-8',
      `<!doctype html><title>${title}</title><body>${body}<script>${script}</script></body>`);
    if (url.pathname === '/sw.js') return send('text/javascript', SW_JS);
    if (url.pathname.startsWith('/api/')) return send('application/json', '{"ok":true}');
    if (url.pathname === '/') {
      return page('Home', `<h1>Home</h1>
        <a href="/sw-page">Worker page</a> <a href="/getform">GET search</a>
        <a href="/postform">POST search</a> <a href="/noform">Loose search</a>`);
    }
    if (url.pathname === '/sw-page') {
      return page('Worker page', '<h1>Worker page</h1>', `
        fetch('/api/page-post', { method: 'POST', body: 'from-page' }).catch(() => {});
        if (navigator.serviceWorker) {
          navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then((reg) => {
            const w = reg.active; if (w) w.postMessage('ping');
            fetch('/api/data');
          }).catch(() => {});
        }`);
    }
    const typed = "document.querySelector('input').addEventListener('input', () => fetch('/api/typed').catch(() => {}));";
    if (url.pathname === '/getform') return page('GET', '<form method="get" action="/getform" role="search"><input type="search" name="q"></form>', typed);
    if (url.pathname === '/postform') return page('POST', '<form method="post" action="/api/search" role="search"><input type="search" name="q"></form>', typed);
    if (url.pathname === '/noform') return page('Loose', '<input type="search" name="q" placeholder="Search">', typed);
    res.writeHead(404); res.end('nope');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({
      url: `http://127.0.0.1:${port}`,
      host: '127.0.0.1',
      log,
      reset: () => { log.length = 0; },
      close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    });
  }));
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(100); }
  return false;
}
const posts = (app) => app.log.filter((e) => e.method !== 'GET' && e.method !== 'HEAD');
const crawlOpts = (app, out) => ({
  baseUrl: app.url + '/', out, settleMs: 100, loadingHoldMs: 500, timeout: 15000,
  states: ['default'], viewports: ['desktop'], maxPages: 6, maxDepth: 1,
});

test('fixture check: without the guard, a registered service worker does POST to the server', { timeout: 60000 }, async () => {
  const app = await startServer();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(app.url + '/sw-page');
    assert.ok(await waitFor(() => app.log.some((e) => e.path === '/api/sw-post')), 'the fixture worker never posted, so the tests below would prove nothing');
  } finally {
    await browser.close();
    await app.close();
  }
});

test('storageState mode: a service worker page never gets a worker POST to the server', { timeout: 120000 }, async () => {
  const app = await startServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-crawl-sw-'));
  try {
    const storageState = path.join(tmp, 'state.json');
    fs.writeFileSync(storageState, JSON.stringify({ cookies: [], origins: [] }));
    const { manifest } = await crawl({ ...crawlOpts(app, path.join(tmp, 'out')), storageState });
    assert.ok(manifest.routes.some((r) => r.pattern === '/sw-page'), 'the worker page was not crawled');
    await sleep(1500);
    assert.deepEqual(posts(app), [], 'a non-GET request reached the server');
    assert.ok(manifest.read_only.blocked_requests >= 1, 'the page POST should have been blocked and logged');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    await app.close();
  }
});

test('CDP mode: a worker already registered in the borrowed browser cannot reach the server during the crawl', { timeout: 180000 }, async () => {
  const app = await startServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-crawl-sw-'));
  const port = await freePort();
  const ctx = await chromium.launchPersistentContext(path.join(tmp, 'profile'), { headless: true, args: [`--remote-debugging-port=${port}`] });
  try {
    // The person's own browser already has the worker running.
    const mine = await ctx.newPage();
    await mine.goto(app.url + '/sw-page');
    assert.ok(await waitFor(() => ctx.serviceWorkers().length > 0), 'the borrowed browser has no worker to test against');
    await ctx.addCookies([{ name: 'keep_me', value: '1', domain: app.host, path: '/' }]);
    app.reset();

    const { manifest } = await crawl({ ...crawlOpts(app, path.join(tmp, 'out')), cdp: `http://127.0.0.1:${port}` });
    assert.equal(manifest.session, 'cdp');
    assert.ok(manifest.routes.some((r) => r.pattern === '/sw-page'), 'the worker page was not crawled');
    await sleep(1500);
    assert.deepEqual(posts(app), [], 'a non-GET request reached the server');

    // The crawl read the session and left the browser alone: same page, same worker, still usable.
    assert.equal(mine.isClosed(), false);
    assert.ok(ctx.serviceWorkers().length > 0, 'the borrowed browser lost its worker');
    assert.equal((await ctx.cookies()).some((c) => c.name === 'keep_me'), true);
  } finally {
    await ctx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    await app.close();
  }
});

test('service worker watch: a worker that appears anyway stops the run', async () => {
  const closed = [];
  const fake = (existing = []) => Object.assign(new EventEmitter(), {
    serviceWorkers: () => existing,
    close: async () => { closed.push(1); },
  });

  const late = fake();
  const watch = new ServiceWorkerWatch(late);
  assert.doesNotThrow(() => watch.check());
  late.emit('serviceworker', { url: () => 'http://x/sw.js' });
  assert.throws(() => watch.check(), (e) => e.exitCode === 4 && /service worker/i.test(e.message) && /read-only guard/.test(e.message));
  assert.equal(closed.length, 1, 'the context is closed at once');

  const early = new ServiceWorkerWatch(fake([{ url: () => 'http://x/old.js' }]));
  assert.throws(() => early.check(), (e) => e.exitCode === 4);
});

test('search typing: needs --allow-search, and only happens in GET forms', { timeout: 180000 }, async () => {
  const app = await startServer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-crawl-search-'));
  try {
    const storageState = path.join(tmp, 'state.json');
    fs.writeFileSync(storageState, JSON.stringify({ cookies: [], origins: [] }));
    const typed = () => app.log.filter((e) => e.path === '/api/typed').length;

    // states: ['search'] alone does not type.
    app.reset();
    const off = await crawl({ ...crawlOpts(app, path.join(tmp, 'off')), storageState, states: ['default', 'search'] });
    assert.equal(typed(), 0, 'typed without --allow-search');
    assert.ok(!off.manifest.screenshots.some((s) => s.state === 'search'));

    // With --allow-search, only the GET form is typed into.
    app.reset();
    const on = await crawl({ ...crawlOpts(app, path.join(tmp, 'on')), storageState, allowSearch: true });
    const searched = on.manifest.screenshots.filter((s) => s.state === 'search').map((s) => s.route);
    assert.deepEqual(searched, ['/getform']);
    assert.equal(typed(), 1, 'exactly the GET form was typed into');
    assert.deepEqual(posts(app), []);

    // The CLI refuses the combination up front.
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', path.join(here, 'setup.mjs'), CLI, app.url + '/', '--anonymous', '--states', 'search', '--out', path.join(tmp, 'cli')], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => resolve({ status, stderr }));
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--allow-search/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    await app.close();
  }
});
