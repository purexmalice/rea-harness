// Sessions: where the signed-in state comes from. The crawler never signs
// in. It borrows a session that already exists.
//
// Every crawl runs in a browser context this tool owns, with service
// workers blocked and the read-only guard installed on the whole context
// before any page exists. A borrowed browser (CDP) is only ever read from.

import fs from 'node:fs';
import { chromium } from 'playwright-core';

export const VIEWPORTS = {
  desktop: { name: 'desktop', width: 1440, height: 900, dpr: 1, mobile: false },
  phone: { name: 'phone', width: 390, height: 844, dpr: 3, mobile: true },
};

export class SessionError extends Error {
  constructor(message, code = 1) { super(message); this.exitCode = code; }
}

/**
 * Watches a context for service workers. The context is created with
 * serviceWorkers: "block", so none should ever appear. If one does anyway
 * (a Playwright or Chromium change, a bug), the requests it sends skip
 * page-level routing, so the run must stop rather than carry on.
 */
export class ServiceWorkerWatch {
  constructor(context) {
    this.context = context;
    this.violation = null;
    context.on('serviceworker', (worker) => this.#trip(worker.url()));
    for (const worker of context.serviceWorkers()) this.#trip(worker.url());
  }

  #trip(url) {
    if (this.violation) return;
    this.violation = new SessionError(
      `A service worker appeared in the crawl's browser (${url || 'unknown url'}) although service workers are blocked. `
      + 'Requests from a service worker bypass the read-only guard, so the run was stopped.', 4,
    );
    // Stop everything at once so nothing more is sent from this context.
    Promise.resolve(this.context.close()).catch(() => {});
  }

  /** Throws if a service worker was ever seen. */
  check() {
    if (!this.violation) {
      const live = this.context.serviceWorkers();
      if (live.length) this.#trip(live[0].url());
    }
    if (this.violation) throw this.violation;
  }
}

/**
 * A browser launched by us. The signed-in state is a Playwright storageState
 * (a file path or an object held in memory). One fresh context per viewport.
 */
class OwnedBrowserSession {
  constructor({ storageState, headless }) {
    this.kind = 'storage-state';
    this.storageState = storageState;
    this.headless = headless;
    this.watches = [];
  }

  async start() {
    this.browser = await chromium.launch({ headless: this.headless });
  }

  /**
   * One isolated context per viewport, so device emulation is exact.
   * `prepare(context)` runs before the first page is created. That is where
   * the guard is installed.
   */
  async open(vp, prepare) {
    const context = await this.browser.newContext({
      storageState: this.storageState || undefined,
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: vp.dpr,
      isMobile: vp.mobile,
      hasTouch: vp.mobile,
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    this.watches.push(new ServiceWorkerWatch(context));
    if (prepare) await prepare(context);
    const page = await context.newPage();
    return {
      page,
      routeTarget: context, // the guard sits on the whole context
      cdp: () => context.newCDPSession(page),
      close: async () => { await context.close().catch(() => {}); },
    };
  }

  /** Throws if a service worker showed up in any context. */
  assertNoServiceWorkers() { for (const w of this.watches) w.check(); }

  async stop() { await this.browser?.close().catch(() => {}); }
}

/**
 * A browser that is already running and already signed in, over CDP.
 *
 * The crawl never happens inside that browser. Service workers the person
 * already has registered there would keep running, and the requests they
 * send skip the guard. So this only reads the session out (cookies, local
 * storage and IndexedDB, held in memory), disconnects without closing the
 * browser or any page, and crawls in a fresh browser the crawler owns.
 */
class CdpSession extends OwnedBrowserSession {
  constructor({ endpoint, headless }) {
    super({ storageState: null, headless });
    this.kind = 'cdp';
    this.endpoint = endpoint;
  }

  async start() {
    const borrowed = await chromium.connectOverCDP(this.endpoint);
    try {
      const context = borrowed.contexts()[0];
      if (!context) throw new SessionError('The browser at the CDP endpoint has no default context to read a session from.', 2);
      this.storageState = await context.storageState({ indexedDB: true });
    } finally {
      // Disconnects. Does not close the person's browser or its pages.
      await borrowed.close().catch(() => {});
    }
    await super.start();
  }
}

export function createSession(opts) {
  if (opts.cdp) return new CdpSession({ endpoint: opts.cdp, headless: !opts.headed });
  if (opts.storageState) {
    if (!fs.existsSync(opts.storageState)) throw new Error(`storageState file not found: ${opts.storageState}`);
    return new OwnedBrowserSession({ storageState: opts.storageState, headless: !opts.headed });
  }
  if (opts.anonymous) return new OwnedBrowserSession({ storageState: null, headless: !opts.headed });
  throw new Error('No session given. Pass --storage-state FILE or --cdp URL for a signed-in browser, or --anonymous for a public site. The crawler never signs in by itself.');
}
