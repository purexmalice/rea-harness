"""Tests for the one-file-at-a-time runner.

Most tests run the real runner against a test double for `rea`
(fixtures/fake-rea). One integration test runs the real REA when REA_BIN
points at it; it is skipped otherwise.

    python3 -I -m unittest discover -s runner/tests -v
"""

import importlib.util
import json
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures")
DEMO = os.path.join(FIXTURES, "demo")
FAKE_REA = os.path.join(FIXTURES, "fake-rea", "bin", "rea")

spec = importlib.util.spec_from_file_location(
    "rea_runner", os.path.join(os.path.dirname(HERE), "rea_runner.py")
)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def read_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def read_lines(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as handle:
        return [line.rstrip("\n") for line in handle if line.strip()]


class RunnerCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="rea-harness-test-")
        self.root = os.path.join(self.tmp, "root")
        self.out = os.path.join(self.tmp, "out")
        self.calls = os.path.join(self.tmp, "calls.log")
        shutil.copytree(DEMO, self.root)
        os.environ["FAKE_REA_LOG"] = self.calls
        os.environ.pop("FAKE_REA_ROUTES_FAIL", None)

    def tearDown(self):
        os.environ.pop("FAKE_REA_LOG", None)
        os.environ.pop("FAKE_REA_ROUTES_FAIL", None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_runner(self, *extra, command="run", rea=FAKE_REA):
        argv = [command, "--root", self.root, "--out", self.out, "--pin-file", os.path.join(self.tmp, "none")]
        if command == "run":
            argv += ["--rea", rea]
        return runner.main(argv + list(extra))

    def coverage(self):
        return read_json(os.path.join(self.out, "coverage.json"))

    def analyze_calls(self):
        return [l for l in read_lines(self.calls) if l.startswith("analyze")]


def slurp(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


class CoverageMathTests(unittest.TestCase):
    META = {"rea": {"version": "1.2.3", "version_source": "package.json", "tested_version": "1.2.3"},
            "started_at": "t0", "first_started_at": "t0", "ended_at": "t1",
            "concurrency": 4, "root_mode": "isolated", "stopped_reason": None}

    def ledgers(self, statuses):
        return {name: {"file": name, "status": status, "reason": reason}
                for name, status, reason in statuses}

    def test_counts_add_up_and_done(self):
        inventory = ["a.js", "b.js", "c.js", "d.js", "e.txt"]
        valid = self.ledgers([
            ("a.js", "ok", None), ("b.js", "error", "parse failure (1)"),
            ("c.js", "empty", "zero-byte file"), ("d.js", "ok", None),
            ("e.txt", "skipped", "unsupported file type (.txt)")])
        cov = runner.compute_coverage(inventory, valid, self.META)
        totals = cov["totals"]
        self.assertEqual(cov["status"], "DONE")
        self.assertTrue(cov["complete"])
        self.assertEqual((totals["files_in_scope"], totals["files_with_result"], totals["pending"]), (5, 5, 0))
        self.assertEqual((totals["ok"], totals["error"], totals["empty"], totals["skipped"]), (2, 1, 1, 1))
        self.assertEqual(totals["ok"] + totals["error"] + totals["empty"] + totals["skipped"], totals["files_in_scope"])
        self.assertEqual(cov["error_reasons"], {"parse failure (1)": 1})
        self.assertEqual(cov["errors"], [{"file": "b.js", "reason": "parse failure (1)"}])

    def test_missing_results_make_it_incomplete(self):
        inventory = ["f%d.js" % i for i in range(11428)]
        valid = self.ledgers([("f%d.js" % i, "ok", None) for i in range(53)])
        cov = runner.compute_coverage(inventory, valid, self.META)
        self.assertEqual(cov["status"], "INCOMPLETE")
        self.assertFalse(cov["complete"])
        self.assertEqual(cov["totals"]["files_with_result"], 53)
        self.assertEqual(cov["totals"]["pending"], 11428 - 53)
        self.assertIn("Files with a result: **53 of 11428**", runner.render_coverage_md(cov))
        self.assertIn("INCOMPLETE", runner.render_coverage_md(cov))

    def test_empty_scope_is_never_done(self):
        cov = runner.compute_coverage([], {}, self.META)
        self.assertEqual(cov["status"], "INCOMPLETE")

    def test_results_outside_the_scope_do_not_count(self):
        cov = runner.compute_coverage(["a.js"], self.ledgers([("zzz.js", "ok", None)]), self.META)
        self.assertEqual(cov["totals"]["ok"], 0)
        self.assertEqual(cov["status"], "INCOMPLETE")


class RepoTests(unittest.TestCase):
    def test_readme_names_the_pinned_version(self):
        repo = os.path.dirname(os.path.dirname(HERE))
        pin = runner.read_pin(os.path.join(repo, "rea-version.txt"))
        self.assertRegex(pin, r"^\d+\.\d+\.\d+$")
        with open(os.path.join(repo, "README.md"), encoding="utf-8") as handle:
            readme = handle.read()
        self.assertIn("<!-- rea-version -->%s<!-- /rea-version -->" % pin, readme)


class PathTests(unittest.TestCase):
    def test_to_relative(self):
        self.assertEqual(runner.to_relative("/r", "a/b.js"), "a/b.js")
        self.assertEqual(runner.to_relative("/r", "./a//b.js"), "a/b.js")
        self.assertEqual(runner.to_relative("/r", "/r/a/b.js"), "a/b.js")
        self.assertIsNone(runner.to_relative("/r", "../x.js"))
        self.assertIsNone(runner.to_relative("/r", "/elsewhere/x.js"))

    def test_file_key_is_stable_and_safe(self):
        key = runner.file_key("a/very/" + "long/" * 80 + "name.js")
        self.assertEqual(key, runner.file_key("a/very/" + "long/" * 80 + "name.js"))
        self.assertRegex(key, r"^[0-9a-f]{20}$")


class PreClassifyTests(RunnerCase):
    def test_classes(self):
        self.assertIsNone(runner.pre_classify(self.root, "bundle-iife.js", 0))
        self.assertEqual(runner.pre_classify(self.root, "empty.js", 0), ("empty", "zero-byte file"))
        self.assertEqual(runner.pre_classify(self.root, "notes.txt", 0)[0], "skipped")
        self.assertEqual(runner.pre_classify(self.root, "missing.js", 0), ("error", "file not found"))
        self.assertEqual(runner.pre_classify(self.root, "bundle-iife.js", 10)[0], "skipped")
        with open(os.path.join(self.root, "blank.js"), "w") as handle:
            handle.write("  \n\t\n")
        self.assertEqual(runner.pre_classify(self.root, "blank.js", 0), ("empty", "whitespace-only file"))
        os.symlink(os.path.join(self.root, "bundle-iife.js"), os.path.join(self.root, "link.js"))
        self.assertEqual(runner.pre_classify(self.root, "link.js", 0), ("skipped", "symlink"))


class EndToEndTests(RunnerCase):
    def test_full_run_is_done_and_every_file_has_a_result(self):
        self.assertEqual(self.run_runner("--concurrency", "3"), 0)
        cov = self.coverage()
        totals = cov["totals"]
        self.assertEqual(cov["status"], "DONE")
        self.assertEqual(totals["files_in_scope"], 7)
        self.assertEqual(totals["files_with_result"], 7)
        self.assertEqual((totals["ok"], totals["error"], totals["empty"], totals["skipped"]), (4, 1, 1, 1))
        self.assertEqual(cov["errors"], [{"file": "broken.js", "reason": "parse failure (1)"}])
        self.assertEqual(cov["rea"]["version"], "0.0.0-fake")
        self.assertEqual(cov["rea"]["version_source"], "package.json")
        self.assertTrue(cov["started_at"] and cov["ended_at"])
        md = slurp(os.path.join(self.out, "COVERAGE.md"))
        self.assertIn("**Status: DONE**", md)
        self.assertIn("7 of 7", md)
        self.assertIn("0.0.0-fake", md)

    def test_merged_ledger_has_one_entry_per_file_in_order(self):
        self.run_runner()
        merged = [json.loads(l) for l in read_lines(os.path.join(self.out, "findings-ledger.jsonl"))]
        self.assertEqual([m["file"] for m in merged], sorted(m["file"] for m in merged))
        self.assertEqual(len(merged), 7)
        by_file = {m["file"]: m for m in merged}
        self.assertEqual(by_file["bundle-esm.mjs"]["status"], "ok")
        self.assertEqual(by_file["bundle-esm.mjs"]["statistics"]["findings"], 3)
        self.assertEqual(by_file["empty.js"]["reason"], "zero-byte file")
        self.assertEqual(by_file["notes.txt"]["status"], "skipped")
        self.assertEqual(by_file["sub/nested.js"]["status"], "ok")
        self.assertEqual(len(by_file["bundle-iife.js"]["sha256"]), 64)
        self.assertTrue(os.path.isfile(os.path.join(self.out, by_file["bundle-iife.js"]["evidence_bundle"])))

    def test_resume_never_redoes_files_with_results(self):
        self.run_runner()
        first = len(self.analyze_calls())
        self.assertEqual(first, 5)  # 4 ok files plus broken.js; empty and skipped need no REA
        self.assertEqual(self.run_runner(), 0)
        self.assertEqual(len(self.analyze_calls()), first)

    def test_resume_finishes_only_what_is_missing(self):
        self.run_runner()
        inventory = runner.build_inventory(self.root, None)
        workspace = runner.Workspace(self.out)
        os.remove(workspace.ledger_path("bundle-esm.mjs"))
        self.assertEqual(self.run_runner(command="report"), 2)
        cov = self.coverage()
        self.assertEqual(cov["status"], "INCOMPLETE")
        self.assertEqual(cov["pending_files"], ["bundle-esm.mjs"])
        before = len(self.analyze_calls())
        self.assertEqual(self.run_runner(), 0)
        self.assertEqual(len(self.analyze_calls()), before + 1)
        self.assertEqual(self.coverage()["status"], "DONE")
        self.assertEqual(len(inventory), 7)

    def test_state_line_without_a_ledger_is_not_a_result(self):
        # The old bug: a run claimed it was done without checking per-file results.
        self.run_runner()
        workspace = runner.Workspace(self.out)
        for name in os.listdir(workspace.files_dir):
            os.remove(os.path.join(workspace.files_dir, name))
        self.assertEqual(self.run_runner(command="report"), 2)
        cov = self.coverage()
        self.assertEqual(cov["status"], "INCOMPLETE")
        self.assertEqual(cov["totals"]["files_with_result"], 0)

    def test_torn_state_line_is_ignored(self):
        self.run_runner()
        with open(os.path.join(self.out, "state.jsonl"), "a") as handle:
            handle.write('{"type":"result","fi')
        self.assertEqual(self.run_runner(), 0)

    def test_rerun_redoes_only_the_chosen_statuses(self):
        self.run_runner()
        before = len(self.analyze_calls())
        self.run_runner("--rerun", "error")
        self.assertEqual(len(self.analyze_calls()), before + 1)  # broken.js only
        self.run_runner("--rerun")
        self.assertEqual(len(self.analyze_calls()), before + 1 + 5)

    def test_rerun_rejects_unknown_status(self):
        self.assertEqual(self.run_runner("--rerun", "nonsense"), 64)

    def test_stop_before_finishing_reports_incomplete(self):
        code = self.run_runner("--min-free-gb", "100000000")
        self.assertEqual(code, 2)
        cov = self.coverage()
        self.assertEqual(cov["status"], "INCOMPLETE")
        self.assertIn("free disk space", cov["stopped_reason"])
        self.assertGreater(cov["totals"]["pending"], 0)
        self.assertIn("INCOMPLETE", slurp(os.path.join(self.out, "COVERAGE.md")))

    def test_rea_failures_become_errors_with_reasons(self):
        for name, text in (("crash-me.js", "var a = 1;\n"), ("garbage.js", "var b = 2;\n"), ("nojs-here.js", "var c;\n")):
            with open(os.path.join(self.root, name), "w") as handle:
                handle.write(text)
        self.assertEqual(self.run_runner(), 0)
        cov = self.coverage()
        reasons = {e["file"]: e["reason"] for e in cov["errors"]}
        self.assertIn("boom", reasons["crash-me.js"])
        self.assertEqual(reasons["garbage.js"], "REA output is not valid JSON")
        self.assertEqual(cov["empty"][-1]["reason"], "REA found no JavaScript to analyze")
        self.assertEqual(cov["status"], "DONE")

    def test_timeout_is_an_error_not_a_hang(self):
        with open(os.path.join(self.root, "hang.js"), "w") as handle:
            handle.write("var a = 1;\n")
        original = runner.TIMEOUT_MARGIN_S
        runner.TIMEOUT_MARGIN_S = 0
        try:
            self.run_runner("--timeout-ms", "700")
        finally:
            runner.TIMEOUT_MARGIN_S = original
        reasons = {e["file"]: e["reason"] for e in self.coverage()["errors"]}
        self.assertTrue(reasons["hang.js"].startswith("timeout after"))

    def test_isolated_mode_gives_rea_a_private_root(self):
        self.run_runner()
        counts = {int(l.split("root_files=")[1].split()[0]) for l in self.analyze_calls()}
        self.assertEqual(counts, {1})  # just the one file
        shutil.rmtree(self.out)
        open(self.calls, "w").close()
        self.run_runner("--root-mode", "shared")
        counts = {int(l.split("root_files=")[1].split()[0]) for l in self.analyze_calls()}
        self.assertEqual(counts, {7})
        self.assertEqual(self.coverage()["totals"]["ok"], 4)

    def test_work_folder_is_cleaned_up(self):
        self.run_runner()
        self.assertFalse(os.path.exists(os.path.join(self.out, "work")))

    def test_file_list_selects_files_and_records_bad_entries(self):
        listing = os.path.join(self.tmp, "list.txt")
        with open(listing, "w") as handle:
            handle.write("# comment\nbundle-iife.js\n\nsub/nested.js\nmissing.js\n../outside.js\nbundle-iife.js\n")
        self.assertEqual(self.run_runner("--files", listing), 0)
        cov = self.coverage()
        self.assertEqual(cov["totals"]["files_in_scope"], 4)
        self.assertEqual(cov["totals"]["ok"], 2)
        self.assertEqual(sorted(e["reason"] for e in cov["errors"]), ["file not found", "path is outside the root"])

    def test_routes_use_reas_own_view(self):
        self.run_runner("--routes", "3")
        merged = {json.loads(l)["file"]: json.loads(l) for l in read_lines(os.path.join(self.out, "findings-ledger.jsonl"))}
        routes = merged["bundle-esm.mjs"]["routes"]
        self.assertEqual(routes["items"], [{"path": "/orders", "confidence": "low"}])
        self.assertEqual((routes["total"], routes["next_offset"]), (4, 1))

    def test_routes_failure_is_an_error(self):
        os.environ["FAKE_REA_ROUTES_FAIL"] = "1"
        self.run_runner("--routes", "3")
        cov = self.coverage()
        self.assertTrue(all(e["reason"].startswith("routes view failed") for e in cov["errors"] if e["file"] != "broken.js"))
        self.assertEqual(cov["totals"]["ok"], 0)

    def test_no_evidence_deletes_bundles(self):
        self.run_runner("--no-evidence")
        self.assertEqual(os.listdir(os.path.join(self.out, "evidence")), [])
        self.assertEqual(self.coverage()["totals"]["ok"], 4)

    def test_strict_version_refuses_a_different_rea(self):
        pin = os.path.join(self.tmp, "pin.txt")
        with open(pin, "w") as handle:
            handle.write("9.9.9\n")
        argv = ["run", "--root", self.root, "--out", self.out, "--rea", FAKE_REA, "--pin-file", pin, "--strict-version"]
        self.assertEqual(runner.main(argv), 64)
        self.assertEqual(runner.main(argv[:-1]), 0)
        cov = self.coverage()
        self.assertEqual(cov["rea"]["tested_version"], "9.9.9")
        self.assertIn("differs from the version this harness was tested against",
                      slurp(os.path.join(self.out, "COVERAGE.md")))

    def test_fail_on_error_exit_code(self):
        self.assertEqual(self.run_runner("--fail-on-error"), 1)

    def test_second_run_cannot_share_the_output_folder(self):
        workspace = runner.Workspace(self.out)
        workspace.create()
        workspace.acquire()
        try:
            self.assertEqual(self.run_runner(), 64)
        finally:
            workspace.release()

    def test_missing_rea_is_a_clear_error(self):
        self.assertEqual(self.run_runner(rea=os.path.join(self.tmp, "no-such-rea")), 64)

    def test_version_comes_from_the_installed_package(self):
        argv, version, source = runner.locate_rea(FAKE_REA)
        self.assertEqual((version, source), ("0.0.0-fake", "package.json"))


@unittest.skipUnless(os.environ.get("REA_BIN"), "set REA_BIN to the real rea command to run this")
class RealReaTests(RunnerCase):
    def test_demo_fixtures_with_real_rea(self):
        self.assertEqual(self.run_runner("--concurrency", "2", "--routes", "5", rea=os.environ["REA_BIN"]), 0)
        cov = self.coverage()
        totals = cov["totals"]
        self.assertEqual(cov["status"], "DONE")
        self.assertEqual((totals["files_in_scope"], totals["files_with_result"]), (7, 7))
        self.assertEqual((totals["ok"], totals["error"], totals["empty"], totals["skipped"]), (4, 1, 1, 1))
        self.assertTrue(cov["errors"][0]["reason"].startswith("parse failure"))
        pin = runner.read_pin(os.environ.get("REA_PIN_FILE") or runner.default_pin_file())
        self.assertEqual(cov["rea"]["version"], pin, "installed REA differs from the version under test")


if __name__ == "__main__":
    unittest.main()
