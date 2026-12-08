// Request interceptors that put a page into a state. They are only ever
// called by the guard for GET and HEAD requests, after the method check.

function isDataRequest(request, origin) {
  const t = request.resourceType();
  if (t !== 'fetch' && t !== 'xhr') return false;
  try { return new URL(request.url()).origin === origin; } catch { return false; }
}

const COUNT_KEY = /^(total|count|total_?count|length|size|num_?results|results_?count)$/i;

/** Empties arrays, and zeroes obvious counters, near the top of a JSON body. */
export function emptyJson(value, depth = 0) {
  if (Array.isArray(value)) return [];
  if (value && typeof value === 'object' && depth < 3) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (Array.isArray(v)) out[k] = [];
      else if (typeof v === 'number' && COUNT_KEY.test(k)) out[k] = 0;
      else if (v && typeof v === 'object') out[k] = emptyJson(v, depth + 1);
      else out[k] = v;
    }
    return out;
  }
  return value;
}

/** Empty state: same-origin JSON GET responses come back with no records. */
export function emptyInterceptor(origin, stats) {
  return async (route, request) => {
    if (!isDataRequest(request, origin)) return false;
    let response;
    try { response = await route.fetch(); } catch { return false; }
    const type = response.headers()['content-type'] || '';
    let data;
    if (/json/i.test(type)) {
      try { data = await response.json(); } catch { data = undefined; }
    }
    if (data === undefined) {
      await route.fulfill({ response });
      return true;
    }
    const emptied = emptyJson(data);
    if (JSON.stringify(emptied) !== JSON.stringify(data)) stats.changed++;
    await route.fulfill({ response, body: JSON.stringify(emptied), headers: { ...response.headers(), 'content-type': 'application/json' } });
    return true;
  };
}

/** Error state: same-origin data requests fail with a 500, no server call. */
export function errorInterceptor(origin, stats) {
  return async (route, request) => {
    if (!isDataRequest(request, origin)) return false;
    stats.changed++;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'simulated by the crawler' }),
    });
    return true;
  };
}

/** Loading state: same-origin data requests wait before they go out. */
export function loadingInterceptor(origin, stats, holdMs) {
  return async (route, request) => {
    if (!isDataRequest(request, origin)) return false;
    stats.changed++;
    await new Promise((r) => setTimeout(r, holdMs));
    return false; // then continue as normal
  };
}

/** Slows the network for a page over CDP. Used for the loading state. */
export async function throttle(cdp, on) {
  await cdp.send('Network.enable').catch(() => {});
  await cdp.send('Network.emulateNetworkConditions', on
    ? { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 }
    : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
}
