#!/usr/bin/env python3
"""rea-harness runner: one file at a time through REA, with proof of coverage.

Splits a folder (or a file list) into per-file jobs, runs REA once per file
with bounded concurrency, checks every result, resumes from a state file,
merges the per-file ledgers into one findings ledger, and finishes with
COVERAGE.md and coverage.json.

A run is DONE only when every file in scope has a result. Otherwise it is
INCOMPLETE and the exit code is non-zero.

Python 3 standard library only. Run it isolated:

    python3 -I runner/rea_runner.py run --root DIR --out OUT
"""

import argparse
import concurrent.futures
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

SCHEMA_VERSION = 1

# File types REA's JavaScript application analysis reads per file.
SUPPORTED_EXTENSIONS = frozenset(
    [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".html", ".htm"]
)
STATUSES = ("ok", "error", "empty", "skipped")

EXIT_DONE = 0
EXIT_DONE_WITH_ERRORS = 1
EXIT_INCOMPLETE = 2
EXIT_USAGE = 64

# Extra seconds on top of REA's own per-source timeout before the runner kills it.
TIMEOUT_MARGIN_S = 90
PROGRESS_PREFIX = '{"rea_progress"'
SEMVER_RE = re.compile(r"\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.\-]+)?)\b")


class RunnerError(Exception):
    """A setup problem the user can fix (bad path, REA not found)."""


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def file_key(rel):
    """Stable, filesystem-safe name for a relative path."""
    return hashlib.sha256(rel.encode("utf-8")).hexdigest()[:20]


def atomic_write(path, text):
    tmp = "%s.tmp.%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def log(message):
    sys.stderr.write(message + "\n")
    sys.stderr.flush()


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# REA discovery
# ---------------------------------------------------------------------------


def locate_rea(explicit):
    """Return (argv_prefix, version, version_source) for the installed REA.

    The version is read from the installed package, never typed in here.
    """
    candidate = explicit or os.environ.get("REA_BIN") or shutil.which("rea")
    if not candidate:
        raise RunnerError(
            "REA not found. Install rea-agents, put `rea` on PATH, "
            "or pass --rea / set REA_BIN."
        )
    if os.sep in candidate or os.path.exists(candidate):
        real = os.path.realpath(candidate)
    else:
        found = shutil.which(candidate)
        if not found:
            raise RunnerError("REA command not found: %s" % candidate)
        real = os.path.realpath(found)
    if not os.path.isfile(real):
        raise RunnerError("REA entry point is not a file: %s" % real)

    if real.endswith((".mjs", ".js", ".cjs")):
        node = shutil.which("node")
        if not node:
            raise RunnerError("node is required to run %s" % real)
        argv = [node, real]
    else:
        argv = [real]

    version = None
    source = None
    folder = os.path.dirname(real)
    for _ in range(8):
        manifest = os.path.join(folder, "package.json")
        if os.path.isfile(manifest):
            try:
                with open(manifest, encoding="utf-8") as handle:
                    data = json.load(handle)
            except (OSError, ValueError):
                data = {}
            if data.get("name") == "rea-agents" and data.get("version"):
                version = str(data["version"])
                source = "package.json"
                break
        parent = os.path.dirname(folder)
        if parent == folder:
            break
        folder = parent
    if version is None:
        try:
            proc = subprocess.run(
                argv + ["--version"], capture_output=True, text=True, timeout=60
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RunnerError("could not ask REA for its version: %s" % exc)
        match = SEMVER_RE.search(proc.stdout or "")
        if proc.returncode != 0 or not match:
            raise RunnerError("could not read the REA version from `--version`")
        version = match.group(1)
        source = "--version"
    return argv, version, source


def read_pin(pin_file):
    if pin_file and os.path.isfile(pin_file):
        with open(pin_file, encoding="utf-8") as handle:
            text = handle.read().strip()
        return text or None
    return None


# ---------------------------------------------------------------------------
# Inventory and pre-classification
# ---------------------------------------------------------------------------


def to_relative(root, entry):
    """Normalise a file-list entry to a root-relative POSIX path, or None."""
    entry = entry.strip()
    if os.path.isabs(entry):
        entry = os.path.relpath(entry, root)
    entry = os.path.normpath(entry).replace(os.sep, "/")
    if entry == ".." or entry.startswith("../") or entry == ".":
        return None
    return entry


def build_inventory(root, list_path):
    """Return the ordered, de-duplicated list of root-relative file paths."""
    seen = set()
    ordered = []

    def add(rel):
        if rel not in seen:
            seen.add(rel)
            ordered.append(rel)

    if list_path:
        with open(list_path, encoding="utf-8") as handle:
            for line in handle:
                line = line.rstrip("\n")
                if not line.strip() or line.lstrip().startswith("#"):
                    continue
                rel = to_relative(root, line)
                add(rel if rel is not None else "<outside-root>/" + line.strip())
    else:
        for folder, dirs, names in os.walk(root, followlinks=False):
            dirs.sort()
            for name in sorted(names):
                full = os.path.join(folder, name)
                add(os.path.relpath(full, root).replace(os.sep, "/"))
    return ordered


def pre_classify(root, rel, max_bytes):
    """Decide a result without running REA, or return None to run it.

    Returns (status, reason).
    """
    if rel.startswith("<outside-root>/"):
        return "error", "path is outside the root"
    full = os.path.join(root, *rel.split("/"))
    if os.path.islink(full):
        return "skipped", "symlink"
    if not os.path.exists(full):
        return "error", "file not found"
    if not os.path.isfile(full):
        return "skipped", "not a regular file"
    ext = os.path.splitext(rel)[1].lower()
    if ext not in SUPPORTED_EXTENSIONS:
        return "skipped", "unsupported file type (%s)" % (ext or "no extension")
    size = os.path.getsize(full)
    if size == 0:
        return "empty", "zero-byte file"
    if size <= 65536:
        with open(full, "rb") as handle:
            if not handle.read().strip():
                return "empty", "whitespace-only file"
    if max_bytes and size > max_bytes:
        return "skipped", "larger than --max-bytes (%d bytes)" % size
    return None


# ---------------------------------------------------------------------------
# State, ledgers, coverage
# ---------------------------------------------------------------------------


class Workspace:
    """The output folder: state file, per-file ledgers, evidence, reports."""

    def __init__(self, out):
        self.out = out
        self.state_path = os.path.join(out, "state.jsonl")
        self.files_dir = os.path.join(out, "files")
        self.evidence_dir = os.path.join(out, "evidence")
        self.work_dir = os.path.join(out, "work")
        self.merged_path = os.path.join(out, "findings-ledger.jsonl")
        self.coverage_md = os.path.join(out, "COVERAGE.md")
        self.coverage_json = os.path.join(out, "coverage.json")
        self.lock_path = os.path.join(out, ".lock")
        self._lock_handle = None
        self._append_lock = threading.Lock()

    def create(self):
        for folder in (self.out, self.files_dir, self.evidence_dir, self.work_dir):
            os.makedirs(folder, exist_ok=True)

    def acquire(self):
        handle = open(self.lock_path, "w")
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            raise RunnerError(
                "another run is using %s; wait for it or use a different --out"
                % self.out
            )
        self._lock_handle = handle

    def release(self):
        if self._lock_handle is not None:
            self._lock_handle.close()
            self._lock_handle = None

    def ledger_path(self, rel):
        return os.path.join(self.files_dir, file_key(rel) + ".json")

    def evidence_path(self, rel):
        return os.path.join(self.evidence_dir, file_key(rel) + ".json")

    def append_state(self, record):
        line = json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n"
        with self._append_lock:
            with open(self.state_path, "a", encoding="utf-8") as handle:
                handle.write(line)
                handle.flush()
                os.fsync(handle.fileno())

    def load_state(self):
        """Return (results_by_file, runs). A torn last line is ignored."""
        results = {}
        runs = []
        if not os.path.isfile(self.state_path):
            return results, runs
        with open(self.state_path, encoding="utf-8") as handle:
            for line in handle:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                kind = record.get("type")
                if kind == "result" and "file" in record:
                    results[record["file"]] = record
                elif kind in ("run", "run_end"):
                    runs.append(record)
        return results, runs

    def load_ledger(self, rel):
        """Return the per-file ledger if it exists and is valid, else None."""
        try:
            with open(self.ledger_path(rel), encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError):
            return None
        if data.get("file") != rel or data.get("status") not in STATUSES:
            return None
        return data

    def valid_results(self, inventory):
        """Map file -> ledger for every inventory file that has a real result."""
        results, _ = self.load_state()
        valid = {}
        for rel in inventory:
            if rel in results:
                ledger = self.load_ledger(rel)
                if ledger is not None:
                    valid[rel] = ledger
        return valid

    def write_result(self, ledger):
        rel = ledger["file"]
        atomic_write(
            self.ledger_path(rel),
            json.dumps(ledger, sort_keys=True, separators=(",", ":")) + "\n",
        )
        self.append_state(
            {
                "type": "result",
                "file": rel,
                "status": ledger["status"],
                "reason": ledger.get("reason"),
                "at": ledger.get("finished_at"),
            }
        )


def merge_ledgers(workspace, inventory, valid):
    """Merge the per-file ledgers into one findings ledger, in inventory order."""
    lines = []
    for rel in inventory:
        ledger = valid.get(rel)
        if ledger is not None:
            lines.append(json.dumps(ledger, sort_keys=True, separators=(",", ":")))
    atomic_write(workspace.merged_path, "\n".join(lines) + ("\n" if lines else ""))
    return len(lines)


def compute_coverage(inventory, valid, meta):
    counts = {name: 0 for name in STATUSES}
    reasons = {name: {} for name in ("error", "empty", "skipped")}
    errors, skipped, empties = [], [], []
    for rel in inventory:
        ledger = valid.get(rel)
        if ledger is None:
            continue
        status = ledger["status"]
        counts[status] += 1
        reason = ledger.get("reason") or "no reason recorded"
        if status in reasons:
            reasons[status][reason] = reasons[status].get(reason, 0) + 1
        entry = {"file": rel, "reason": reason}
        if status == "error":
            errors.append(entry)
        elif status == "skipped":
            skipped.append(entry)
        elif status == "empty":
            empties.append(entry)
    pending = [rel for rel in inventory if rel not in valid]
    total = len(inventory)
    with_result = total - len(pending)
    complete = total > 0 and not pending
    coverage = {
        "schema_version": SCHEMA_VERSION,
        "status": "DONE" if complete else "INCOMPLETE",
        "complete": complete,
        "totals": {
            "files_in_scope": total,
            "files_with_result": with_result,
            "pending": len(pending),
            "ok": counts["ok"],
            "error": counts["error"],
            "empty": counts["empty"],
            "skipped": counts["skipped"],
        },
        "error_reasons": reasons["error"],
        "empty_reasons": reasons["empty"],
        "skipped_reasons": reasons["skipped"],
        "errors": errors,
        "empty": empties,
        "skipped": skipped,
        "pending_files": pending,
    }
    coverage.update(meta)
    return coverage


def _reason_table(title, reasons, listing, limit):
    if not reasons:
        return []
    lines = ["", "## %s" % title, "", "| Count | Reason |", "|---:|---|"]
    for reason, count in sorted(reasons.items(), key=lambda item: (-item[1], item[0])):
        lines.append("| %d | %s |" % (count, reason.replace("|", "\\|")))
    lines.append("")
    lines.append("First %d files:" % min(limit, len(listing)))
    lines.append("")
    for entry in listing[:limit]:
        lines.append("- `%s`: %s" % (entry["file"], entry["reason"]))
    if len(listing) > limit:
        lines.append("- ... and %d more (full list in coverage.json)" % (len(listing) - limit))
    return lines


def render_coverage_md(cov):
    totals = cov["totals"]
    lines = [
        "# Coverage",
        "",
        "**Status: %s**" % cov["status"],
        "",
        "Files with a result: **%d of %d**" % (totals["files_with_result"], totals["files_in_scope"]),
        "",
        "| Result | Files |",
        "|---|---:|",
        "| ok | %d |" % totals["ok"],
        "| error | %d |" % totals["error"],
        "| empty | %d |" % totals["empty"],
        "| skipped | %d |" % totals["skipped"],
        "| no result yet | %d |" % totals["pending"],
        "",
        "| | |",
        "|---|---|",
        "| REA version | %s (read from %s) |" % (cov["rea"]["version"], cov["rea"]["version_source"]),
        "| Tested against | %s |" % (cov["rea"]["tested_version"] or "not recorded"),
        "| Started | %s |" % cov["started_at"],
        "| First started | %s |" % cov["first_started_at"],
        "| Ended | %s |" % cov["ended_at"],
        "| Concurrency | %s |" % cov["concurrency"],
        "| Root mode | %s |" % cov["root_mode"],
    ]
    if cov.get("stopped_reason"):
        lines.append("| Stopped early | %s |" % cov["stopped_reason"])
    if cov["rea"]["tested_version"] and cov["rea"]["tested_version"] != cov["rea"]["version"]:
        lines += [
            "",
            "> Warning: the installed REA (%s) differs from the version this harness was tested against (%s)."
            % (cov["rea"]["version"], cov["rea"]["tested_version"]),
        ]
    if not cov["complete"]:
        lines += [
            "",
            "> INCOMPLETE: %d of %d files have no result. Run the same command again to resume."
            % (totals["pending"], totals["files_in_scope"]),
        ]
        for rel in cov["pending_files"][:20]:
            lines.append("> - `%s`" % rel)
        if len(cov["pending_files"]) > 20:
            lines.append("> - ... and %d more (full list in coverage.json)" % (len(cov["pending_files"]) - 20))
    lines += _reason_table("Errors", cov["error_reasons"], cov["errors"], 25)
    lines += _reason_table("Skipped", cov["skipped_reasons"], cov["skipped"], 10)
    lines += _reason_table("Empty", cov["empty_reasons"], cov["empty"], 10)
    return "\n".join(lines) + "\n"


def write_reports(workspace, inventory, meta):
    valid = workspace.valid_results(inventory)
    merged = merge_ledgers(workspace, inventory, valid)
    coverage = compute_coverage(inventory, valid, meta)
    coverage["merged_ledger"] = {"path": os.path.basename(workspace.merged_path), "entries": merged}
    atomic_write(workspace.coverage_json, json.dumps(coverage, indent=2, sort_keys=True) + "\n")
    atomic_write(workspace.coverage_md, render_coverage_md(coverage))
    return coverage


# ---------------------------------------------------------------------------
# Running REA on one file
# ---------------------------------------------------------------------------


class ProcessRegistry:
    """Tracks live REA process groups so a stop can kill them."""

    def __init__(self):
        self._lock = threading.Lock()
        self._procs = set()
        self.stopping = threading.Event()

    def add(self, proc):
        with self._lock:
            self._procs.add(proc)

    def remove(self, proc):
        with self._lock:
            self._procs.discard(proc)

    def kill_all(self):
        with self._lock:
            procs = list(self._procs)
        for proc in procs:
            kill_group(proc)


def kill_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, ProcessLookupError):
        pass


def run_command(argv, timeout_s, registry):
    """Run a command in its own process group. Returns (rc, out, err, note)."""
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    registry.add(proc)
    try:
        out, err = proc.communicate(timeout=timeout_s)
        note = "interrupted" if registry.stopping.is_set() and proc.returncode < 0 else None
        return proc.returncode, out, err, note
    except subprocess.TimeoutExpired:
        kill_group(proc)
        out, err = proc.communicate()
        return None, out, err, "timeout"
    finally:
        registry.remove(proc)


def last_message(stderr_bytes):
    text = stderr_bytes.decode("utf-8", "replace") if stderr_bytes else ""
    lines = [l.strip() for l in text.splitlines() if l.strip() and not l.startswith(PROGRESS_PREFIX)]
    return lines[-1][:300] if lines else ""


def parse_json_object(data):
    text = data.decode("utf-8", "replace") if isinstance(data, bytes) else data
    text = text.strip()
    if not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def describe_rea_error(doc):
    code = doc.get("code") or doc.get("category") or "error"
    message = doc.get("message") or doc.get("error") or "REA reported an error"
    detail = ""
    issues = (doc.get("details") or {}).get("issues")
    if issues:
        detail = " " + json.dumps(issues, separators=(",", ":"))[:200]
    return ("REA error %s: %s%s" % (code, message, detail))[:400]


def dig(doc, *path):
    for key in path:
        if not isinstance(doc, dict) or key not in doc:
            return None
        doc = doc[key]
    return doc


def evaluate_summary(doc):
    """Judge a REA summary document. Returns (status, reason, details)."""
    summary = doc.get("summary")
    if not isinstance(summary, dict):
        return "error", "REA output has no summary", {}
    normalized = summary.get("normalized_result")
    stats = dig(normalized, "summary", "statistics")
    if not isinstance(stats, dict):
        return "error", "REA output has no statistics", {}
    coverage = dig(normalized, "summary", "coverage") or {}
    syntax = dig(coverage, "static_sources", "syntax") or {}
    details = {
        "parent_evidence_id": dig(normalized, "parent_evidence_id"),
        "statistics": stats,
        "syntax": syntax,
        "application_coverage": dig(coverage, "application", "status"),
        "semantic_coverage": dig(coverage, "semantic", "status"),
    }
    if not details["parent_evidence_id"]:
        return "error", "REA output has no parent evidence id", details
    failures = max(int(stats.get("parse_failures") or 0), int(syntax.get("failed") or 0))
    if failures:
        return "error", "parse failure (%d)" % failures, details
    if int(stats.get("invalid_utf8_files") or 0):
        return "error", "invalid UTF-8 in source", details
    if int(stats.get("skipped_javascript_files") or 0):
        return "error", "REA skipped the file", details
    if not int(stats.get("parsed_javascript_files") or 0) and not int(stats.get("findings") or 0):
        return "empty", "REA found no JavaScript to analyze", details
    return "ok", None, details


class Job:
    def __init__(self, rel, args, rea_argv, workspace, registry):
        self.rel = rel
        self.args = args
        self.rea_argv = rea_argv
        self.workspace = workspace
        self.registry = registry

    def stage_root(self):
        """Return (root_for_rea, cleanup_dir)."""
        if self.args.root_mode == "shared":
            return self.args.root, None
        scratch = tempfile.mkdtemp(prefix="job-", dir=self.workspace.work_dir)
        source = os.path.join(self.args.root, *self.rel.split("/"))
        target = os.path.join(scratch, *self.rel.split("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        try:
            os.link(source, target)
        except OSError:
            shutil.copyfile(source, target)
        return scratch, scratch

    def run(self):
        """Return a ledger dict, or None when the run was interrupted."""
        started = time.time()
        source = os.path.join(self.args.root, *self.rel.split("/"))
        ledger = {
            "schema_version": SCHEMA_VERSION,
            "file": self.rel,
            "bytes": os.path.getsize(source),
            "sha256": sha256_of(source),
            "rea_version": self.args.rea_version,
        }
        stage = None
        try:
            root, stage = self.stage_root()
            evidence = self.workspace.evidence_path(self.rel)
            if os.path.exists(evidence):
                os.remove(evidence)
            argv = self.rea_argv + [
                "analyze-javascript-application", root,
                "--source-path", self.rel,
                "--detail", "summary",
                "--evidence_output", evidence,
                "--max-heap-mb", str(self.args.max_heap_mb),
                "--analysis-timeout-ms", str(self.args.timeout_ms),
                "--json",
            ] + list(self.args.rea_arg or [])
            budget = self.args.timeout_ms / 1000.0 + TIMEOUT_MARGIN_S
            rc, out, err, note = run_command(argv, budget, self.registry)
            if note == "interrupted":
                return None
            status, reason, details = self.judge(rc, out, err, note, evidence)
            if status == "ok" and self.args.routes:
                status, reason, extra = self.fetch_routes(details, evidence)
                details.update(extra)
            ledger.update(details)
            if status in ("ok", "empty") and not self.args.keep_evidence:
                if os.path.exists(evidence):
                    os.remove(evidence)
            elif status == "error" and os.path.exists(evidence):
                os.remove(evidence)
            if status in ("ok", "empty") and self.args.keep_evidence and os.path.exists(evidence):
                ledger["evidence_bundle"] = "evidence/" + os.path.basename(evidence)
            ledger["status"] = status
            ledger["reason"] = reason
        finally:
            if stage:
                shutil.rmtree(stage, ignore_errors=True)
        ledger["seconds"] = round(time.time() - started, 2)
        ledger["finished_at"] = utc_now()
        return ledger

    def judge(self, rc, out, err, note, evidence):
        if note == "timeout":
            return "error", "timeout after %d s" % int(self.args.timeout_ms / 1000 + TIMEOUT_MARGIN_S), {}
        doc = parse_json_object(out)
        if doc is not None and "error" in doc:
            return "error", describe_rea_error(doc), {}
        if rc != 0:
            tail = last_message(err)
            return "error", "REA exited with code %s%s" % (rc, (": " + tail) if tail else ""), {}
        if doc is None:
            return "error", "REA output is not valid JSON", {}
        status, reason, details = evaluate_summary(doc)
        if status != "error" and self.args.keep_evidence and not os.path.isfile(evidence):
            return "error", "REA did not write the evidence bundle", details
        return status, reason, details

    def fetch_routes(self, details, evidence):
        """Page REA's route view with REA's own inspect-analysis-view."""
        request = {
            "source": {"kind": "retained-evidence", "evidence_id": details["parent_evidence_id"]},
            "view": {
                "kind": "javascript-routes",
                "collection": "routes",
                "fields": ["path", "confidence"],
                "limit": self.args.routes,
            },
        }
        argv = self.rea_argv + [
            "inspect-analysis-view", json.dumps(request),
            "--evidence-bundle", evidence, "--json",
        ]
        rc, out, err, note = run_command(argv, 300, self.registry)
        doc = parse_json_object(out)
        if note or rc != 0 or doc is None or "error" in doc:
            why = describe_rea_error(doc) if doc and "error" in doc else (note or last_message(err) or "no output")
            return "error", "routes view failed: %s" % why, {}
        normalized = doc.get("normalized_result") or {}
        coverage = normalized.get("coverage") or {}
        return "ok", None, {
            "routes": {
                "items": normalized.get("items") or [],
                "total": coverage.get("total"),
                "next_offset": coverage.get("next_offset"),
            }
        }


# ---------------------------------------------------------------------------
# The run
# ---------------------------------------------------------------------------


def parse_rerun(value):
    if value is None:
        return set()
    if value == "all":
        return set(STATUSES)
    chosen = set(part.strip() for part in value.split(",") if part.strip())
    unknown = chosen - set(STATUSES)
    if unknown:
        raise RunnerError("--rerun takes all or a list of: %s" % ", ".join(STATUSES))
    return chosen


def free_gib(path):
    usage = shutil.disk_usage(path)
    return usage.free / float(1 << 30)


def execute(args):
    root = os.path.abspath(args.root)
    if not os.path.isdir(root):
        raise RunnerError("--root is not a folder: %s" % args.root)
    args.root = root
    if args.concurrency < 1:
        raise RunnerError("--concurrency must be at least 1")
    rerun = parse_rerun(args.rerun)

    rea_argv, version, version_source = locate_rea(args.rea)
    args.rea_version = version
    pin = read_pin(args.pin_file)
    if args.strict_version and pin and pin != version:
        raise RunnerError("installed REA %s does not match the tested version %s" % (version, pin))

    inventory = build_inventory(root, args.files)
    if not inventory:
        raise RunnerError("no files in scope")

    workspace = Workspace(os.path.abspath(args.out))
    workspace.create()
    workspace.acquire()
    try:
        return run_locked(args, workspace, root, inventory, rerun, rea_argv, version, version_source, pin)
    finally:
        workspace.release()


def run_locked(args, workspace, root, inventory, rerun, rea_argv, version, version_source, pin):
    started_at = utc_now()
    workspace.append_state(
        {
            "type": "run", "started_at": started_at, "rea_version": version,
            "concurrency": args.concurrency, "root_mode": args.root_mode,
        }
    )
    registry = ProcessRegistry()
    stop_reason = {"value": None}

    def request_stop(reason):
        if stop_reason["value"] is None:
            stop_reason["value"] = reason
        registry.stopping.set()
        registry.kill_all()

    def on_signal(signum, _frame):
        request_stop("interrupted by signal %d" % signum)

    previous = {
        signal.SIGINT: signal.signal(signal.SIGINT, on_signal),
        signal.SIGTERM: signal.signal(signal.SIGTERM, on_signal),
    }

    valid = workspace.valid_results(inventory)
    todo = []
    for rel in inventory:
        ledger = valid.get(rel)
        if ledger is None or ledger["status"] in rerun:
            todo.append(rel)
    log("rea-harness runner: REA %s, %d files in scope, %d with a result, %d to run"
        % (version, len(inventory), len(valid), len(todo)))

    finished = {"n": 0}

    def record(ledger):
        workspace.write_result(ledger)
        finished["n"] += 1
        if finished["n"] % 100 == 0:
            log("  %d files done this run" % finished["n"])

    # Results that need no REA call are recorded immediately.
    to_run = []
    for rel in todo:
        pre = pre_classify(root, rel, args.max_bytes)
        if pre is None:
            to_run.append(rel)
            continue
        status, reason = pre
        entry = {
            "schema_version": SCHEMA_VERSION, "file": rel, "status": status,
            "reason": reason, "rea_version": version, "finished_at": utc_now(),
        }
        full = os.path.join(root, *rel.split("/"))
        if os.path.isfile(full) and not os.path.islink(full):
            entry["bytes"] = os.path.getsize(full)
        record(entry)

    in_flight = {}
    queue = iter(to_run)
    exhausted = False
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        while True:
            while (not exhausted and not registry.stopping.is_set()
                   and len(in_flight) < args.concurrency):
                if free_gib(workspace.out) < args.min_free_gb:
                    request_stop("free disk space fell below %s GiB" % args.min_free_gb)
                    break
                try:
                    rel = next(queue)
                except StopIteration:
                    exhausted = True
                    break
                job = Job(rel, args, rea_argv, workspace, registry)
                in_flight[pool.submit(job.run)] = rel
            if not in_flight:
                break
            done, _ = concurrent.futures.wait(
                list(in_flight), return_when=concurrent.futures.FIRST_COMPLETED
            )
            for future in done:
                rel = in_flight.pop(future)
                try:
                    ledger = future.result()
                except Exception as exc:  # a bug in a job must not hide as success
                    ledger = {
                        "schema_version": SCHEMA_VERSION, "file": rel, "status": "error",
                        "reason": "runner exception: %s" % exc, "rea_version": version,
                        "finished_at": utc_now(),
                    }
                if ledger is not None:
                    record(ledger)

    for signum, handler in previous.items():
        signal.signal(signum, handler)
    shutil.rmtree(workspace.work_dir, ignore_errors=True)
    ended_at = utc_now()
    workspace.append_state({"type": "run_end", "ended_at": ended_at, "stopped_reason": stop_reason["value"]})
    _, runs = workspace.load_state()
    firsts = [r["started_at"] for r in runs if r.get("type") == "run" and r.get("started_at")]
    meta = {
        "root": root,
        "rea": {"version": version, "version_source": version_source, "tested_version": pin},
        "started_at": started_at,
        "first_started_at": min(firsts) if firsts else started_at,
        "ended_at": ended_at,
        "concurrency": args.concurrency,
        "root_mode": args.root_mode,
        "stopped_reason": stop_reason["value"],
        "rerun": sorted(rerun),
    }
    coverage = write_reports(workspace, inventory, meta)
    return finish(coverage, args)


def finish(coverage, args):
    totals = coverage["totals"]
    log("%s: %d of %d files have a result (ok %d, error %d, empty %d, skipped %d, pending %d)"
        % (coverage["status"], totals["files_with_result"], totals["files_in_scope"],
           totals["ok"], totals["error"], totals["empty"], totals["skipped"], totals["pending"]))
    if not coverage["complete"]:
        return EXIT_INCOMPLETE
    if args.fail_on_error and totals["error"]:
        return EXIT_DONE_WITH_ERRORS
    return EXIT_DONE


def report_only(args):
    """Rebuild the merged ledger and coverage from the state file, no REA calls."""
    root = os.path.abspath(args.root)
    if not os.path.isdir(root):
        raise RunnerError("--root is not a folder: %s" % args.root)
    inventory = build_inventory(root, args.files)
    if not inventory:
        raise RunnerError("no files in scope")
    workspace = Workspace(os.path.abspath(args.out))
    if not os.path.isfile(workspace.state_path):
        raise RunnerError("no state file in %s" % args.out)
    workspace.acquire()
    try:
        return report_locked(args, workspace, root, inventory)
    finally:
        workspace.release()


def report_locked(args, workspace, root, inventory):
    _, runs = workspace.load_state()
    starts = [r for r in runs if r.get("type") == "run"]
    if not starts:
        raise RunnerError("state file has no run record")
    ends = [r for r in runs if r.get("type") == "run_end"]
    last = starts[-1]
    now = utc_now()
    meta = {
        "root": root,
        "rea": {
            "version": last.get("rea_version", "unknown"),
            "version_source": "state file",
            "tested_version": read_pin(args.pin_file),
        },
        "started_at": last["started_at"],
        "first_started_at": min(r["started_at"] for r in starts),
        "ended_at": ends[-1]["ended_at"] if ends else now,
        "concurrency": last.get("concurrency"),
        "root_mode": last.get("root_mode"),
        "stopped_reason": ends[-1].get("stopped_reason") if ends else None,
        "rerun": [],
    }
    return finish(write_reports(workspace, inventory, meta), args)


def default_pin_file():
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(os.path.dirname(here), "rea-version.txt")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="rea_runner.py",
        description="Run REA once per file, check every result, resume, and prove coverage.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p):
        p.add_argument("--root", required=True, help="folder holding the files")
        p.add_argument("--files", help="text file listing the files to run, one per line, relative to --root (default: every file under --root)")
        p.add_argument("--out", required=True, help="output folder (state, ledgers, COVERAGE.md, coverage.json)")
        p.add_argument("--pin-file", default=default_pin_file(), help="file holding the REA version this harness was tested against")
        p.add_argument("--fail-on-error", action="store_true", help="exit 1 when the run is DONE but some files errored")

    run = sub.add_parser("run", help="run REA over the files, resuming where a previous run stopped")
    common(run)
    run.add_argument("--concurrency", type=int, default=4, help="files analyzed at once (default 4)")
    run.add_argument("--rea", help="path to the rea command (default: $REA_BIN, then `rea` on PATH)")
    run.add_argument("--rerun", nargs="?", const="all", metavar="STATUSES", help="redo files that already have a result: all, or a list such as error,empty")
    run.add_argument("--root-mode", choices=("isolated", "shared"), default="isolated",
                     help="isolated: each job gets a private root holding just its file (fast, default). shared: REA inventories the whole root for every file (slow on big trees)")
    run.add_argument("--routes", type=int, default=0, metavar="N", help="also record the first N static routes per file, using REA's own paging")
    run.add_argument("--timeout-ms", type=int, default=300000, help="REA per-source analysis timeout (default 300000)")
    run.add_argument("--max-heap-mb", type=int, default=1024, help="REA analyzer heap in MiB (default 1024)")
    run.add_argument("--max-bytes", type=int, default=0, help="skip files larger than this many bytes (default: no limit)")
    run.add_argument("--min-free-gb", type=float, default=5.0, help="stop starting new files when free disk space on --out falls below this (default 5)")
    run.add_argument("--no-evidence", dest="keep_evidence", action="store_false", help="delete each file's evidence bundle after its ledger is written")
    run.add_argument("--strict-version", action="store_true", help="refuse to run when the installed REA differs from the pinned version")
    run.add_argument("--rea-arg", action="append", metavar="ARG", help="extra argument passed to REA's analyze command (repeatable, use --rea-arg=--flag)")
    run.set_defaults(keep_evidence=True)

    rep = sub.add_parser("report", help="rebuild the merged ledger and coverage from the state file without running REA")
    common(rep)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.command == "run":
            return execute(args)
        return report_only(args)
    except RunnerError as exc:
        log("error: %s" % exc)
        return EXIT_USAGE


if __name__ == "__main__":
    sys.exit(main())
