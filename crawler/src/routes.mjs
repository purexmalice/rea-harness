// Route handling: normalising parameterised paths, matching live URLs against
// REA route patterns, and reading REA's route inventory output.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A path segment that is written as a parameter, in any common router syntax. */
function paramName(seg) {
  let m;
  if ((m = /^\[\.\.\.(\w*)\]$/.exec(seg)) || (m = /^\[\[\.\.\.(\w*)\]\]$/.exec(seg))) return { name: m[1] || 'rest', rest: true };
  if (seg === '*' || seg === '**') return { name: 'rest', rest: true };
  if ((m = /^:(\w+)[*+]$/.exec(seg))) return { name: m[1], rest: true };
  if ((m = /^:(\w+)\??$/.exec(seg))) return { name: m[1], rest: false };
  if ((m = /^\[(\w+)\]$/.exec(seg))) return { name: m[1], rest: false };
  if ((m = /^\{(\w+)\}$/.exec(seg))) return { name: m[1], rest: false };
  if ((m = /^<(?:\w+:)?(\w+)>$/.exec(seg))) return { name: m[1], rest: false };
  if ((m = /^\$(\w+)$/.exec(seg))) return { name: m[1], rest: false };
  return null;
}

/** True when the path is written with router parameter syntax (`:id`, `[id]`, ...). */
export function hasParamSyntax(pathname) {
  return pathname.split('/').filter(Boolean).some((s) => {
    let d = s;
    try { d = decodeURIComponent(s); } catch { /* keep raw */ }
    return paramName(d) !== null;
  });
}

/** A concrete segment that looks like an identifier rather than a page name. */
export function looksLikeId(seg) {
  if (!seg) return false;
  if (/^\d+$/.test(seg)) return true;
  if (UUID.test(seg) || ULID.test(seg) || DATE.test(seg)) return true;
  if (/^[0-9a-f]{8,}$/i.test(seg)) return true;
  if (seg.length >= 16 && /\d/.test(seg) && /[a-z]/i.test(seg) && /^[\w-]+$/.test(seg)) return true;
  return false;
}

/**
 * Normalises a path into a pattern. Parameter syntax from known routers is
 * rewritten to `:name`, and identifier-looking segments become `:id`.
 * Trailing slashes are dropped (except for the root).
 */
export function normalizePath(pathname) {
  const clean = pathname.split(/[?]/)[0];
  const segs = clean.split('/').filter((s) => s.length > 0);
  const out = segs.map((s) => {
    let d = s;
    try { d = decodeURIComponent(s); } catch { /* keep raw */ }
    const p = paramName(d);
    if (p) return p.rest ? '*' : `:${p.name}`;
    if (looksLikeId(d)) return ':id';
    return d;
  });
  return '/' + out.join('/');
}

/** Canonical key: every parameter collapses to `:`, so `:orderId` equals `:id`. */
export function routeKey(pattern) {
  return pattern
    .split('/')
    .map((s) => (s === '*' ? '*' : s.startsWith(':') ? ':' : s))
    .join('/');
}

export function hasParams(pattern) {
  return pattern.split('/').some((s) => s === '*' || s.startsWith(':'));
}

/** True when a concrete path fits a pattern segment by segment. */
export function matchesPattern(pattern, concretePath) {
  const p = pattern.split('/').filter(Boolean);
  const c = concretePath.split('/').filter(Boolean);
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '*') return true;
    if (i >= c.length) return false;
    if (p[i].startsWith(':')) continue;
    let seg = c[i];
    try { seg = decodeURIComponent(seg); } catch { /* keep raw */ }
    if (p[i] !== seg) return false;
  }
  return p.length === c.length;
}

export function isCatchAll(pattern) {
  return pattern.split('/').includes('*');
}

function segRank(seg) { return seg === '*' ? 1 : seg.startsWith(':') ? 2 : 3; }

/** True when pattern `a` is more specific than `b`: literal beats param beats catch-all, left to right. */
function moreSpecific(a, b) {
  const x = a.split('/').filter(Boolean).map(segRank);
  const y = b.split('/').filter(Boolean).map(segRank);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] > y[i];
  return x.length > y.length;
}

/** The most specific pattern in the list that fits a concrete path, or null. */
export function bestPattern(patterns, concretePath) {
  let best = null;
  for (const p of patterns) {
    if (matchesPattern(p, normalizeConcrete(concretePath)) && (best === null || moreSpecific(p, best))) best = p;
  }
  return best;
}

/** A concrete path with query and fragment-less noise removed, ready for matching. */
function normalizeConcrete(pathname) { return pathname.split('?')[0]; }

/** A value for a parameter that should not exist, shaped like the example. */
export function missingValueLike(example) {
  if (example && /^\d+$/.test(example)) return '999999999';
  if (example && UUID.test(example)) return '00000000-0000-0000-0000-000000000000';
  return 'crawler-missing-0000';
}

/** Fills a pattern with values that should not exist. */
export function fillMissing(pattern, examplePath) {
  const exSegs = (examplePath || '').split('/').filter(Boolean);
  const segs = pattern.split('/').filter(Boolean);
  const out = segs.map((s, i) => (s === '*' || s.startsWith(':') ? missingValueLike(exSegs[i]) : s));
  return '/' + out.join('/');
}

export function slugForRoute(pattern) {
  if (pattern === '/') return 'home';
  return pattern
    .replace(/^\//, '')
    .replace(/\*/g, 'rest')
    .replace(/:/g, '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 80) || 'route';
}

// ---------------------------------------------------------------------------
// REA route inventory

const EVIDENCE_ID = /^ev_[0-9a-f]{16,}$/i;

function isRouteObject(o) {
  return o && typeof o === 'object' && typeof o.path === 'string' && o.path.startsWith('/');
}

/** Finds the array of routes anywhere in the document. */
function findRouteArray(node, depth = 0) {
  if (depth > 6 || node == null) return null;
  if (Array.isArray(node)) {
    if (node.length && node.every((x) => isRouteObject(x) || (typeof x === 'string' && x.startsWith('/')))) return node;
    for (const x of node) {
      const r = findRouteArray(x, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof node === 'object') {
    for (const key of ['routes', 'items']) {
      if (Array.isArray(node[key])) {
        const r = findRouteArray(node[key], depth + 1);
        if (r) return r;
      }
    }
    for (const v of Object.values(node)) {
      const r = findRouteArray(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

/** Every string that looks like an Evidence ID under a given key set. */
function collectEvidence(node, keys, into, depth = 0, skip = null) {
  if (depth > 6 || node == null) return;
  if (Array.isArray(node)) { for (const x of node) collectEvidence(x, keys, into, depth + 1, skip); return; }
  if (typeof node !== 'object') return;
  for (const [k, v] of Object.entries(node)) {
    if (skip && skip.includes(k)) continue;
    if (keys.includes(k)) {
      if (typeof v === 'string' && EVIDENCE_ID.test(v)) into.add(v);
      else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && EVIDENCE_ID.test(x)) into.add(x);
    } else if (v && typeof v === 'object') collectEvidence(v, keys, into, depth + 1, skip);
  }
}

/**
 * Reads REA's route inventory. Accepts the `javascript-routes` view result
 * from `analyze_javascript_application` / `inspect_analysis_view`, an
 * inventory object with a `routes` array, or a bare array of paths/objects.
 *
 * Returns { routes: [{ path, classification, confidence, reaRouteId,
 * occurrenceIds, evidenceIds }], inventoryEvidenceIds }.
 *
 * Evidence IDs come from two places: IDs attached to the route itself
 * (`evidence_id`, `evidence_ids`) and the inventory's parent Evidence
 * (`parent_evidence_id`, `evidence_id` at the document level), which covers
 * every route in the inventory. Pass `extraEvidenceIds` to add the parent ID
 * by hand when the file you saved does not contain it.
 */
export function parseInventory(doc, extraEvidenceIds = []) {
  const arr = findRouteArray(doc);
  if (!arr) throw new Error('No routes found in the REA inventory file (expected a "routes" or "items" array of paths).');
  const topLevel = new Set(extraEvidenceIds);
  // Document-level evidence: look outside the route array only.
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    collectEvidence(doc, ['parent_evidence_id', 'evidence_id', 'evidence_ids', 'source_evidence_id'], topLevel, 0,
      ['routes', 'items', 'occurrences', 'sources', 'unknowns']);
  }
  const routes = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      routes.push({ path: item, classification: 'unknown', confidence: null, reaRouteId: null, occurrenceIds: [], evidenceIds: [] });
      continue;
    }
    const ev = new Set();
    collectEvidence(item, ['evidence_id', 'evidence_ids', 'parent_evidence_id'], ev);
    routes.push({
      path: item.path,
      classification: item.classification ?? 'unknown',
      confidence: item.confidence ?? null,
      reaRouteId: typeof item.id === 'string' ? item.id : null,
      occurrenceIds: [item.primary_occurrence_id, item.provenance?.occurrence_id].filter((x) => typeof x === 'string'),
      evidenceIds: [...ev],
    });
  }
  return { routes, inventoryEvidenceIds: [...topLevel] };
}
