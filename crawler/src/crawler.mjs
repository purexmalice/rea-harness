import fs from 'node:fs';
import path from 'node:path';
import { Guard, SkipLog } from './guard.mjs';
import { createSession, VIEWPORTS } from './session.mjs';
import { denyElement, denyPath } from './deny.mjs';
import {
  normalizePath, routeKey, hasParams, fillMissing, slugForRoute, parseInventory, bestPattern, isCatchAll,
} from './routes.mjs';
import {
  gotoSafely, scrollThrough, hasSignInForm, readLinks, readButtons, decideButton, dialogVisible,
  readDialogButtons, findSearchBox, typeSearch,
} from './probe.mjs';
import { emptyInterceptor, errorInterceptor, loadingInterceptor, throttle } from './states.mjs';
import { writeReports } from './report.mjs';

export const TOOL = { name: 'rea-harness-crawler', version: '0.1.0' };
export const ALL_STATES = ['default', 'empty', 'error', 'loading', 'modal'];

export class CrawlError extends Error {
  constructor(message, code = 1) { super(message); this.exitCode = code; }
}

const NOT_FOUND_PATH = '/__crawler-not-found__';

function pngSize(file) {
  const b = fs.readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

export const DEFAULTS = {
  maxPages: 25,
  maxDepth: 2,
  viewports: ['desktop', 'phone'],
  states: ALL_STATES,
  allowSearch: false,
  searchTerm: 'test',
  exploreButtons: false,
  maxClicksPerPage: 5,
  websockets: 'drop-sends',
  includeSystem: false,
  keepQuery: false,
  dryRun: false,
  noLive: false,
  timeout: 20000,
  settleMs: 300,
  loadingHoldMs: 4000,
  loadingWaitMs: 500,
  headed: false,
  overwrite: false,
  allowOrigins: [],
};

export async function crawl(userOpts, say = () => {}) {
  const opts = { ...DEFAULTS, ...userOpts };
  let base;
  try { base = new URL(opts.baseUrl); } catch { throw new CrawlError(`Not a valid base URL: ${opts.baseUrl}`, 2); }
  if (!/^https?:$/.test(base.protocol)) throw new CrawlError('The base URL must be http or https.', 2);
  const origin = base.origin;
  const vpNames = opts.viewports;
  for (const v of vpNames) if (!VIEWPORTS[v]) throw new CrawlError(`Unknown viewport "${v}". Use desktop and/or phone.`, 2);
  // Typing into a search box only ever happens with --allow-search, however the states were given.
  const stateList = opts.states.filter((s) => s !== 'search' || opts.allowSearch);
  if (opts.allowSearch && !stateList.includes('search')) stateList.push('search');
  if (!stateList.includes('default')) stateList.unshift('default');

  if (!opts.cdp && !opts.storageState && !opts.anonymous && !(opts.noLive && opts.dryRun)) {
    throw new CrawlError('No session given. Pass --storage-state FILE or --cdp URL for a signed-in browser, or --anonymous for a public site. The crawler never signs in by itself.', 2);
  }
  if (opts.storageState && !fs.existsSync(opts.storageState)) throw new CrawlError(`storageState file not found: ${opts.storageState}`, 2);

  const outDir = opts.dryRun ? null : path.resolve(opts.out || 'rea-crawl-output');
  if (outDir) {
    if (fs.existsSync(path.join(outDir, 'manifest.json')) && !opts.overwrite) {
      throw new CrawlError(`${outDir} already holds a crawl. Pass --overwrite or choose another --out.`, 2);
    }
    fs.mkdirSync(path.join(outDir, 'shots'), { recursive: true });
  }
  const log = new SkipLog(outDir ? path.join(outDir, 'skipped.jsonl') : null);

  // ---- route table -------------------------------------------------------
  const routes = new Map(); // key -> route
  const reaInfo = { used: false, evidenceIds: [], routeCount: 0, file: null };

  function addRoute({ pathname, depth, source, exampleUrl, nav = false, rea = null }) {
    const pattern = normalizePath(pathname);
    const key = routeKey(pattern);
    let r = routes.get(key);
    // Inherited from a catch-all REA route that a live page falls under.
    let inherit = null;
    if (!r && source === 'live') {
      // A live URL like /products/blue-mug belongs to REA's /products/:slug even
      // though its own key differs. The most specific REA pattern wins.
      const hit = bestPattern(
        [...routes.values()].filter((x) => x.sources.has('rea') && hasParams(x.pattern)).map((x) => x.pattern),
        pathname,
      );
      if (hit) {
        const m = [...routes.values()].find((x) => x.sources.has('rea') && x.pattern === hit);
        // A param route is one page shape, so live examples merge into it. A catch-all
        // would swallow every page on the site, so those stay separate routes and
        // only inherit the REA evidence.
        if (isCatchAll(hit)) inherit = m; else r = m;
      }
    }
    if (!r) {
      if (routes.size >= opts.maxPages) {
        log.write('skipped-route', { pattern, reason: 'max-pages', limit: opts.maxPages });
        return null;
      }
      r = {
        key, pattern, depth, sources: new Set(), examples: [], nav: false,
        rea: { routeIds: new Set(), occurrenceIds: new Set(), evidenceIds: new Set(), classification: null, confidence: null },
        status: 'pending', notes: [], shots: 0,
      };
      routes.set(key, r);
      if (inherit) {
        for (const id of inherit.rea.routeIds) r.rea.routeIds.add(id);
        for (const id of inherit.rea.occurrenceIds) r.rea.occurrenceIds.add(id);
        for (const id of inherit.rea.evidenceIds) r.rea.evidenceIds.add(id);
        r.rea.classification = inherit.rea.classification;
        r.rea.confidence = inherit.rea.confidence;
      }
    }
    r.sources.add(source);
    r.depth = Math.min(r.depth, depth);
    r.nav = r.nav || nav;
    if (exampleUrl && r.examples.length === 0) r.examples.push(exampleUrl);
    // A literal REA path with no parameters is its own example.
    if (!exampleUrl && source === 'rea' && !hasParams(pattern)) r.examples.push(new URL(pathname, origin).href);
    if (rea) {
      if (rea.reaRouteId) r.rea.routeIds.add(rea.reaRouteId);
      for (const id of rea.occurrenceIds) r.rea.occurrenceIds.add(id);
      for (const id of rea.evidenceIds) r.rea.evidenceIds.add(id);
      r.rea.classification = r.rea.classification ?? rea.classification;
      r.rea.confidence = r.rea.confidence ?? rea.confidence;
      // The pattern as REA wrote it is the better label.
      if (hasParams(rea.path) && source === 'rea') r.pattern = normalizePath(rea.path);
    }
    return r;
  }

  addRoute({ pathname: base.pathname || '/', depth: 0, source: 'base', exampleUrl: base.href });

  if (opts.reaInventory) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(opts.reaInventory, 'utf8')); }
    catch (e) { throw new CrawlError(`Could not read the REA inventory: ${e.message}`, 2); }
    let inv;
    try { inv = parseInventory(doc, opts.reaEvidenceIds || []); }
    catch (e) { throw new CrawlError(e.message, 2); }
    reaInfo.used = true;
    reaInfo.file = path.basename(opts.reaInventory);
    reaInfo.evidenceIds = inv.inventoryEvidenceIds;
    for (const item of inv.routes) {
      if (item.classification === 'system' && !opts.includeSystem) {
        log.write('skipped-route', { pattern: item.path, reason: 'rea-classified-system' });
        continue;
      }
      const word = denyPath(item.path);
      if (word) { log.write('skipped-route', { pattern: item.path, reason: 'path-deny-list', term: word }); continue; }
      const r = addRoute({
        pathname: item.path, depth: 0, source: 'rea',
        rea: { ...item, evidenceIds: [...item.evidenceIds, ...inv.inventoryEvidenceIds] },
      });
      if (r) reaInfo.routeCount++;
    }
  }

  // ---- browser -----------------------------------------------------------
  // `sessionFactory` is a seam for tests, which pass a fake browser.
  const session = opts.noLive && opts.dryRun ? null : (opts.sessionFactory || createSession)(opts);
  const guard = new Guard({ log, allowedOrigins: [origin, ...opts.allowOrigins], websockets: opts.websockets });
  const handles = {};
  const shots = [];
  const takenFiles = new Set();
  let authError = null;

  async function openHandles() {
    await session.start();
    for (const name of dryDiscoveryOnly() ? [vpNames[0]] : vpNames) {
      // The guard goes on the whole context before the first page exists.
      const h = await session.open(VIEWPORTS[name], (context) => guard.install(context));
      h.page.on('dialog', (d) => { d.dismiss().catch(() => {}); });
      h.vp = VIEWPORTS[name];
      handles[name] = h;
    }
  }
  function dryDiscoveryOnly() { return opts.dryRun; }

  async function shoot(h, route, state, extra) {
    const vp = h.vp;
    let slug = slugForRoute(route.pattern);
    let file = `shots/${slug}__${vp.name}__${state}${extra.variant ? '-' + extra.variant : ''}.png`;
    let n = 2;
    while (takenFiles.has(file)) file = `shots/${slug}-${n++}__${vp.name}__${state}${extra.variant ? '-' + extra.variant : ''}.png`;
    takenFiles.add(file);
    const full = path.join(outDir, file);
    let truncated = false;
    try {
      if (h.shot) await h.shot(full, { fullPage: true });
      else await h.page.screenshot({ path: full, fullPage: true, animations: 'disabled', caret: 'hide' });
    } catch {
      truncated = true;
      if (h.shot) await h.shot(full, { fullPage: false });
      else await h.page.screenshot({ path: full, fullPage: false, animations: 'disabled', caret: 'hide' });
    }
    const size = pngSize(full);
    const entry = {
      id: path.basename(file, '.png'),
      file,
      route: route.pattern,
      route_key: route.key,
      url: extra.url,
      final_url: h.page.url(),
      viewport: { name: vp.name, width: vp.width, height: vp.height, device_scale_factor: vp.dpr },
      state,
      variant: extra.variant ?? null,
      detail: extra.detail ?? null,
      http_status: extra.status ?? null,
      title: await h.page.title().catch(() => ''),
      captured_at: new Date().toISOString(),
      pixels: size,
      full_page: !truncated,
      rea_evidence_ids: [...route.rea.evidenceIds],
      rea_route_ids: [...route.rea.routeIds],
    };
    shots.push(entry);
    route.shots++;
    say(`  ${vp.name} ${state}${extra.variant ? ' ' + extra.variant : ''}`);
    return entry;
  }

  function note(route, vp, state, reason) {
    route.notes.push({ viewport: vp, state, status: 'skipped', reason });
  }

  /** Navigates and screens for a sign-in page. Returns null when it is not usable. */
  async function open(h, route, url, stateName) {
    guard.setContext({ route: route.pattern, viewport: h.vp.name, state: stateName });
    session.assertNoServiceWorkers();
    const res = await gotoSafely(h.page, url, { timeout: opts.timeout, settleMs: opts.settleMs });
    session.assertNoServiceWorkers();
    if (!res.ok) { return { ok: false, reason: `navigation-failed: ${res.error}` }; }
    if (!opts.anonymous && (await looksLikeSignIn(h.page, url))) {
      return { ok: false, reason: 'sign-in-screen', authWall: true };
    }
    await scrollThrough(h.page);
    return { ok: true, status: res.status };
  }

  async function looksLikeSignIn(page, requested) {
    if (!(await hasSignInForm(page))) return false;
    let now; let asked;
    try { now = new URL(page.url()).pathname; asked = new URL(requested).pathname; } catch { return true; }
    // A password field alone is not a sign-in wall (settings pages have them).
    return now !== asked || /(^|\/)(log-?in|sign-?in|sso|auth|session)(\/|$)/i.test(now);
  }

  // ---- discovery ---------------------------------------------------------
  async function discover(h, route, url) {
    if (opts.noLive) return;
    const links = await readLinks(h.page).catch(() => []);
    for (const l of links) {
      if (l.download) continue;
      let u;
      try { u = new URL(l.href); } catch { continue; }
      if (!/^https?:$/.test(u.protocol)) continue;
      if (u.origin !== origin) continue;
      const hashRoute = u.hash.startsWith('#/') ? u.hash.slice(1) : '';
      const pathname = (u.pathname || '/') + hashRoute;
      const label = l.text || l.ariaLabel || l.title;
      const textDeny = denyElement({ text: l.text, ariaLabel: l.ariaLabel, title: l.title }, 'word');
      const pathDeny = denyPath(u.pathname);
      if (textDeny || pathDeny) {
        log.write('skipped-link', {
          route: route.pattern, href: u.pathname + u.search, label,
          reason: 'deny-list', term: (textDeny || { term: pathDeny }).term,
        });
        continue;
      }
      if (route.depth + 1 > opts.maxDepth) {
        log.write('skipped-route', { pattern: normalizePath(pathname), reason: 'max-depth', limit: opts.maxDepth });
        continue;
      }
      const example = opts.keepQuery ? u.href : u.origin + pathname;
      addRoute({ pathname, depth: route.depth + 1, source: 'live', exampleUrl: example, nav: l.nav });
    }
  }

  // ---- states ------------------------------------------------------------
  async function captureStateWith(h, route, state, url, interceptor, stats, extra = {}) {
    guard.setInterceptor(interceptor);
    try {
      guard.setContext({ route: route.pattern, viewport: h.vp.name, state });
      session.assertNoServiceWorkers();
      const res = await gotoSafely(h.page, url, { timeout: opts.timeout, settleMs: opts.settleMs });
      session.assertNoServiceWorkers();
      if (!res.ok) { note(route, h.vp.name, state, `navigation-failed: ${res.error}`); return; }
      await scrollThrough(h.page);
      if (stats && stats.changed === 0) { note(route, h.vp.name, state, 'no same-origin data requests on this page'); return; }
      await shoot(h, route, state, { url, status: res.status, ...extra });
    } finally {
      guard.setInterceptor(null);
    }
  }

  async function captureLoading(h, route, url) {
    const stats = { changed: 0 };
    h.cdpSession ??= await h.cdp();
    const cdp = h.cdpSession;
    guard.setInterceptor(loadingInterceptor(origin, stats, opts.loadingHoldMs));
    guard.setContext({ route: route.pattern, viewport: h.vp.name, state: 'loading' });
    try {
      await throttle(cdp, true);
      session.assertNoServiceWorkers();
      await h.page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts.timeout }).catch(() => {});
      session.assertNoServiceWorkers();
      await h.page.waitForTimeout(opts.loadingWaitMs);
      session.assertNoServiceWorkers();
      if (stats.changed === 0) { note(route, h.vp.name, 'loading', 'no same-origin data requests on this page'); return; }
      await shoot(h, route, 'loading', { url, status: null, detail: `data requests held ${opts.loadingHoldMs} ms, network throttled` });
    } finally {
      guard.setInterceptor(null);
      await throttle(cdp, false).catch(() => {});
    }
  }

  async function captureModals(h, route, url) {
    let clicks = 0;
    let modal = 0;
    const seen = new Set();
    for (let round = 0; round < 12 && clicks < opts.maxClicksPerPage; round++) {
      const r = await open(h, route, url, 'modal');
      if (!r.ok) { note(route, h.vp.name, 'modal', r.reason); return; }
      const buttons = await readButtons(h.page).catch(() => []);
      let target = null;
      for (const b of buttons) {
        const d = decideButton(b, { exploreButtons: opts.exploreButtons });
        const sig = `${d.label}|${d.action}|${d.reason}`;
        if (d.action === 'skip') {
          if (!seen.has(sig + h.vp.name)) {
            seen.add(sig + h.vp.name);
            log.write('skipped-action', {
              route: route.pattern, viewport: h.vp.name, kind: 'click', label: d.label, reason: d.reason, term: d.term ?? null, field: d.field ?? null,
            });
          }
          continue;
        }
        if (d.action === 'click' && !seen.has(sig + 'done')) { target = { b, d, sig }; break; }
      }
      if (opts.dryRun) {
        for (const b of buttons) {
          const d = decideButton(b, { exploreButtons: opts.exploreButtons });
          if (d.action === 'click') say(`  would click "${d.label}" (${d.reason})`);
        }
        return;
      }
      if (!target) return;
      seen.add(target.sig + 'done');
      clicks++;
      try {
        await h.page.locator(`[data-rea-crawl-id="${target.b.idx}"]`).click({ timeout: 3000 });
      } catch (e) {
        log.write('skipped-action', {
          route: route.pattern, viewport: h.vp.name, kind: 'click', label: target.d.label, reason: 'click-failed', error: String(e.message).split('\n')[0],
        });
        continue;
      }
      await h.page.waitForTimeout(500);
      if (await dialogVisible(h.page)) {
        modal++;
        await shoot(h, route, 'modal', { url, status: null, detail: `opened by "${target.d.label}"`, variant: String(modal) });
      } else {
        log.write('skipped-action', {
          route: route.pattern, viewport: h.vp.name, kind: 'observe', label: target.d.label, reason: 'click-opened-no-dialog',
        });
      }
    }
    if (modal === 0 && !opts.dryRun) note(route, h.vp.name, 'modal', 'no safe dialog opener found');
  }

  async function captureSearch(h, route, url) {
    if (!opts.allowSearch) return; // the only place the crawler types
    const r = await open(h, route, url, 'search');
    if (!r.ok) { note(route, h.vp.name, 'search', r.reason); return; }
    const box = await findSearchBox(h.page);
    if (!box.found) { note(route, h.vp.name, 'search', 'no search box inside a GET form'); return; }
    if (box.method !== 'get') {
      log.write('skipped-action', { route: route.pattern, viewport: h.vp.name, kind: 'search', reason: `search form uses ${box.method.toUpperCase()}` });
      note(route, h.vp.name, 'search', 'search form is not GET');
      return;
    }
    await typeSearch(h.page, opts.searchTerm);
    await shoot(h, route, 'search', { url, status: null, detail: `searched for "${opts.searchTerm}"` });
  }

  // ---- one route ---------------------------------------------------------
  async function processRoute(route, { discoverFrom }) {
    const example = route.examples[0] || null;
    say(`${route.pattern}${example ? '' : ' (no example URL yet)'}`);
    for (const name of dryDiscoveryOnly() ? [vpNames[0]] : vpNames) {
      const h = handles[name];
      if (example) {
        const r = await open(h, route, example, 'default');
        if (!r.ok) {
          note(route, name, 'default', r.reason);
          if (r.authWall && route.key === routeKey(normalizePath(base.pathname || '/')) && !authError) {
            authError = new CrawlError('The session is not signed in: the first page shows a sign-in form. Provide a storageState file or CDP browser that is already signed in. The crawler never signs in.', 3);
          }
          if (r.authWall) route.status = 'sign-in-screen';
          continue;
        }
        route.status = 'captured';
        if (name === discoverFrom) await discover(h, route, example);
        if (opts.dryRun) {
          if (stateList.includes('modal')) await captureModals(h, route, example);
          continue;
        }
        await shoot(h, route, 'default', { url: example, status: r.status });
        for (const state of stateList) {
          if (state === 'default') continue;
          if (state === 'empty') {
            const stats = { changed: 0 };
            await captureStateWith(h, route, 'empty', example, emptyInterceptor(origin, stats), stats, { detail: 'same-origin JSON responses returned with no records' });
          } else if (state === 'error') {
            const stats = { changed: 0 };
            await captureStateWith(h, route, 'error', example, errorInterceptor(origin, stats), stats, { variant: 'api', detail: 'same-origin data requests answered with a simulated 500' });
          } else if (state === 'loading') await captureLoading(h, route, example);
          else if (state === 'modal') await captureModals(h, route, example);
          else if (state === 'search') await captureSearch(h, route, example);
        }
      } else if (name === vpNames[0]) {
        note(route, name, 'default', 'parameterised route with no example URL found while crawling');
      }
      // Bad id: only for parameterised routes.
      if (stateList.includes('error') && hasParams(route.pattern) && !opts.dryRun) {
        const u = new URL(fillMissing(route.pattern, example ? new URL(example).pathname : ''), origin).href;
        const rr = await open(h, route, u, 'error');
        if (rr.ok) {
          await shoot(h, route, 'error', { url: u, status: rr.status, variant: 'bad-id', detail: 'parameter replaced with an id that should not exist' });
        } else note(route, name, 'error', rr.reason);
      }
    }
  }

  function nextRoute() {
    let best = null;
    for (const r of routes.values()) {
      if (r.status !== 'pending') continue;
      const hasEx = r.examples.length > 0;
      const rank = (hasEx ? 0 : 1000) + r.depth;
      if (!best || rank < best.rank) best = { r, rank };
    }
    return best ? best.r : null;
  }

  // ---- run ---------------------------------------------------------------
  const startedAt = new Date().toISOString();
  try {
    if (session) {
      await openHandles();
      const discoverFrom = vpNames[0];
      let route;
      while ((route = nextRoute())) {
        if (route.status !== 'pending') continue;
        route.status = 'working';
        await processRoute(route, { discoverFrom });
        if (route.status === 'working') route.status = route.shots ? 'captured' : 'not-captured';
        if (authError) throw authError;
      }
      // Site-wide not-found screen, once.
      if (!opts.dryRun && stateList.includes('error')) {
        const nf = {
          key: NOT_FOUND_PATH, pattern: NOT_FOUND_PATH, depth: 0, sources: new Set(['crawler']), examples: [], nav: false,
          rea: { routeIds: new Set(), occurrenceIds: new Set(), evidenceIds: new Set(), classification: null, confidence: null },
          status: 'captured', notes: [], shots: 0,
        };
        for (const name of vpNames) {
          const h = handles[name];
          const u = new URL(NOT_FOUND_PATH, origin).href;
          const rr = await open(h, nf, u, 'error');
          if (rr.ok) await shoot(h, nf, 'error', { url: u, status: rr.status, variant: 'not-found', detail: 'a path that does not exist' });
        }
        if (nf.shots) routes.set(nf.key, nf);
      }
    }
  } catch (e) {
    // A worker-triggered context closure surfaces here as a browser error. The
    // worker is the cause, so report that (exit 4) instead of the symptom.
    session?.assertNoServiceWorkers();
    throw e;
  } finally {
    for (const h of Object.values(handles)) await h.close().catch(() => {});
    await session?.stop();
  }

  const result = {
    tool: TOOL,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    base_url: base.href,
    session: session ? session.kind : 'none',
    options: {
      max_pages: opts.maxPages, max_depth: opts.maxDepth, viewports: vpNames, states: stateList,
      allow_search: opts.allowSearch, explore_buttons: opts.exploreButtons, websockets: opts.websockets,
      live_discovery: !opts.noLive, include_system_routes: opts.includeSystem,
    },
    rea: reaInfo.used
      ? { inventory_file: reaInfo.file, routes_read: reaInfo.routeCount, inventory_evidence_ids: reaInfo.evidenceIds }
      : null,
    routes: [...routes.values()].map((r) => ({
      pattern: r.pattern,
      key: r.key,
      sources: [...r.sources],
      depth: r.depth,
      example_url: r.examples[0] || null,
      status: r.status,
      screenshots: r.shots,
      rea: {
        route_ids: [...r.rea.routeIds],
        occurrence_ids: [...r.rea.occurrenceIds],
        evidence_ids: [...r.rea.evidenceIds],
        classification: r.rea.classification,
        confidence: r.rea.confidence,
      },
      skipped_states: r.notes,
    })),
    screenshots: shots,
    read_only: {
      blocked_requests: log.counts['blocked-request'] || 0,
      blocked_navigations: log.counts['blocked-navigation'] || 0,
      skipped_actions: log.counts['skipped-action'] || 0,
      skipped_links: log.counts['skipped-link'] || 0,
      skipped_routes: log.counts['skipped-route'] || 0,
      websocket_sends_dropped: log.counts['dropped-websocket-send'] || 0,
      websockets_blocked: log.counts['blocked-websocket'] || 0,
      log: 'skipped.jsonl',
    },
  };

  if (outDir) writeReports(outDir, result);
  return { manifest: result, log, outDir };
}
