// Sessions: where the signed-in state comes from. The crawler never signs
// in. It borrows a session that already exists.

import fs from 'node:fs';
import { chromium } from 'playwright-core';

export const VIEWPORTS = {
  desktop: { name: 'desktop', width: 1440, height: 900, dpr: 1, mobile: false },
  phone: { name: 'phone', width: 390, height: 844, dpr: 3, mobile: true },
};

/** A browser launched by us, signed in through a Playwright storageState file. */
class StorageStateSession {
  constructor({ storageState, headless }) {
    this.kind = 'storage-state';
    this.storageState = storageState;
    this.headless = headless;
  }

  async start() {
    this.browser = await chromium.launch({ headless: this.headless });
  }

  /** One isolated context per viewport, so device emulation is exact. */
  async open(vp) {
    const context = await this.browser.newContext({
      storageState: this.storageState || undefined,
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: vp.dpr,
      isMobile: vp.mobile,
      hasTouch: vp.mobile,
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    return {
      page,
      routeTarget: context, // the guard sits on the whole context
      cdp: () => context.newCDPSession(page),
      close: async () => { await context.close().catch(() => {}); },
    };
  }

  async stop() { await this.browser?.close().catch(() => {}); }
}

/** A browser that is already running and already signed in, over CDP. */
class CdpSession {
  constructor({ endpoint }) {
    this.kind = 'cdp';
    this.endpoint = endpoint;
  }

  async start() {
    this.browser = await chromium.connectOverCDP(this.endpoint);
    this.context = this.browser.contexts()[0];
    if (!this.context) throw new Error('The browser at the CDP endpoint has no default context to borrow.');
  }

  /**
   * Opens a fresh tab in the browser's own context (that is where the
   * cookies are) and emulates the viewport over CDP. The guard is attached
   * to that tab only, so the person's other tabs are left alone.
   */
  async open(vp) {
    const page = await this.context.newPage();
    const cdp = await this.context.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.dpr,
      mobile: vp.mobile,
    });
    if (vp.mobile) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    page.on('popup', (p) => { p.close().catch(() => {}); });
    // Playwright does not know about the override above, so its own
    // screenshot would come out at 1x. Take the full-page shot over CDP.
    const fullPageShot = async (file, { fullPage = true } = {}) => {
      const params = { format: 'png', fromSurface: true };
      if (fullPage) {
        const m = await cdp.send('Page.getLayoutMetrics');
        const size = m.cssContentSize || m.contentSize;
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 16000), scale: 1 };
      }
      const { data } = await cdp.send('Page.captureScreenshot', params);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    };
    return {
      page,
      routeTarget: page,
      shot: fullPageShot,
      cdp: async () => cdp,
      close: async () => { await page.close().catch(() => {}); },
    };
  }

  // Disconnects without closing the person's browser.
  async stop() { await this.browser?.close().catch(() => {}); }
}

export function createSession(opts) {
  if (opts.cdp) return new CdpSession({ endpoint: opts.cdp });
  if (opts.storageState) {
    if (!fs.existsSync(opts.storageState)) throw new Error(`storageState file not found: ${opts.storageState}`);
    return new StorageStateSession({ storageState: opts.storageState, headless: !opts.headed });
  }
  if (opts.anonymous) return new StorageStateSession({ storageState: null, headless: !opts.headed });
  throw new Error('No session given. Pass --storage-state FILE or --cdp URL for a signed-in browser, or --anonymous for a public site. The crawler never signs in by itself.');
}
