import { parseArgs } from 'node:util';
import { crawl, CrawlError, ALL_STATES, DEFAULTS } from './crawler.mjs';

const HELP = `rea-crawl <base-url> [options]

Takes screenshots of every reachable screen of a web app you are already
signed in to. Read only: every non-GET/HEAD request is blocked and logged.

Session (one is required; the crawler never signs in):
  --storage-state FILE   Playwright storageState JSON from a signed-in session
  --cdp URL              CDP endpoint of a signed-in browser (http://127.0.0.1:9222).
                         Only its session is read; the crawl runs in a fresh browser.
  --anonymous            No session, for public sites

Routes:
  --rea-inventory FILE   REA route inventory (JSON) to seed routes and evidence IDs
  --rea-evidence-id ID   Add an Evidence ID to every REA route (repeatable)
  --include-system       Also visit routes REA classed as "system"
  --max-pages N          Most routes to capture            (default ${DEFAULTS.maxPages})
  --max-depth N          Link depth from the base URL      (default ${DEFAULTS.maxDepth})
  --keep-query           Keep the query string on the example URL a route is visited with
  --allow-origin URL     Another origin top-level navigation may reach (repeatable)
  --no-live              Use only the base URL and the REA inventory

Capture:
  --out DIR              Output folder                     (default ./rea-crawl-output)
  --viewports LIST       desktop,phone                     (default both)
  --states LIST          ${ALL_STATES.join(',')}  (default all)
  --allow-search         Type into a search box inside a GET form and capture the result
                         (the only typing the crawler does; needed even with --states search)
  --search-term TEXT     What to search for                (default "${DEFAULTS.searchTerm}")
  --explore-buttons      Also click buttons with no dialog hint (deny-list still applies)
  --websockets MODE      drop-sends | block | allow        (default ${DEFAULTS.websockets})
  --overwrite            Replace an existing crawl in --out
  --headed               Show the browser the crawler launches
  --timeout MS           Per-navigation timeout            (default ${DEFAULTS.timeout})

Other:
  --dry-run              List what would be visited. Writes nothing.
                         Still loads pages with GET unless --no-live is also given.
  -h, --help
`;

const list = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
const int = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) throw new CrawlError(`${name} must be a non-negative number`, 2);
  return n;
};

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'storage-state': { type: 'string' },
        cdp: { type: 'string' },
        anonymous: { type: 'boolean' },
        'rea-inventory': { type: 'string' },
        'rea-evidence-id': { type: 'string', multiple: true },
        'include-system': { type: 'boolean' },
        'max-pages': { type: 'string' },
        'max-depth': { type: 'string' },
        'keep-query': { type: 'boolean' },
        'allow-origin': { type: 'string', multiple: true },
        'no-live': { type: 'boolean' },
        out: { type: 'string' },
        viewports: { type: 'string' },
        states: { type: 'string' },
        'allow-search': { type: 'boolean' },
        'search-term': { type: 'string' },
        'explore-buttons': { type: 'boolean' },
        websockets: { type: 'string' },
        overwrite: { type: 'boolean' },
        headed: { type: 'boolean' },
        timeout: { type: 'string' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new CrawlError(`${e.message}\n\n${HELP}`, 2);
  }
  const { values: v, positionals } = parsed;
  if (v.help) { process.stdout.write(HELP); return 0; }
  if (positionals.length !== 1) throw new CrawlError(`Expected exactly one base URL.\n\n${HELP}`, 2);
  if (v.websockets && !['drop-sends', 'block', 'allow'].includes(v.websockets)) {
    throw new CrawlError('--websockets must be drop-sends, block or allow', 2);
  }
  const states = list(v.states);
  if (states) for (const s of states) if (![...ALL_STATES, 'search'].includes(s)) throw new CrawlError(`Unknown state "${s}"`, 2);
  if (states && states.includes('search') && !v['allow-search']) {
    throw new CrawlError('The search state types into a search box, so it needs --allow-search.', 2);
  }
  if ([v['storage-state'], v.cdp, v.anonymous].filter(Boolean).length > 1) {
    throw new CrawlError('Choose one of --storage-state, --cdp or --anonymous.', 2);
  }

  const opts = {
    baseUrl: positionals[0],
    storageState: v['storage-state'],
    cdp: v.cdp,
    anonymous: v.anonymous,
    reaInventory: v['rea-inventory'],
    reaEvidenceIds: v['rea-evidence-id'],
    includeSystem: v['include-system'],
    maxPages: int(v['max-pages'], '--max-pages'),
    maxDepth: int(v['max-depth'], '--max-depth'),
    keepQuery: v['keep-query'],
    allowOrigins: v['allow-origin'],
    noLive: v['no-live'],
    out: v.out,
    viewports: list(v.viewports),
    states,
    allowSearch: v['allow-search'],
    searchTerm: v['search-term'],
    exploreButtons: v['explore-buttons'],
    websockets: v.websockets,
    overwrite: v.overwrite,
    headed: v.headed,
    timeout: int(v.timeout, '--timeout'),
    dryRun: v['dry-run'],
  };
  for (const k of Object.keys(opts)) if (opts[k] === undefined) delete opts[k];

  const say = (m) => process.stderr.write(m + '\n');
  const { manifest, log, outDir } = await crawl(opts, say);

  if (opts.dryRun) {
    const out = {
      dry_run: true,
      base_url: manifest.base_url,
      viewports: manifest.options.viewports,
      states: manifest.options.states,
      routes: manifest.routes.map((r) => ({
        pattern: r.pattern, sources: r.sources, depth: r.depth, example_url: r.example_url,
        planned_screenshots: r.example_url || /:|\*/.test(r.pattern) ? 'yes' : 'no',
      })),
      would_not_do: log.entries.filter((e) => e.type !== 'blocked-request').map(({ ts, ...e }) => e),
    };
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return 0;
  }
  const ro = manifest.read_only;
  say(`\nDone: ${manifest.screenshots.length} screenshots, ${manifest.routes.length} routes -> ${outDir}`);
  say(`Read only: ${ro.blocked_requests} non-GET request(s) blocked, ${ro.skipped_actions} action(s) and ${ro.skipped_links} link(s) skipped (see skipped.jsonl).`);
  return 0;
}
