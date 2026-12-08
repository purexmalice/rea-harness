import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startDemoApp, COOKIE } from './fixtures/demo-app.mjs';
import { crawl } from '../src/crawler.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'rea-crawl.mjs');
const INVENTORY = path.join(here, 'fixtures', 'rea-inventory.json');
// Async on purpose: the demo app lives in this process, so a blocking spawn would freeze it.
function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', path.join(here, 'setup.mjs'), CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

let app;
let tmp;
let storageState;
let emptyState;

const readJsonl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const clicks = (log) => log.filter((e) => e.url.startsWith('/api/click-log')).map((e) => new URL(e.url, 'http://x').searchParams.get('btn'));
const base = () => ({ baseUrl: app.url + '/', settleMs: 100, loadingHoldMs: 2500, timeout: 15000 });

before(async () => {
  app = await startDemoApp();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-crawl-test-'));
  storageState = path.join(tmp, 'signed-in.json');
  fs.writeFileSync(storageState, JSON.stringify({
    cookies: [{ name: 'demo_session', value: 'ok', domain: app.host, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  }));
  emptyState = path.join(tmp, 'signed-out.json');
  fs.writeFileSync(emptyState, JSON.stringify({ cookies: [], origins: [] }));
});

after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Run 1: the standard crawl. Search and button exploring are off.

test('standard crawl: every route is captured at both widths, the manifest is right, nothing mutating reached the server', { timeout: 420000 }, async () => {
  app.reset();
  const out = path.join(tmp, 'run1');
  const { manifest } = await crawl({ ...base(), out, storageState, reaInventory: INVENTORY });
  const serverLog = [...app.log];

  // -- coverage
  const patterns = manifest.routes.map((r) => r.pattern).sort();
  for (const p of ['/', '/products', '/products/:id', '/orders', '/orders/:orderId', '/settings', '/broken', '/reports', '/reports/:reportId']) {
    assert.ok(patterns.includes(p), `route ${p} missing from ${patterns.join(', ')}`);
  }
  assert.ok(!patterns.includes('/_next/data/build'), 'system routes are skipped by default');
  assert.ok(!patterns.includes('/logout') && !patterns.includes('/account/delete'), 'destructive links are never routes');

  const defaults = manifest.screenshots.filter((s) => s.state === 'default');
  for (const p of ['/', '/products', '/products/:id', '/orders', '/orders/:orderId', '/settings', '/broken', '/reports']) {
    for (const vp of ['desktop', 'phone']) {
      const hit = defaults.find((s) => s.route === p && s.viewport.name === vp);
      assert.ok(hit, `no ${vp} default screenshot for ${p}`);
      assert.ok(fs.statSync(path.join(out, hit.file)).size > 1000, `${hit.file} is empty`);
    }
  }
  const desk = defaults.find((s) => s.route === '/' && s.viewport.name === 'desktop');
  const phone = defaults.find((s) => s.route === '/' && s.viewport.name === 'phone');
  assert.deepEqual(desk.viewport, { name: 'desktop', width: 1440, height: 900, device_scale_factor: 1 });
  assert.deepEqual(phone.viewport, { name: 'phone', width: 390, height: 844, device_scale_factor: 3 });
  assert.equal(desk.pixels.width, 1440);
  assert.equal(phone.pixels.width, 390 * 3);
  const tall = defaults.find((s) => s.route === '/products' && s.viewport.name === 'desktop');
  assert.ok(tall.pixels.height > 1200, 'full page, not just the viewport');
  assert.equal(defaults.find((s) => s.route === '/broken').http_status, 500);

  // -- manifest entries tie shot, route, viewport, state, time and evidence
  for (const s of manifest.screenshots) {
    assert.ok(s.file && s.route && s.viewport && s.state && s.captured_at && s.url, JSON.stringify(s));
    assert.ok(!Number.isNaN(Date.parse(s.captured_at)));
    assert.ok(fs.existsSync(path.join(out, s.file)));
  }
  const parentEvidence = manifest.rea.inventory_evidence_ids[0];
  assert.match(parentEvidence, /^ev_[0-9a-f]{64}$/);
  const orders = manifest.screenshots.find((s) => s.route === '/orders/:orderId' && s.state === 'default');
  assert.ok(orders.rea_evidence_ids.includes(parentEvidence));
  assert.match(orders.rea_route_ids[0], /^jsr:/);
  assert.ok(orders.url.endsWith('/orders/101') || orders.url.endsWith('/orders/102'), 'a live example fills the REA pattern');
  assert.deepEqual(manifest.screenshots.find((s) => s.route === '/settings').rea_evidence_ids, [], 'no evidence for routes REA did not list');
  const reports = manifest.routes.find((r) => r.pattern === '/reports');
  assert.deepEqual(reports.sources, ['rea']);
  assert.equal(manifest.routes.find((r) => r.pattern === '/settings').sources.includes('live'), true);

  // -- states
  const has = (route, state, vp, variant) => manifest.screenshots.some((s) => s.route === route && s.state === state && s.viewport.name === vp && (variant === undefined || s.variant === variant));
  for (const vp of ['desktop', 'phone']) {
    assert.ok(has('/', 'modal', vp), `modal state at ${vp}`);
    assert.ok(has('/', 'empty', vp), `empty state at ${vp}`);
    assert.ok(has('/', 'loading', vp), `loading state at ${vp}`);
    assert.ok(has('/', 'error', vp, 'api'), `api error state at ${vp}`);
    assert.ok(has('/products/:id', 'error', vp, 'bad-id'), `bad id at ${vp}`);
    assert.ok(has('/reports/:reportId', 'error', vp, 'bad-id'), `bad id for a route known only from REA at ${vp}`);
    assert.ok(has('/__crawler-not-found__', 'error', vp, 'not-found'), `site-wide not found at ${vp}`);
  }
  const settings = manifest.routes.find((r) => r.pattern === '/settings');
  assert.ok(settings.skipped_states.some((n) => n.state === 'empty'), 'a page with no data calls says why it has no empty state');
  assert.ok(!manifest.screenshots.some((s) => s.state === 'search'));

  // -- files
  assert.ok(fs.existsSync(path.join(out, 'index.html')));
  const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.ok(html.includes(parentEvidence));
  assert.ok(html.includes('shots/home__desktop__default.png'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')).screenshots.length, manifest.screenshots.length);

  // -- read only: the server never saw a mutating request, a sign-in post, or a state-changing GET
  const mutating = serverLog.filter((e) => MUTATING.has(e.method));
  assert.deepEqual(mutating, [], 'the server received a non-GET request');
  assert.ok(!serverLog.some((e) => e.url === '/logout' || e.url.startsWith('/account/delete')), 'followed a destructive link');
  assert.ok(serverLog.length > 20, 'the server did see the crawl');

  // -- read only: the page tried to POST by itself, and those were blocked and logged
  const skipped = readJsonl(path.join(out, 'skipped.jsonl'));
  const blocked = skipped.filter((e) => e.type === 'blocked-request');
  assert.ok(blocked.length >= 2, `expected blocked requests, got ${blocked.length}`);
  assert.equal(manifest.read_only.blocked_requests, blocked.length);
  assert.ok(blocked.every((e) => e.method !== 'GET' && e.method !== 'HEAD'));
  assert.ok(blocked.some((e) => e.method === 'POST' && e.url.endsWith('/api/track')), 'on-load fetch POST blocked');
  assert.ok(blocked.some((e) => e.url.endsWith('/api/beacon')), 'sendBeacon blocked');
  assert.ok(blocked.every((e) => e.route && e.viewport && e.state), 'each block says where it happened');

  // -- read only: deny-listed buttons were never clicked
  const seen = clicks(serverLog);
  for (const never of ['delete', 'send', 'save', 'pay', 'mystery', 'typed', 'typed-note', 'markread']) {
    assert.ok(!seen.includes(never), `"${never}" was clicked or typed into`);
  }
  assert.ok(seen.includes('open'), 'the modal opener was clicked, so the checks above mean something');
  const denied = skipped.filter((e) => e.type === 'skipped-action' && e.reason === 'deny-list').map((e) => e.label);
  for (const label of ['Delete', 'Send message', 'Send', 'Save changes', 'Pay now', 'Archive this']) {
    assert.ok(denied.some((d) => d === label || d === '\u22EF'), `skipped.jsonl should list ${label}`);
  }
  const links = skipped.filter((e) => e.type === 'skipped-link').map((e) => e.href);
  assert.ok(links.includes('/logout') && links.includes('/account/delete'));

  // -- never signed in
  assert.ok(!serverLog.some((e) => e.url === '/signin'));
});

// ---------------------------------------------------------------------------
// Run 2: the loosest settings. Buttons without a hint get clicked, search is on.

test('loose settings: a non-denied button is clicked, its POST is blocked, deny-listed ones still are not, search stays GET', { timeout: 420000 }, async () => {
  app.reset();
  const out = path.join(tmp, 'run2');
  const { manifest } = await crawl({
    ...base(), out, storageState, exploreButtons: true, allowSearch: true, maxPages: 4, maxDepth: 1,
    states: ['default', 'modal', 'search'], viewports: ['desktop'],
  });
  const serverLog = [...app.log];
  const skipped = readJsonl(path.join(out, 'skipped.jsonl'));

  const seen = clicks(serverLog);
  assert.ok(seen.includes('markread'), 'explore mode clicked the unhinted button');
  for (const never of ['delete', 'send', 'save', 'pay', 'mystery']) assert.ok(!seen.includes(never), `"${never}" was clicked`);

  // the click happened, its POST left the page, and the network layer stopped it
  assert.ok(skipped.some((e) => e.type === 'blocked-request' && e.url.endsWith('/api/mark-read')), 'POST from the click was logged as blocked');
  assert.deepEqual(serverLog.filter((e) => MUTATING.has(e.method)), []);
  assert.ok(!serverLog.some((e) => e.url === '/api/mark-read'));

  // search: typed once, GET only
  assert.ok(manifest.screenshots.some((s) => s.state === 'search' && s.route === '/products'), 'search captured');
  assert.ok(serverLog.some((e) => e.method === 'GET' && e.url.startsWith('/products?q=test')), 'search went out as a GET');
  assert.ok(seen.includes('typed'));
  assert.ok(!seen.includes('typed-note'), 'only the search box is typed into');
});

// ---------------------------------------------------------------------------

test('dry run with --no-live: lists routes, opens no browser, sends no request, writes nothing', async () => {
  app.reset();
  const out = path.join(tmp, 'dry');
  const r = await runCli([app.url + '/', '--dry-run', '--no-live', '--anonymous', '--rea-inventory', INVENTORY, '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.equal(plan.dry_run, true);
  const names = plan.routes.map((x) => x.pattern);
  assert.ok(names.includes('/reports') && names.includes('/orders/:orderId'));
  assert.equal(app.log.length, 0, 'a no-live dry run must not touch the app');
  assert.ok(!fs.existsSync(out), 'a dry run writes nothing');
});

test('dry run with live discovery: GET only, lists routes and what it would not click, writes nothing', async () => {
  app.reset();
  const out = path.join(tmp, 'dry2');
  const r = await runCli([app.url + '/', '--dry-run', '--storage-state', storageState, '--max-depth', '1', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.ok(plan.routes.some((x) => x.pattern === '/products'));
  assert.ok(plan.would_not_do.some((e) => e.type === 'skipped-link' && e.href === '/logout'));
  assert.ok(plan.would_not_do.some((e) => e.type === 'skipped-action' && e.label === 'Delete'));
  assert.deepEqual(app.log.filter((e) => MUTATING.has(e.method)), []);
  assert.ok(!fs.existsSync(out));
});

test('a session that is not signed in stops with exit code 3 and signs nothing in', async () => {
  app.reset();
  const r = await runCli([app.url + '/', '--storage-state', emptyState, '--out', path.join(tmp, 'nosession')]);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /not signed in/);
  assert.ok(!app.log.some((e) => e.method !== 'GET'), 'it must not submit the sign-in form');
});

test('no session flags: refuses to run (exit code 2)', async () => {
  const r = await runCli([app.url + '/', '--out', path.join(tmp, 'nothing')]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /never signs in/i);
});

// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

test('CDP session: borrows a browser that is already signed in, stays read only, leaves the browser running', { timeout: 240000 }, async () => {
  app.reset();
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(tmp, 'profile-'));
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, args: [`--remote-debugging-port=${port}`] });
  try {
    await ctx.addCookies([{ name: 'demo_session', value: 'ok', domain: app.host, path: '/' }]);
    const out = path.join(tmp, 'cdp');
    const { manifest } = await crawl({
      ...base(), out, cdp: `http://127.0.0.1:${port}`, maxPages: 3, maxDepth: 1,
      states: ['default', 'modal', 'error'], viewports: ['desktop', 'phone'],
    });
    assert.equal(manifest.session, 'cdp');
    const phone = manifest.screenshots.find((s) => s.viewport.name === 'phone' && s.state === 'default');
    assert.equal(phone.pixels.width, 390 * 3);
    assert.ok(manifest.screenshots.some((s) => s.state === 'modal'));
    assert.deepEqual(app.log.filter((e) => MUTATING.has(e.method)), []);
    assert.ok(manifest.read_only.blocked_requests >= 1);
    // the borrowed browser is still alive
    const page = await ctx.newPage();
    await page.goto('about:blank');
    await page.close();
  } finally {
    await ctx.close();
  }
});
