import copy
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("statusbar_diagnostic", Path(__file__).with_name("run.py"))
diagnostic = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(diagnostic)


class DiagnosticEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def result(self, code=0, signature=False):
        return {
            "exitCode": code, "timedOut": False, "assertions": {"passed": True},
            "signature": {key: signature for key in ("invalidAXElement", "statusBarQuery", "serverTestFailed", "connectionRefused")},
        }

    def test_control_success_is_inconclusive_even_when_candidate_passes(self):
        self.assertEqual(diagnostic.conclusion(self.result(), self.result()), ("inconclusive_control_did_not_reproduce", 2))

    def test_only_the_original_control_failure_can_support_comparison(self):
        control = self.result(1, True)
        self.assertEqual(diagnostic.conclusion(control, self.result()), ("controlled_reproduction_candidate_survived", 0))
        for key in control["signature"]:
            incomplete = copy.deepcopy(control)
            incomplete["signature"][key] = False
            self.assertEqual(diagnostic.conclusion(incomplete, self.result())[1], 2, key)
        control["timedOut"] = True
        self.assertEqual(diagnostic.conclusion(control, self.result()), ("inconclusive_control_timed_out", 2))

    def test_candidate_errors_missing_elements_or_server_failure_never_pass(self):
        for candidate in [self.result(1), self.result(0, True), {**self.result(), "timedOut": True}, {**self.result(), "assertions": {"passed": False}}]:
            self.assertEqual(diagnostic.conclusion(self.result(1, True), candidate), ("candidate_failed", 1))

    def test_real_xctest_failure_shape_requires_all_four_indicators(self):
        text = "\n".join([
            "[ViewHierarchyHandler] Fetch status bar hierarchy - start",
            "    t =    40.93s Checking existence of `StatusBar (First Match)`",
            "    t =    40.94s Get all elements bound by index for: Descendants matching type StatusBar",
            "<unknown>:0: error: -[driver testHttpServer] : Failed to resolve query: Error kAXErrorInvalidUIElement getting snapshot for element",
            "Test Case '-[maestro_driver_iosUITests.maestro_driver_iosUITests testHttpServer]' failed (41.991 seconds).",
            "java.net.ConnectException: Connection refused",
        ])
        self.assertTrue(all(diagnostic.failure_signature(text).values()))
        self.assertFalse(any(diagnostic.failure_signature("All synthetic fields were entered").values()))

    def test_unrelated_app_error_after_successful_status_query_is_inconclusive(self):
        text = "\n".join([
            "Fetch status bar hierarchy completed successfully",
            "    t =    40.94s Find the Application 'org.example.fixture'",
            "<unknown>:0: error: -[driver testHttpServer] : Failed to resolve query: Error kAXErrorInvalidUIElement getting snapshot for app content",
            "Test Case '-[driver testHttpServer]' failed (41.991 seconds).",
            "java.net.ConnectException: Connection refused",
        ])
        control = self.result(1)
        control["signature"] = diagnostic.failure_signature(text)
        self.assertFalse(control["signature"]["statusBarQuery"])
        self.assertEqual(diagnostic.conclusion(control, self.result())[1], 2)

    def config(self):
        return {"maestro-driver-iosUITests": {
            "TestBundlePath": "__TESTHOST__/PlugIns/maestro-driver-iosUITests.xctest",
            "SkipTestIdentifiers": ["ViewHierarchyHandlerTests"],
        }}

    def test_regression_selection_does_not_modify_runtime_configuration(self):
        original = self.root / "driver.xctestrun"
        before = plistlib.dumps(self.config())
        original.write_bytes(before)
        selected = diagnostic.select_regressions(original)
        self.assertEqual(original.read_bytes(), before)
        target = list(diagnostic.test_targets(plistlib.loads(selected.read_bytes())))[0]
        self.assertEqual(target["OnlyTestIdentifiers"], ["StatusBarSnapshotTests"])
        self.assertEqual(target["SkipTestIdentifiers"], ["ViewHierarchyHandlerTests"])

    def test_new_xctestrun_layout_selects_only_the_intended_target(self):
        target = self.config()["maestro-driver-iosUITests"]
        original = self.root / "driver.xctestrun"
        original.write_bytes(plistlib.dumps({"TestConfigurations": [{"TestTargets": [target]}]}))
        selected = diagnostic.select_regressions(original)
        self.assertEqual(len(list(diagnostic.test_targets(plistlib.loads(selected.read_bytes())))), 1)

    def test_ambiguous_or_skipped_regression_target_is_refused(self):
        original = self.root / "driver.xctestrun"
        target = self.config()["maestro-driver-iosUITests"]
        for value in [{}, {"targets": [target, target]}, {"target": {**target, "SkipTestIdentifiers": ["StatusBarSnapshotTests"]}}]:
            original.write_bytes(plistlib.dumps(value))
            with self.assertRaises(RuntimeError):
                diagnostic.select_regressions(original)

    def command_rows(self):
        return [{
            "command": {"assertConditionCommand": {
                "condition": {"visible": {key: value, "optional": False}}, "optional": False,
            }},
            "metadata": {"status": "COMPLETED", "sequenceNumber": index},
        } for index, (key, value) in enumerate(diagnostic.VISIBLE_ASSERTIONS)]

    def test_real_assertions_cover_both_keyboard_states_in_every_cycle(self):
        (self.root / "commands.json").write_text(json.dumps(self.command_rows()))
        evidence = diagnostic.assertion_evidence(self.root)
        self.assertTrue(evidence["passed"])
        self.assertEqual(evidence["clockChecks"], 60)
        self.assertEqual(evidence["keyboardShownChecks"], 24)
        self.assertEqual(evidence["keyboardHiddenChecks"], 36)

    def test_missing_or_reordered_mandatory_assertions_cannot_pass(self):
        self.assertFalse(diagnostic.assertion_evidence(self.root)["passed"])
        path = self.root / "commands.json"
        rows = self.command_rows()
        path.write_text(json.dumps(rows[:-1]))
        self.assertFalse(diagnostic.assertion_evidence(self.root)["passed"])
        rows[4], rows[5] = rows[5], rows[4]
        path.write_text(json.dumps(rows))
        self.assertFalse(diagnostic.assertion_evidence(self.root)["passed"])

    def test_optional_warned_or_skipped_clock_assertion_cannot_pass(self):
        path = self.root / "commands.json"
        for change in ("optional", "WARNED", "SKIPPED", "FAILED"):
            rows = self.command_rows()
            clock = next(row for row in rows if row["command"]["assertConditionCommand"]["condition"]["visible"].get("textRegex") == diagnostic.CLOCK_SELECTOR)
            if change == "optional":
                clock["command"]["assertConditionCommand"]["optional"] = True
            else:
                clock["metadata"]["status"] = change
            path.write_text(json.dumps(rows))
            self.assertFalse(diagnostic.assertion_evidence(self.root)["passed"], change)

    def test_duplicate_command_artifacts_cannot_manufacture_complete_evidence(self):
        (self.root / "commands.json").write_text(json.dumps(self.command_rows()))
        other = self.root / "other"
        other.mkdir()
        (other / "commands.json").write_text(json.dumps(self.command_rows()))
        self.assertFalse(diagnostic.assertion_evidence(self.root)["passed"])

    def test_xctest_evidence_counts_passed_methods_only(self):
        log = "\n".join("Test Case '-[driver.StatusBarSnapshotTests " + name + "]' passed (0.001 seconds)." for name in diagnostic.REGRESSION_TESTS)
        self.assertEqual(diagnostic.passed_regressions(log), diagnostic.REGRESSION_TESTS)
        self.assertEqual(diagnostic.passed_regressions(log.replace(" passed ", " skipped ")), set())

    def test_command_keeps_failure_and_kills_a_timed_out_child_without_retry(self):
        runner = diagnostic.Diagnostic(self.root, self.root, self.root)
        result = runner.command("failure", [sys.executable, "-c", "raise SystemExit(17)"], 2, required=False)
        self.assertEqual(result["exitCode"], 17)
        self.assertFalse(result["timedOut"])
        command = [sys.executable, "-c", "import time; print('synthetic discovery started', flush=True); time.sleep(30)"]
        result = runner.command("timeout", command, 0.2, required=False)
        self.assertEqual(result["exitCode"], 124)
        self.assertTrue(result["timedOut"])
        self.assertLess(result["seconds"], 6)
        self.assertEqual((self.root / "timeout.log").read_text(), "synthetic discovery started\n")
        record = json.loads((self.root / "timeout.command.json").read_text())
        self.assertEqual(record["command"], command)
        self.assertEqual(record["timeoutSeconds"], 0.2)
        self.assertTrue(record["timedOut"])

    def test_first_runtime_inventory_records_toolchain_and_runs_once(self):
        runner = diagnostic.Diagnostic(self.root, self.root, self.root)
        runner.toolchain = {"xcode": "Synthetic Xcode", "sdk": "synthetic-sdk"}
        executable = self.root / "xcrun"
        executable.write_text("#!" + sys.executable + "\n" + "\n".join([
            "from pathlib import Path",
            "import json, sys",
            "assert sys.argv[1:] == ['simctl', 'list', 'runtimes', '--json']",
            "root = Path(" + repr(str(self.root)) + ")",
            "assert json.loads((root / 'toolchain.json').read_text())['xcode'] == 'Synthetic Xcode'",
            "counter = root / 'calls'",
            "assert not counter.exists(), 'inventory must not retry or warm up'",
            "counter.write_text('1')",
            "print(json.dumps({'runtimes': [{'identifier': 'synthetic-runtime'}]}))",
            "sys.exit(7 if (root / 'fail').exists() else 0)",
        ]) + "\n")
        executable.chmod(0o755)
        runner.env["PATH"] = str(self.root) + os.pathsep + runner.env["PATH"]
        self.assertEqual(runner.discover_runtimes(), [{"identifier": "synthetic-runtime"}])
        record = json.loads((self.root / "runtime-discovery.command.json").read_text())
        self.assertEqual(record["command"], ["xcrun", "simctl", "list", "runtimes", "--json"])
        self.assertEqual(record["timeoutSeconds"], 180)
        self.assertEqual(record["exitCode"], 0)
        self.assertFalse(record["timedOut"])
        (self.root / "calls").unlink()
        (self.root / "fail").touch()
        with self.assertRaisesRegex(RuntimeError, "runtime-discovery failed"):
            runner.discover_runtimes()
        record = json.loads((self.root / "runtime-discovery.command.json").read_text())
        self.assertEqual(record["exitCode"], 7)
        self.assertEqual((self.root / "calls").read_text(), "1")
        self.assertEqual(json.loads((self.root / "toolchain.json").read_text()), runner.toolchain)


if __name__ == "__main__":
    unittest.main()
