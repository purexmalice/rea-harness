# rea-harness

Open-source add-ons that sit around [REA](https://github.com/morluto/rea) (`rea-agents` on npm). They fill gaps you hit when you point REA at something big. They wrap REA, never change it, and each new REA release slots in.

Tested with REA <!-- rea-version -->7.0.0<!-- /rea-version -->. The pin lives in [`rea-version.txt`](rea-version.txt).

| Tool | Gap it fills |
|---|---|
| [One-file-at-a-time runner](#one-file-at-a-time-runner) | REA analyzes one application per call. Point it at thousands of bundle files and you need per-file jobs, resume, and proof that every file was covered. |
| [Screen crawler](#screen-crawler) | REA reads an app's code but can't show a designer what its screens look like. The crawler captures them read-only and ties each screenshot to REA's Evidence. |

## One-file-at-a-time runner

`runner/rea_runner.py` takes a folder (or a list of files) and runs REA's `analyze-javascript-application` once per file.

Why it exists:

- **Size.** One call over a huge bundle hits time and memory limits. One file per call stays small and fails alone.
- **Speed.** REA inventories its whole input root on every call. In a 14,000-file test tree, one file took about 48 seconds that way and about 2 seconds with a private root. The runner gives each job a private root by default.
- **Honest finish.** An earlier driver marked a run "done" at 53 of 11,428 files without checking. The runner is DONE only when every file in scope has a checked result. Anything else is INCOMPLETE and exits non-zero.

What it does:

1. Splits the root (or your file list) into per-file jobs.
2. Runs REA once per file, 4 at a time by default.
3. Checks each result. A file is `ok`, `error`, `empty` or `skipped`, always with a reason.
4. Writes every result to a state file. Run the same command again and it resumes. Files that already have a result are never redone unless you pass `--rerun`.
5. Merges the per-file ledgers into one findings ledger.
6. Ends with `COVERAGE.md` and `coverage.json`: files X of Y, ok, errors with reasons, skipped with reasons, the REA version (read from the installed package), start and end times.

It uses paging REA already has. Each file's complete Evidence is kept as a bundle, and the ledger holds the compact answer. To page deeper, use REA's own `inspect-analysis-view` against that bundle (see [Paging a file's Evidence](#paging-a-files-evidence)).

### Install

You need Python 3.8 or newer (standard library only, Linux or macOS) and Node.js as REA requires.

```sh
git clone <this repository> rea-harness
cd rea-harness
npm install --prefix ./tools "rea-agents@$(cat rea-version.txt)"
```

Point the runner at REA with `--rea`, the `REA_BIN` environment variable, or by having `rea` on your `PATH`:

```sh
export REA_BIN="$PWD/tools/node_modules/.bin/rea"
```

### Use

Run it isolated (`-I`) so nothing in the current folder is imported:

```sh
python3 -I runner/rea_runner.py run --root ./bundle --out ./out
```

A file list instead of the whole folder (one path per line, relative to `--root`, `#` comments allowed):

```sh
python3 -I runner/rea_runner.py run --root ./bundle --files ./files.txt --out ./out --concurrency 4
```

Stopped, killed, or rebooted? Run the same command again. It picks up where it stopped.

Redo some results:

```sh
python3 -I runner/rea_runner.py run --root ./bundle --out ./out --rerun error,empty   # chosen statuses
python3 -I runner/rea_runner.py run --root ./bundle --out ./out --rerun               # everything
```

Rebuild the merged ledger and coverage from the state file without running REA:

```sh
python3 -I runner/rea_runner.py report --root ./bundle --out ./out
```

For a long run, keep it alive on a Linux box with a memory cap:

```sh
systemd-run --user --unit=rea-run --scope -p MemoryMax=16G nice -n 10 \
  python3 -I runner/rea_runner.py run --root ./bundle --out ./out
```

### Options

| Option | Default | Meaning |
|---|---|---|
| `--root DIR` | required | Folder holding the files. |
| `--files LIST` | every file under `--root` | Files to run, one per line, relative to `--root`. |
| `--out DIR` | required | Output folder. |
| `--concurrency N` | 4 | Files analyzed at once. |
| `--rea PATH` | `$REA_BIN`, then `rea` on `PATH` | The REA command. |
| `--rerun [STATUSES]` | off | Redo `all`, or a list such as `error,empty`. |
| `--root-mode` | `isolated` | `isolated` gives each job a private root holding just its file. `shared` hands REA the whole root every time (slow on big trees). |
| `--routes N` | 0 | Also record each file's first N static routes, through REA's route view. |
| `--timeout-ms` | 300000 | REA's per-source timeout. The runner kills a job 90 seconds after it. |
| `--max-heap-mb` | 1024 | REA analyzer heap, per job. |
| `--max-bytes N` | no limit | Skip bigger files, recorded as skipped. |
| `--min-free-gb` | 5 | Stop starting files when free disk space falls below this. The run reports INCOMPLETE. |
| `--no-evidence` | off | Delete each file's Evidence bundle once its ledger is written. |
| `--strict-version` | off | Refuse to run when REA differs from `rea-version.txt`. |
| `--rea-arg=--flag` | none | Pass an extra flag to REA's analyze command. Repeatable. |
| `--fail-on-error` | off | Exit 1 when the run is DONE but some files errored. |

### How a file is judged

| Result | When |
|---|---|
| `ok` | REA returned valid output, with no error field and no parse failures. |
| `error` | REA exited non-zero, printed an error, printed something that is not valid output, timed out, reported a parse failure, or the file is missing or outside the root. The reason says which. |
| `empty` | The file is zero bytes or whitespace only, or REA found no JavaScript in it. |
| `skipped` | Not a file type REA reads here (`.js .mjs .cjs .jsx .ts .tsx .mts .cts .html .htm`), a symlink, or over `--max-bytes`. |

### Outputs

```
out/
  COVERAGE.md              human summary: DONE or INCOMPLETE, X of Y, reasons
  coverage.json            the same, machine readable, with full lists
  findings-ledger.jsonl    one line per file with a result, in input order
  state.jsonl              append-only log; this is what resume reads
  files/<key>.json         one ledger per file
  evidence/<key>.json      REA's complete Evidence bundle per file
```

The run is **DONE** only when every file in scope has a result. Otherwise it is **INCOMPLETE**, `COVERAGE.md` lists what is missing, and the exit code says so:

| Exit code | Meaning |
|---|---|
| 0 | DONE |
| 1 | DONE, but some files errored (only with `--fail-on-error`) |
| 2 | INCOMPLETE: some files have no result yet |
| 64 | Setup problem: bad path, REA not found, another run using the same `--out` |

A ledger entry looks like this:

```json
{"file":"app/main.js","status":"ok","reason":null,"bytes":2048,"sha256":"...","rea_version":"7.0.0",
 "statistics":{"findings":12,"parsed_javascript_files":1,"parse_failures":0},
 "parent_evidence_id":"ev_...","evidence_bundle":"evidence/<key>.json","seconds":2.3}
```

### Paging a file's Evidence

Use REA's own view and paging on the bundle the runner kept, with the `parent_evidence_id` from the ledger entry:

```sh
rea inspect-analysis-view '{"source":{"kind":"retained-evidence","evidence_id":"ev_..."},"view":{"kind":"javascript-routes","collection":"routes","fields":["path","confidence"],"offset":0,"limit":20}}' \
  --evidence-bundle out/evidence/<key>.json --json
```

Follow `coverage.next_offset` in the reply for the next page.

### Tests

```sh
python3 -I -m unittest discover -s runner/tests -v
```

The tests use small demo fixtures written for this repo: three tiny bundles, a nested file, one broken file, one empty file and one non-source file. Most tests run against a test double for `rea`. To run the real REA over the same fixtures:

```sh
REA_BIN="$PWD/tools/node_modules/.bin/rea" python3 -I -m unittest discover -s runner/tests -v
```

## Screen crawler

`crawler/` holds `rea-crawl`, a read-only crawler that opens each screen of a web app you're already signed in to and writes a folder a designer can open: full-page screenshots at desktop and phone size, a few estimated states (empty, error, loading, modal), a `manifest.json` and an `index.html` contact sheet.

The gap: REA reads an app's code and can list its routes, API calls and components, each tied to Evidence. It can't show what anyone sees on those screens. `rea-crawl` takes REA's route inventory, visits those routes in the running app, and attaches the Evidence IDs to each screenshot. A designer can go from a picture to the code claim behind it, and back. It also follows same-origin links, so screens REA couldn't see still get captured.

It never signs in. You hand it a session that already exists.

The read-only guarantee:

- **A browser the crawler owns.** The crawl always runs in a fresh browser context with service workers blocked, never inside your browser. With `--cdp` it only reads your session out and disconnects. If a service worker appears anyway, the run stops.
- **Network layer.** Every request the crawl makes passes one handler on that context. Anything but `GET` or `HEAD` is aborted and logged.
- **No typing, no risky clicks.** It never types into inputs (a search box in a GET form only, and only with `--allow-search`) and won't click anything on its multi-language deny-list, like delete, send, pay or sign out.
- **Navigation limits.** Other origins, popups and downloads are blocked.

The limits, stated plainly: read-only means "sends no write requests it can see". A `GET` that changes state, or a page load with side effects, still goes through, so use a staging copy or a throwaway account when you can. Websocket sends are dropped, but other protocols aren't covered. A `--cdp` run copies your session at the start, so anything that only lives in the live browser won't carry over. The empty, error and loading states are estimates made by editing responses.

Full options, outputs and limits: [`crawler/README.md`](crawler/README.md).

## TODO

- Route keys: the slug and catch-all matching used to key routes (`addRoute` in `crawler/src/crawler.mjs`, `crawler/src/routes.mjs`) is a gate follow-up that hasn't been reworked yet. Routes may merge or split in odd cases. Not related to the read-only guard.

## Staying current with REA

`rea-version.txt` pins the REA version this repo was tested with. Every week a workflow checks npm for a newer `rea-agents` and runs the tests against it. If they pass, it opens a pull request that bumps the pin. If they fail, it opens an issue with a link to the run.

## Credit

All reverse engineering here is done by [REA](https://github.com/morluto/rea), MIT licensed. This repo only wraps it and is not affiliated with its authors. See [LICENSE](LICENSE).

## License

MIT, see [LICENSE](LICENSE).
