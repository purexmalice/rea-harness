// The read-only guard. One route handler owns every request a page makes.
//
//   1. Any method other than GET or HEAD is aborted and logged.
//   2. Navigations to origins that were not allowed are aborted and logged.
//   3. Only then may a state "interceptor" (empty, error, loading) look at
//      the request, and interceptors only ever see GET/HEAD requests.
//
// Keeping this as a single handler means no later handler can answer a
// request before the method check has run.

import fs from 'node:fs';

export class SkipLog {
  constructor(file) {
    this.file = file;
    this.counts = {};
    this.entries = [];
    if (file) fs.writeFileSync(file, '');
  }

  write(type, fields = {}) {
    this.counts[type] = (this.counts[type] || 0) + 1;
    const line = JSON.stringify({ ts: new Date().toISOString(), type, ...fields });
    if (this.entries.length < 5000) this.entries.push(JSON.parse(line));
    if (this.file) fs.appendFileSync(this.file, line + '\n');
    return line;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD']);

// Stops page script from opening extra windows or submitting forms by code.
const INIT_SCRIPT = `
  (() => {
    try { window.open = () => null; } catch (e) {}
  })();
`;

export class Guard {
  /**
   * @param {object} o
   * @param {SkipLog} o.log
   * @param {string[]} o.allowedOrigins origins top-level navigation may reach
   * @param {'drop-sends'|'block'|'allow'} o.websockets
   */
  constructor({ log, allowedOrigins, websockets = 'drop-sends' }) {
    this.log = log;
    this.allowedOrigins = new Set(allowedOrigins);
    this.websockets = websockets;
    this.interceptor = null;
    this.context = { route: null, viewport: null, state: null };
    this.blockedRequests = 0;
  }

  setContext(ctx) { this.context = { ...this.context, ...ctx }; }
  setInterceptor(fn) { this.interceptor = fn; }

  /** Installs the guard on a Playwright BrowserContext or Page. */
  async install(target) {
    await target.route('**/*', (route, request) => this.#handle(route, request));
    if (this.websockets !== 'allow') {
      await target.routeWebSocket(/.*/, (ws) => this.#handleWebSocket(ws));
    }
    if (typeof target.addInitScript === 'function') await target.addInitScript(INIT_SCRIPT);
  }

  async #handle(route, request) {
    const method = request.method().toUpperCase();
    const url = request.url();
    if (!SAFE_METHODS.has(method)) {
      this.blockedRequests++;
      this.log.write('blocked-request', {
        method, url, resourceType: request.resourceType(), ...this.context,
      });
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }
    if (request.isNavigationRequest() && !request.frame().parentFrame()) {
      let origin = null;
      try { origin = new URL(url).origin; } catch { /* data: and similar */ }
      if (origin && !this.allowedOrigins.has(origin)) {
        this.log.write('blocked-navigation', { url, reason: 'origin-not-allowed', ...this.context });
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
    }
    try {
      if (this.interceptor && (await this.interceptor(route, request))) return;
      await route.continue();
    } catch {
      // The page closed or navigated while the request was held.
    }
  }

  #handleWebSocket(ws) {
    const url = ws.url();
    if (this.websockets === 'block') {
      this.log.write('blocked-websocket', { url, ...this.context });
      ws.close();
      return;
    }
    // drop-sends: the connection is real, the page just can't talk back.
    ws.connectToServer();
    ws.onMessage((message) => {
      this.log.write('dropped-websocket-send', {
        url,
        bytes: typeof message === 'string' ? message.length : message.length ?? 0,
        ...this.context,
      });
    });
  }
}
