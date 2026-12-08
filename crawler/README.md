# rea-crawl

A read-only screen crawler for web apps you are already signed in to.

It opens each screen of an app in a real browser, takes full-page screenshots at desktop and phone size, captures a few estimated states (empty, error, loading, modal), and writes a folder a designer can open: `manifest.json`, an `index.html` contact sheet, the screenshots, and a log of everything it refused to do.

It is meant to sit next to REA.

## The gap it fills

REA reads an app's code. It can list the routes, the API calls and the components, and tie each finding to Evidence. What it can't do is show a designer what the screens look like. A route inventory says `/orders/:orderId` exists. It doesn't say what a person sees there, on a phone, with no orders, or when the request fails.

`rea-crawl` takes REA's route inventory, visits those routes in the running app, and attaches REA's Evidence IDs to each screenshot. A designer can go from a picture to the code claim behind it, and from a claim back to the picture.

It also follows same-origin links it finds while crawling, so screens that REA couldn't see (or that no code path names) still get captured. Each route records whether it came from REA, from live navigation, or both.

## Install

Node 20 or newer. One dependency, pinned.

```sh
npm install
npm run install-browser     # downloads Chromium for Playwright
```

By default Playwright keeps browsers in its own cache. Set `PLAYWRIGHT_BROWSERS_PATH` to keep them in a folder of your choice.

## Sessions

The crawler never signs in. It never types a password and never fills a sign-in form. You give it a session that already exists, one of:

- `--storage-state FILE`: a Playwright `storageState` JSON file saved from a signed-in browser. The crawler launches its own browser with those cookies and local storage.
- `--cdp URL`: the CDP endpoint of a browser that is already running and signed in, for example `http://127.0.0.1:9222`. The crawler reads the session out of that browser (cookies, local storage and IndexedDB, in memory only), disconnects straight away, and does the crawl in a separate browser it launches itself. It opens no tab in your browser, doesn't touch your tabs and doesn't close anything. The session is a snapshot taken at the start, so a sign-in that expires mid-crawl isn't refreshed.
- `--anonymous`: no session, for public sites only.

If the first page shows a sign-in form, the run stops with exit code 3 and says so. It does not try to get past it.

To make a `storageState` file, sign in yourself in a Playwright-controlled browser and call `context.storageState({ path })`. The crawler doesn't do this step for you on purpose.

## Usage

```sh
# Local app, signed-in session from a file, REA inventory as the starting point
npx rea-crawl http://localhost:3000/ \
  --storage-state ./session.json \
  --rea-inventory ./routes.json \
  --out ./screens

# Borrow a browser that is already signed in
npx rea-crawl http://localhost:3000/ --cdp http://127.0.0.1:9222 --out ./screens

# See what it would visit and what it would refuse, without writing anything
npx rea-crawl http://localhost:3000/ --storage-state ./session.json --dry-run

# Only the REA routes, no link-following, and not even a page load
npx rea-crawl http://localhost:3000/ --rea-inventory ./routes.json --no-live --dry-run

# Phone only, default and modal states only, small crawl
npx rea-crawl http://localhost:3000/ --storage-state ./session.json \
  --viewports phone --states modal --max-pages 10 --max-depth 1
```

Run `npx rea-crawl --help` for every option. The main ones:

| Option | What it does |
| --- | --- |
| `--rea-inventory FILE` | REA route inventory. Seeds routes and Evidence IDs. |
| `--rea-evidence-id ID` | Add an Evidence ID to every REA route. Repeatable. |
| `--include-system` | Also visit routes REA classed as `system`. Skipped by default. |
| `--max-pages N` / `--max-depth N` | Limits on routes captured and link depth. Defaults 25 and 2. |
| `--no-live` | Use only the base URL and the REA inventory. |
| `--allow-origin URL` | Another origin that top-level navigation may reach. |
| `--viewports LIST` | `desktop`, `phone`, or both. |
| `--states LIST` | `empty,error,loading,modal` (the default screen is always taken). |
| `--allow-search` | Type a term into a search box and press Enter. Needed even with `--states search`. Only done for an input inside a `GET` form. |
| `--explore-buttons` | Also click buttons that don't announce a dialog. The deny-list still applies. |
| `--websockets MODE` | `drop-sends` (default), `block` or `allow`. |
| `--dry-run` | Print the plan as JSON. Writes nothing. |
| `--overwrite` | Replace an existing crawl in `--out`. |

Exit codes: 0 done, 2 bad usage or input, 3 session not signed in, 4 service worker detected (the run was stopped), 1 anything else.

### The REA inventory

`--rea-inventory` reads JSON in any of these shapes:

- the result of REA's `javascript-routes` view (an `items` array of routes with `path`, `classification`, `id` and Evidence IDs),
- an object with a `routes` array,
- a bare array of paths.

Evidence IDs come from two places. An ID on the route itself (`evidence_id`, `evidence_ids`) belongs to that route. A document-level ID (`parent_evidence_id` and similar) covers every route in the inventory, and is attached to each. If the file you saved doesn't carry the parent ID, pass it with `--rea-evidence-id`.

Parameterised routes in any common syntax (`:id`, `[id]`, `{id}`, `<id>`, `$id`, catch-alls) are normalised and matched against live URLs. REA's `/orders/:orderId` and a live `/orders/101` are the same route, and the live URL becomes the example that gets screenshotted. Concrete segments that look like identifiers (numbers, UUIDs, ULIDs, dates, long hashes) are folded to `:id`.

Live pages that fit a REA pattern are matched to it, so their screenshots carry that route's Evidence IDs. A page like `/products/blue-mug` joins REA's `/products/[slug]` as its example. When several patterns fit, the most specific wins: literal segments beat params, params beat catch-alls (`*`, `**`, `[...rest]`). A page that only fits a catch-all stays its own route, so one `/*` does not swallow the whole site, and it inherits the catch-all's Evidence IDs.

## What you get

```
screens/
  manifest.json
  index.html
  skipped.jsonl
  shots/
    home__desktop__default.png
    home__phone__default.png
    orders__id__desktop__error-bad-id.png
    ...
```

`index.html` is a contact sheet with relative image paths, so the folder can be zipped and sent as it is. Each route shows desktop and phone side by side, one row per state, with its REA Evidence IDs and a note for every state that couldn't be captured and why.

`manifest.json` has:

- `routes`: each route's pattern, where it came from (`rea`, `live`, `base`), example URL, status, REA route and Evidence IDs, and `skipped_states`.
- `screenshots`: one entry per image with `file`, `route`, `url`, `final_url`, `viewport` (name, size, device scale factor), `state`, `variant`, `detail`, `http_status`, `title`, `captured_at`, `pixels`, `rea_evidence_ids` and `rea_route_ids`.
- `read_only`: counts of blocked requests, skipped actions and skipped links.

Viewports are desktop at 1440x900 (1x) and phone at 390x844 (3x). Phone screenshots are 1170 pixels wide.

### States

States are estimates. The crawler can't know your app's real empty or error screens, so it produces them by changing what the page sees:

- **default**: the page as loaded, scrolled through once so lazy content appears.
- **empty**: same-origin JSON `GET` responses are returned with arrays emptied and obvious counters set to zero.
- **error**: the app's own data requests are answered with a simulated 500, and parameterised routes are also opened with an id that shouldn't exist. One site-wide not-found path is captured too.
- **loading**: the network is throttled and same-origin data requests are held for a few seconds.
- **modal**: buttons that announce a dialog (`aria-haspopup`, `aria-controls` pointing at a dialog, `data-bs-toggle="modal"` and similar) are clicked, the dialog is captured, then closed. Pass `--explore-buttons` to also click unmarked buttons that pass the deny-list.
- **search**: only with `--allow-search`. `--states search` on its own is refused.

A state with nothing to show (a page that makes no data requests has no empty state) is skipped and listed under that route's "States not captured".

## The read-only guarantee

The aim is that a crawl can't change anything in the app. It rests on four layers, in order of strength. Exactly what is enforced is listed first, then what isn't.

**Where the crawl runs.** Always in a browser context the crawler creates itself, with service workers blocked (`serviceWorkers: 'block'`) and the guard installed on the whole context before any page opens. This is the same for `--storage-state`, `--cdp` and `--anonymous`. A `--cdp` browser is only read from; nothing is browsed inside it. If a service worker shows up anyway, the run stops with exit code 4. That matters because requests a service worker makes skip page-level routing, so they would otherwise get past the guard.

1. **The network layer.** One request handler sits on every request the crawl's pages make. Before anything else it checks the method. Anything other than `GET` or `HEAD` is aborted and written to `skipped.jsonl` as a `blocked-request`. This covers form posts, `fetch`, XHR, `sendBeacon`, and anything a click or a script triggers. Because it is the only handler, no state simulation can answer a request before the check runs.
2. **No typing.** The crawler never types into inputs. The one exception is a search box, only with `--allow-search` (also needed for `--states search`), and only an input inside a `GET` form. A search input outside a form, or in a `POST` form, is left alone and logged.
3. **A deny-list of things it won't click.** Case-insensitive and accent-insensitive, covering English, French, Spanish, German, Portuguese, Italian, Dutch and common Chinese, Japanese and Korean terms (delete, remove, send, pay, buy, submit, save, sign out, cancel subscription, and so on). It checks visible text, `aria-label`, `title`, `value`, `alt`, `name`, `id`, `data-testid` and form actions, and splits camelCase and dashes. Buttons match at the start of a word and links match whole words, so "Payments" as a page name isn't confused with "Pay". Submit and reset buttons, and anything inside a form, are never clicked. A separate deny-list covers URL paths such as logout and delete. Every skipped button and link is logged.
4. **Navigation limits.** Top-level navigation to another origin is blocked unless you pass `--allow-origin`. `window.open` is disabled, and downloads are refused. Service workers are blocked in every mode.

Websocket messages the page sends are dropped by default (`--websockets drop-sends`), and logged. `block` refuses the connection entirely. `allow` leaves them alone.

`--dry-run` lists the routes and every action that would be refused, and writes nothing. It still loads pages with `GET` to find links, unless you also pass `--no-live`.

`skipped.jsonl` has one JSON object per line, with a type of `blocked-request`, `blocked-navigation`, `skipped-action`, `skipped-link`, `skipped-route`, `dropped-websocket-send` or `blocked-websocket`, plus the route, viewport and state it happened in.

### Honest limits

Read-only here means "sends no write requests it can see". It isn't a promise about every app.

- **GET endpoints that change state.** Some apps use `GET /logout` or `GET /items/5/delete`. The network layer allows `GET`. The only protection is the link and path deny-lists, and they are a best effort. A change-state endpoint with an innocent name will be fetched. Run it against a staging copy, or with a throwaway account, when you can.
- **Page loads have side effects.** Visiting a page can still mark a notification as read, bump a view counter, or start a trial clock, all with a `GET`.
- **Websocket sends.** Messages are dropped by `routeWebSocket`, but a page that opens its socket before the guard is attached, or inside a worker, isn't covered. Traffic through other protocols (WebTransport, WebRTC) isn't covered either.
- **CDP mode is a snapshot.** The session is copied out of your browser at the start and used in a fresh one, so the guard covers everything the crawl does. The cost is that anything tied to the live browser rather than its stored state (a hardware key, a session bound to the device, a token that only lives in memory) won't carry over, and you may be asked to sign in again, which stops the run with exit code 3.
- **Other background code.** Service workers are blocked and watched for. Shared workers and other protocols are not separately guarded beyond the websocket handling above.
- **Held and simulated requests.** The loading and empty states fetch the real response first and may alter it. These are reads, but they are real requests.
- **Estimated states.** Empty, error and loading are approximations made by editing responses. A designer should treat them as a prompt, not as the real screens.
- **The deny-list can over-block.** A harmless button called "Send feedback" is skipped. That is the intended side to err on.
- **Hard-to-reach screens.** Anything behind a form, a wizard, a drag, a hover or a keyboard shortcut is not found. Single-page apps whose routes only appear after interaction rely on the REA inventory.
- **Very tall pages.** Phone shots are 3x, so a long page can exceed Chromium's image size limit. The crawler then falls back to a viewport-sized capture and says so in the manifest.
- **One account's view.** The screens show what the session's user can see. Roles you don't hold aren't visible.

## Tests

```sh
npm test
```

The tests run against a small demo app in `test/fixtures`. It has a fake sign-in cookie, a Delete button that POSTs, a Send button, a modal, an error route and traps for state-changing `GET` links. It logs every request it receives. No real site, account or data is used.

They prove, among other things:

- every route is captured at both widths, with the right pixel sizes;
- the manifest ties each screenshot to its route, viewport, state, time and REA Evidence IDs;
- the POSTs the page makes by itself are blocked, logged, and never reach the server (checked in the server's own request log);
- deny-listed buttons are never clicked (checked with a click log on the server);
- unmarked buttons are clicked only with `--explore-buttons`, and the POST that click causes is still blocked;
- a session that isn't signed in stops with exit code 3 without submitting the sign-in form;
- the same guarantees hold in `--cdp` mode, and the borrowed browser is left running;
- a page that registers a service worker which POSTs on every fetch and message never gets that POST to the server, in `--storage-state` mode and in `--cdp` mode where the borrowed browser already has the worker running (a control test shows the same worker does POST without the guard);
- a service worker that appears anyway stops the run;
- search typing needs `--allow-search`, and only happens in a `GET` form.

## License

MIT
