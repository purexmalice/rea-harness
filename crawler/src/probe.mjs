// Page-level helpers: navigating, reading links and buttons, spotting dialogs.
// Nothing in this file types into a field, except `typeSearch`, which the
// caller only reaches when --allow-search was given.

import { denyElement } from './deny.mjs';

export const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal.show';

export async function gotoSafely(page, url, { timeout, settleMs }) {
  let response = null;
  let error = null;
  try {
    response = await page.goto(url, { waitUntil: 'load', timeout });
  } catch (e) {
    error = e;
  }
  if (error) return { ok: false, error: String(error.message || error).split('\n')[0], status: null };
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  if (settleMs) await page.waitForTimeout(settleMs);
  return { ok: true, status: response ? response.status() : null };
}

/** Scrolls down and back up so lazy content loads before the full-page shot. */
export async function scrollThrough(page) {
  await page.evaluate(async () => {
    const step = Math.max(200, Math.floor(window.innerHeight * 0.8));
    let y = 0;
    for (let i = 0; i < 40; i++) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 60));
      const max = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      if (y + window.innerHeight >= max) break;
      y += step;
    }
    window.scrollTo(0, 0);
  }).catch(() => {});
}

export async function hasSignInForm(page) {
  return (await page.locator('input[type="password"]:visible').count().catch(() => 0)) > 0;
}

/** Reads same-page links and nav elements. Resolution and filtering happen in Node. */
export async function readLinks(page) {
  return page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('a[href], area[href], [role="link"][data-href]')) {
      const raw = el.getAttribute('href') ?? el.getAttribute('data-href');
      if (!raw) continue;
      let abs;
      try { abs = new URL(raw, document.baseURI).href; } catch { continue; }
      out.push({
        href: abs,
        text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120),
        ariaLabel: el.getAttribute('aria-label') || '',
        title: el.getAttribute('title') || '',
        nav: !!el.closest('nav, [role="navigation"], header, aside, [role="menubar"], [role="tablist"]'),
        download: el.hasAttribute('download'),
      });
    }
    return out;
  });
}

/** Tags visible buttons with an index and returns what we know about each. */
export async function readButtons(page) {
  return page.evaluate(() => {
    const SEL = 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], summary, [aria-haspopup], [data-bs-toggle], [data-toggle], [data-modal], [data-dialog], [data-open-modal]';
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    };
    const out = [];
    let n = 0;
    for (const el of document.querySelectorAll(SEL)) {
      if (!visible(el)) continue;
      const idx = n++;
      el.setAttribute('data-rea-crawl-id', String(idx));
      const haspopup = el.getAttribute('aria-haspopup');
      const toggle = (el.getAttribute('data-bs-toggle') || el.getAttribute('data-toggle') || '').toLowerCase();
      const controls = el.getAttribute('aria-controls');
      const target = controls ? document.getElementById(controls) : null;
      const hint =
        haspopup === 'dialog' || haspopup === 'true' ||
        toggle === 'modal' ||
        el.hasAttribute('data-modal') || el.hasAttribute('data-dialog') || el.hasAttribute('data-open-modal') ||
        (!!target && (target.tagName === 'DIALOG' || target.getAttribute('role') === 'dialog'));
      out.push({
        idx,
        tag: el.tagName.toLowerCase(),
        type: (el.getAttribute('type') || '').toLowerCase(),
        text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120),
        ariaLabel: el.getAttribute('aria-label') || '',
        title: el.getAttribute('title') || '',
        value: el.getAttribute('value') || '',
        alt: el.getAttribute('alt') || (el.querySelector('img[alt]') ? el.querySelector('img[alt]').getAttribute('alt') : ''),
        name: el.getAttribute('name') || '',
        id: el.id || '',
        testId: el.getAttribute('data-testid') || '',
        action: el.getAttribute('formaction') || el.getAttribute('data-action') || '',
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        inForm: !!(el.closest('form') || el.form),
        hint,
      });
    }
    return out;
  });
}

/**
 * Decides what to do with a button. Order matters: the deny-list is checked
 * before anything else, so a Delete button is reported as denied even when
 * it also sits inside a form.
 */
export function decideButton(info, { exploreButtons = false } = {}) {
  const label = info.text || info.ariaLabel || info.title || info.value || info.name || info.id || '(unlabelled)';
  const denied = denyElement(info, 'prefix');
  if (denied) return { action: 'skip', reason: 'deny-list', term: denied.term, field: denied.field, label };
  if (info.type === 'submit' || info.type === 'reset' || info.type === 'image') {
    return { action: 'skip', reason: 'form-control', label };
  }
  if (info.inForm) return { action: 'skip', reason: 'inside-form', label };
  if (info.disabled) return { action: 'ignore', reason: 'disabled', label };
  if (info.hint) return { action: 'click', reason: 'opens-dialog-hint', label };
  if (exploreButtons) return { action: 'click', reason: 'explore-buttons', label };
  return { action: 'ignore', reason: 'no-dialog-hint', label };
}

/** Is any dialog-like element visible right now? */
export async function dialogVisible(page) {
  return page.evaluate((sel) => {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none') return true;
    }
    return false;
  }, DIALOG_SELECTOR);
}

/** Reads the visible labelled buttons inside the open dialog, for closing it. */
export async function readDialogButtons(page) {
  return page.evaluate((sel) => {
    const out = [];
    let n = 0;
    for (const dlg of document.querySelectorAll(sel)) {
      for (const el of dlg.querySelectorAll('button, [role="button"]')) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const idx = n++;
        el.setAttribute('data-rea-crawl-dlg', String(idx));
        out.push({
          idx,
          text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
          ariaLabel: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          type: (el.getAttribute('type') || '').toLowerCase(),
          name: el.getAttribute('name') || '',
          id: el.id || '',
          inForm: !!(el.closest('form') || el.form),
        });
      }
    }
    return out;
  }, DIALOG_SELECTOR);
}

/**
 * Finds a search box that sits inside a form, and the method of that form.
 * An input outside any form is never used: there is no GET submission to
 * rely on, so nothing is typed into it.
 */
export async function findSearchBox(page) {
  return page.evaluate(() => {
    const candidates = [
      'input[type="search"]',
      '[role="search"] input:not([type="hidden"]):not([type="password"])',
      'input[name="q"]', 'input[name="s"]', 'input[name="search"]', 'input[name="query"]',
      'input[placeholder*="search" i]', 'input[aria-label*="search" i]',
    ];
    for (const sel of candidates) {
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (el.type === 'password') continue;
        const form = el.form;
        if (!form) continue;
        el.setAttribute('data-rea-crawl-search', '1');
        return {
          found: true,
          hasForm: true,
          method: (form.getAttribute('method') || 'get').toLowerCase(),
        };
      }
    }
    return { found: false };
  });
}

/** The only place the crawler types. Search box only, behind --allow-search. */
export async function typeSearch(page, term) {
  const box = page.locator('[data-rea-crawl-search="1"]').first();
  await box.fill(term, { timeout: 3000 });
  await box.press('Enter', { timeout: 3000 });
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(300);
}
