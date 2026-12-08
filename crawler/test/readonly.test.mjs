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

// ---- crawl() against a fake browser: no real browser needed -----------------

function fakeSessionFactory({ links = {}, workerOnGoto = 0, closeOnWorker = true } = {}) {
  const state = { gotos: [], shots: [] };
  const factory = () => ({
    kind: 'fake',
    watches: [],
    async start() {},
    async stop() {},
    assertNoServiceWorkers() { for (const w of this.watches) w.check(); },
    async open(vp, prepare) {
      let current = 'about:blank';
      const context = Object.assign(new EventEmitter(), {
        serviceWorkers: () => [],
        route: async () => {},
        routeWebSocket: async () => {},
        addInitScript: async () => {},
        close: async () => { context.closed = true; },
      });
      this.watches.push(new ServiceWorkerWatch(context));
      if (prepare) await prepare(context);
      const page = Object.assign(new EventEmitter(), {
        async goto(url) {
          state.gotos.push(url);
          if (context.closed) throw new Error('page.goto: Target page, context or browser has been closed');
          current = url;
          if (workerOnGoto && state.gotos.length === workerOnGoto) {
            context.emit('serviceworker', { url: () => 'http://x/sw.js' });
            if (closeOnWorker) throw new Error('page.goto: Target page, context or browser has been closed');
          }
          return { status: () => 200 };
        },
        async waitForLoadState() {},
        async waitForTimeout() {
          if (context.closed) throw new Error('page.waitForTimeout: Target page, context or browser has been closed');
        },
        async evaluate(fn) {
          const src = String(fn);
          if (src.includes('a[href]')) return links[new URL(current).pathname] || [];
          return [];
        },
        async screenshot({ path: file }) {
          const b = Buffer.alloc(32);
          b.writeUInt32BE(1440, 16); b.writeUInt32BE(900, 20);
          fs.writeFileSync(file, b);
          state.shots.push(file);
        },
        url: () => current,
        title: async () => 't',
      });
      return { page, routeTarget: context, cdp: async () => ({ send: async () => {} }), close: async () => {} };
    },
  });
  return { factory, state };
}

async function fakeCrawl(extra, fakeOpts) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-crawl-fake-'));
  const { factory, state } = fakeSessionFactory(fakeOpts);
  try {
    const run = crawl({
      baseUrl: 'http://app.test/', anonymous: true, out: path.join(tmp, 'out'), viewports: ['desktop'],
      sessionFactory: factory, settleMs: 0, loadingWaitMs: 0, ...extra,
    });
    return { run, state, tmp };
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
}

test('service worker watch: a worker during a simulated state stops the run with exit 4', async () => {
  for (const state of ['empty', 'loading']) {
    // Navigation 1 is the default screen; navigation 2 is the simulated state.
    const { run, tmp } = await fakeCrawl({ noLive: true, states: ['default', state] }, { workerOnGoto: 2 });
    try {
      await assert.rejects(run, (e) => e.exitCode === 4 && /service worker/i.test(e.message), `${state}: not exit 4`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
});

test('service worker watch: a worker that closes the context after the last check still ends as exit 4', async () => {
  // The worker shows up while the context is torn down, so the next browser call fails.
  const { run, tmp } = await fakeCrawl({ noLive: true, states: ['default', 'error'] }, { workerOnGoto: 2, closeOnWorker: true });
  try {
    await assert.rejects(run, (e) => e.exitCode === 4);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('crawl: live slug and catch-all URLs attach to the REA route patterns', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-crawl-fake-'));
  const inv = path.join(tmp, 'inv.json');
  const evA = 'ev_' + 'a'.repeat(16); const evB = 'ev_' + 'b'.repeat(16);
  fs.writeFileSync(inv, JSON.stringify({ routes: [
    { path: '/products/[slug]', id: 'r1', evidence_id: evA },
    { path: '/docs/[...rest]', id: 'r2', evidence_id: evB },
  ] }));
  const link = (p) => ({ href: 'http://app.test' + p, text: p, ariaLabel: '', title: '', nav: false });
  const { factory } = fakeSessionFactory({ links: { '/': [link('/products/blue-mug'), link('/products/red-mug'), link('/docs/a/b'), link('/about')] } });
  try {
    const { manifest } = await crawl({
      baseUrl: 'http://app.test/', anonymous: true, out: path.join(tmp, 'out'), viewports: ['desktop'], states: ['default'],
      sessionFactory: factory, settleMs: 0, reaInventory: inv,
    });
    const byPattern = Object.fromEntries(manifest.routes.map((r) => [r.pattern, r]));
    // Slug: both products merge into REA's pattern, first one is the example.
    assert.equal(byPattern['/products/:slug'].example_url, 'http://app.test/products/blue-mug');
    assert.deepEqual(byPattern['/products/:slug'].rea.evidence_ids, [evA]);
    assert.ok(!byPattern['/products/red-mug'], 'slug page split into its own route');
    // Catch-all: the page is its own route but carries the REA evidence.
    assert.deepEqual(byPattern['/docs/a/b'].rea.evidence_ids, [evB]);
    assert.deepEqual(byPattern['/docs/a/b'].rea.route_ids, ['r2']);
    const shot = manifest.screenshots.find((s) => s.route === '/docs/a/b');
    assert.deepEqual(shot.rea_evidence_ids, [evB]);
    // A page no REA route covers stays unassociated.
    assert.deepEqual(byPattern['/about'].rea.evidence_ids, []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
