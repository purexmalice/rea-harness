import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { matchDeny, denyElement, denyPath } from '../src/deny.mjs';
import { normalizePath, routeKey, matchesPattern, fillMissing, parseInventory, hasParams, bestPattern, isCatchAll } from '../src/routes.mjs';
import { decideButton } from '../src/probe.mjs';
import { emptyJson } from '../src/states.mjs';

test('deny-list: buttons match at the start of a word, case-insensitively', () => {
  for (const t of ['Delete', 'DELETE account', 'Save changes', 'send', 'Pay now', 'Payment', 'Buy it', 'Check out',
    'Place order', 'Publish', 'Invite a teammate', 'Submit', 'Confirm', 'Archive', 'Cancel subscription', 'Upgrade plan',
    'Refund', 'Approve']) {
    assert.ok(matchDeny(t, 'prefix'), `should deny "${t}"`);
  }
  for (const t of ['Home', 'Products', 'View details', 'Open menu', 'Filter', 'Close', '']) {
    assert.equal(matchDeny(t, 'prefix'), null, `should allow "${t}"`);
  }
});

test('deny-list: other languages and scripts, and accents', () => {
  for (const t of ['Supprimer', 'Enregistrer', 'Envoyer', 'Eliminar', 'Guardar', 'Löschen', 'LOSCHEN', 'Speichern',
    'Excluir', 'Annulla', 'Verwijderen', '削除', '保存', '删除', '저장']) {
    assert.ok(matchDeny(t, 'prefix'), `should deny "${t}"`);
  }
});

test('deny-list: links match whole words only, so a Payments page is still visited', () => {
  assert.equal(matchDeny('Payments', 'word'), null);
  assert.ok(matchDeny('Pay now', 'word'));
  assert.ok(matchDeny('Sign out', 'word'));
  assert.equal(matchDeny('Invites', 'word'), null);
});

test('deny-list: checks aria labels, ids and camelCase names, not only visible text', () => {
  assert.equal(denyElement({ text: '...', ariaLabel: 'Archive this' }).field, 'ariaLabel');
  assert.ok(denyElement({ text: '', id: 'btn-delete' }));
  assert.ok(denyElement({ text: '', testId: 'removeItem' }));
  assert.equal(denyElement({ text: 'More', ariaLabel: 'More options' }), null);
});

test('deny-list: destructive words in a URL path', () => {
  assert.ok(denyPath('/logout'));
  assert.ok(denyPath('/account/delete'));
  assert.ok(denyPath('/accounts/42/remove'));
  assert.equal(denyPath('/products/42'), null);
  assert.equal(denyPath('/reports'), null);
});

test('routes: parameter syntaxes normalise and share one key', () => {
  assert.equal(normalizePath('/orders/42'), '/orders/:id');
  assert.equal(normalizePath('/orders/:orderId'), '/orders/:orderId');
  assert.equal(normalizePath('/orders/[orderId]'), '/orders/:orderId');
  assert.equal(normalizePath('/orders/{orderId}/'), '/orders/:orderId');
  assert.equal(normalizePath('/docs/[...slug]'), '/docs/*');
  assert.equal(normalizePath('/u/3f1e8a52-0c1d-4d57-9a55-0a1b2c3d4e5f'), '/u/:id');
  assert.equal(normalizePath('/'), '/');
  assert.equal(normalizePath('/settings/'), '/settings');
  const keys = new Set(['/orders/42', '/orders/:orderId', '/orders/[id]'].map((p) => routeKey(normalizePath(p))));
  assert.equal(keys.size, 1);
  assert.ok(hasParams('/orders/:id'));
  assert.ok(!hasParams('/orders'));
});

test('routes: pattern matching and a made-up id shaped like the real one', () => {
  assert.ok(matchesPattern('/orders/:id', '/orders/9'));
  assert.ok(!matchesPattern('/orders/:id', '/orders/9/items'));
  assert.ok(matchesPattern('/docs/*', '/docs/a/b/c'));
  assert.equal(fillMissing('/orders/:id', '/orders/17'), '/orders/999999999');
  assert.match(fillMissing('/u/:id', '/u/3f1e8a52-0c1d-4d57-9a55-0a1b2c3d4e5f'), /^\/u\/0{8}-/);
  assert.equal(fillMissing('/p/:slug'), '/p/crawler-missing-0000');
});

test('REA inventory: reads the route view and attaches evidence IDs', () => {
  const doc = JSON.parse(fs.readFileSync(new URL('./fixtures/rea-inventory.json', import.meta.url), 'utf8'));
  const inv = parseInventory(doc);
  assert.equal(inv.routes.length, 5);
  assert.equal(inv.inventoryEvidenceIds.length, 1);
  assert.match(inv.inventoryEvidenceIds[0], /^ev_[0-9a-f]{64}$/);
  const orders = inv.routes.find((r) => r.path === '/orders/:orderId');
  assert.match(orders.reaRouteId, /^jsr:/);
  assert.equal(orders.classification, 'page');
  assert.equal(inv.routes.find((r) => r.path === '/_next/data/build').classification, 'system');
});

test('REA inventory: accepts a bare list of paths, and a wrapped result', () => {
  assert.equal(parseInventory(['/a', '/b/:id']).routes.length, 2);
  const wrapped = { normalized_result: { parent_evidence_id: 'ev_' + 'a'.repeat(64), routes: [{ path: '/x', evidence_id: 'ev_' + 'b'.repeat(64) }] } };
  const inv = parseInventory(wrapped);
  assert.deepEqual(inv.inventoryEvidenceIds, ['ev_' + 'a'.repeat(64)]);
  assert.deepEqual(inv.routes[0].evidenceIds, ['ev_' + 'b'.repeat(64)]);
  assert.throws(() => parseInventory({ nothing: true }), /No routes/);
});

test('buttons: deny-list first, then form controls, then hints', () => {
  const base = { type: '', inForm: false, disabled: false, hint: false };
  assert.equal(decideButton({ ...base, text: 'Delete' }).reason, 'deny-list');
  assert.equal(decideButton({ ...base, text: 'Send message', inForm: true, type: 'submit' }).reason, 'deny-list');
  assert.equal(decideButton({ ...base, text: 'Go', type: 'submit' }).reason, 'form-control');
  assert.equal(decideButton({ ...base, text: 'Go', inForm: true }).reason, 'inside-form');
  assert.equal(decideButton({ ...base, text: 'View details', hint: true }).action, 'click');
  assert.equal(decideButton({ ...base, text: 'Expand' }).action, 'ignore');
  assert.equal(decideButton({ ...base, text: 'Expand' }, { exploreButtons: true }).action, 'click');
  assert.equal(decideButton({ ...base, text: 'Delete', hint: true }, { exploreButtons: true }).action, 'skip');
});

test('empty state: empties arrays and counters, leaves the rest', () => {
  assert.deepEqual(emptyJson([1, 2]), []);
  assert.deepEqual(emptyJson({ items: [1], total: 5, name: 'x', meta: { rows: [1], count: 2 } }),
    { items: [], total: 0, name: 'x', meta: { rows: [], count: 0 } });
});

test('routes: slug and catch-all syntaxes match concrete paths, most specific wins', () => {
  // Every router syntax normalises to the same pattern.
  assert.equal(normalizePath('/products/[slug]'), '/products/:slug');
  assert.equal(normalizePath('/products/{slug}'), '/products/:slug');
  assert.equal(normalizePath('/products/:slug'), '/products/:slug');
  for (const rest of ['/docs/*', '/docs/**', '/docs/[...rest]', '/docs/[[...rest]]']) assert.equal(normalizePath(rest), '/docs/*');
  assert.ok(matchesPattern('/products/:slug', '/products/blue-mug'));
  assert.ok(!matchesPattern('/products/:slug', '/products/blue-mug/reviews'));
  assert.ok(matchesPattern('/docs/*', '/docs/a/b/c'));
  assert.ok(!matchesPattern('/docs/*', '/blog/a'));
  const pats = ['/*', '/products/*', '/products/:slug', '/products/new', '/:section/:slug'];
  assert.equal(bestPattern(pats, '/products/new'), '/products/new');
  assert.equal(bestPattern(pats, '/products/blue-mug'), '/products/:slug');
  assert.equal(bestPattern(pats, '/products/blue/mug'), '/products/*');
  assert.equal(bestPattern(pats, '/blog/post'), '/:section/:slug');
  assert.equal(bestPattern(pats, '/blog/a/b'), '/*');
  assert.equal(bestPattern(['/products/:slug'], '/cart'), null);
  assert.equal(isCatchAll('/docs/*'), true);
  assert.equal(isCatchAll('/docs/:id'), false);
});
