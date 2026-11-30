import copy
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile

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
        self.assertEqual(evidence["completedMandatoryVisibleAssertions"], 182)
        self.assertEqual(evidence["clockChecks"], 60)
        self.assertEqual(evidence["keyboardShownChecks"], 24)
        self.assertEqual(evidence["keyboardHiddenChecks"], 36)

    def test_clock_presence_accepts_retained_live_labels_but_rejects_invalid_times(self):
        # Actual failure hierarchies retained these labels despite visual 9:41.
        valid = ["7:16\u202fPM", "7:24\u202fPM", "0:00", "00:00", "9:41", "09:41", "23:59",
                 "1:00 AM", "01:00 AM", "12:59 PM", "9:41\u00a0AM"]
        invalid = ["", "Keyboard hidden", "Completed: 12", "24:00", "25:41", "12:60", "9:4",
                   "00:41 AM", "0:41 AM", "13:41 PM", "123:45", "9:41PM", "9:41  PM",
                   " 9:41", "9:41 ", "9:41\nPM", "9:41\n", "9:41 unrelated", "time 9:41"]
        for label in valid:
            self.assertIsNotNone(re.fullmatch(diagnostic.CLOCK_SELECTOR, label), repr(label))
        for label in invalid:
            self.assertIsNone(re.fullmatch(diagnostic.CLOCK_SELECTOR, label), repr(label))
        flow = (diagnostic.HERE / "keyboard-transition.yaml").read_text()
        self.assertEqual(flow.count("      - assertVisible: '" + diagnostic.CLOCK_SELECTOR + "'"), 5)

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

    def test_exact_original_runtime_wins_over_newer_available_runtime(self):
        original = {**diagnostic.LOCK["runtime"], "isAvailable": True, "supportedArchitectures": ["arm64", "x86_64"]}
        newer = {**original, "identifier": "com.apple.CoreSimulator.SimRuntime.iOS-26-5", "version": "26.5", "buildversion": "23F77"}
        self.assertIs(diagnostic.select_runtime([newer, original]), original)

    def test_wrong_unavailable_or_ambiguous_runtime_is_rejected(self):
        original = {**diagnostic.LOCK["runtime"], "isAvailable": True, "supportedArchitectures": ["arm64"]}
        cases = [[], [original, original], [original, {**original, "buildversion": "other"}]]
        for key, value in [("identifier", "other"), ("version", "26.4"), ("buildversion", "other"), ("isAvailable", False), ("supportedArchitectures", ["x86_64"]), ("supportedArchitectures", "arm64")]:
            cases.append([{**original, key: value}])
        for runtimes in cases:
            with self.assertRaisesRegex(RuntimeError, "no fallback"):
                diagnostic.select_runtime(runtimes)

    def fixture(self):
        bundle = self.root / "StatusBarFixture.app"
        bundle.mkdir(exist_ok=True)
        info = {"CFBundleIdentifier": diagnostic.BUNDLE_ID, "CFBundleExecutable": "StatusBarFixture", "CFBundlePackageType": "APPL", "MinimumOSVersion": "18.0"}
        (bundle / "Info.plist").write_bytes(plistlib.dumps(info))
        (bundle / "StatusBarFixture").write_bytes(b"synthetic executable bytes")
        (bundle / "StatusBarFixture").chmod(0o755)
        (bundle / "_CodeSignature").mkdir(exist_ok=True)
        (bundle / "_CodeSignature/CodeResources").write_bytes(b"synthetic signature resources")
        return bundle

    def test_fixture_identity_uses_build_sdk_and_accepts_older_runtime(self):
        bundle = self.fixture()
        build = "platform IOSSIMULATOR\nminos 18.0\nsdk 26.5\n"
        value = diagnostic.fixture_identity(bundle, "arm64\n", build, "26.5", "26.4.1")
        self.assertEqual(value["build"]["sdk"], "26.5")
        self.assertEqual(value["infoPlist"]["CFBundleIdentifier"], diagnostic.BUNDLE_ID)

    def test_bad_fixture_platform_minimum_sdk_identity_or_mode_is_refused(self):
        build = "platform IOSSIMULATOR\nminos 18.0\nsdk 26.5\n"
        for architecture, metadata in [("x86_64", build), ("arm64", build.replace("IOSSIMULATOR", "IOS")), ("arm64", build.replace("18.0", "27.0")), ("arm64", build.replace("26.5", "26.2"))]:
            with self.assertRaises(RuntimeError):
                diagnostic.fixture_identity(self.fixture(), architecture, metadata, "26.5", "26.4.1")
        for key, value in [("CFBundleIdentifier", "other"), ("CFBundleExecutable", "../outside"), ("MinimumOSVersion", "27.0")]:
            bundle = self.fixture()
            info = plistlib.loads((bundle / "Info.plist").read_bytes())
            info[key] = value
            (bundle / "Info.plist").write_bytes(plistlib.dumps(info))
            with self.assertRaises(RuntimeError):
                diagnostic.fixture_identity(bundle, "arm64", build, "26.5", "26.4.1")
        bundle = self.fixture()
        (bundle / "StatusBarFixture").chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "regular executable"):
            diagnostic.fixture_identity(bundle, "arm64", build, "26.5", "26.4.1")

    def test_signed_fixture_archive_keeps_bytes_modes_and_failed_check_evidence(self):
        runner = diagnostic.Diagnostic(self.root, self.root, self.root)
        runner.fixture = self.fixture()
        runner.toolchain = {"sdk": "26.5"}
        runner.runtime = {"version": "26.4.1"}
        before = diagnostic.fixture_manifest(runner.fixture)
        def command(name, args, timeout, **_kwargs):
            self.assertEqual(timeout, 30)
            (self.root / "fixture").mkdir(exist_ok=True)
            text = "arm64\n" if name.endswith("architecture") else "platform IOSSIMULATOR\nminos 18.0\nsdk 26.5\n"
            (self.root / (name + ".log")).write_text(text)
            if name.endswith("verify-signature"):
                raise RuntimeError("synthetic signature failure")
        runner.command = command
        with self.assertRaisesRegex(RuntimeError, "signature failure"):
            runner.verify_fixture()
        self.assertEqual(diagnostic.fixture_manifest(runner.fixture), before)
        self.assertFalse(json.loads((self.root / "fixture.json").read_text())["verified"])
        with zipfile.ZipFile(self.root / "fixture.app.zip") as archive:
            for name, metadata in before.items():
                member = archive.getinfo("StatusBarFixture.app/" + name + ("/" if metadata["type"] == "directory" else ""))
                self.assertEqual(oct((member.external_attr >> 16) & 0o777), metadata["mode"])
                if metadata["type"] == "file":
                    self.assertEqual(archive.read(member), (runner.fixture / name).read_bytes())

    def test_observation_caps_output_and_terminates_only_its_query(self):
        record, output = diagnostic.observe_command([sys.executable, "-c", "import os; os.write(1, b'x' * 1048576)"], dict(os.environ), 2, time.monotonic() + 4, 1024)
        self.assertTrue(record["truncated"])
        self.assertEqual(len(output), 1024)
        self.assertLess(record["seconds"], 3)
        record, output = diagnostic.observe_command([sys.executable, "-c", "import time; print('synthetic observation', flush=True); time.sleep(30)"], dict(os.environ), 10, time.monotonic() + 1.15, 1024)
        self.assertTrue(record["timedOut"])
        self.assertEqual(record["exitCode"], 124)
        self.assertLessEqual(record["timeoutSeconds"], 0.15)
        self.assertLess(record["seconds"], 1.5)
        self.assertEqual(output, b"synthetic observation\n")

    def test_exhausted_observation_budget_does_not_start_a_command(self):
        with patch.object(diagnostic.subprocess, "Popen") as launch:
            record, output = diagnostic.observe_command(["unused"], {}, 5, time.monotonic() - 1, 1024)
        launch.assert_not_called()
        self.assertEqual(record["skipped"], "observation_budget_exhausted")
        self.assertEqual(output, b"")

    def test_observations_share_caps_and_retain_only_selected_process_rows(self):
        runner = diagnostic.Diagnostic(self.root, self.root, self.root)
        observed = []
        def query(args, env, timeout, deadline, limit):
            observed.append((args, timeout, deadline, limit))
            data = (b"1 0 501 S 00:01 0.0 0.1 /system/installd\n2 0 501 S 00:01 0.0 0.1 /unrelated/private-process\n" if args[0] == "/bin/ps" else b"x" * limit)
            return {"command": args, "exitCode": 0}, data
        with patch.object(diagnostic, "observe_command", query):
            runner.observe_install_timeout("control", "synthetic-udid", "2026-11-30 18:34:16+0000", "2026-11-30 18:35:20+0000")
        directory = self.root / "control/install-observations"
        self.assertLessEqual(sum(path.stat().st_size for path in directory.iterdir()), diagnostic.OBSERVATION_BYTES)
        self.assertEqual(len({entry[2] for entry in observed}), 1)
        self.assertLessEqual(max(entry[1] for entry in observed), 10)
        self.assertIn("/system/installd", (directory / "processes.log").read_text())
        self.assertNotIn("private-process", (directory / "processes.log").read_text())
        installer = next(entry[0] for entry in observed if "show" in entry[0])
        self.assertEqual(installer[installer.index("--start") + 1], "2026-11-30 18:34:16+0000")
        self.assertEqual(installer[installer.index("--end") + 1], "2026-11-30 18:35:20+0000")

    def timeout_run(self, observation, cleanup_fails=False):
        runner = diagnostic.Diagnostic(self.root, self.root, self.root)
        runner.fixture = self.fixture()
        runner.fixture_files = diagnostic.fixture_manifest(runner.fixture)
        runner.prepare = lambda: None
        runner.build_distribution = lambda *_args: self.root
        calls = []
        def create(name):
            runner.simulators.append("synthetic-udid")
            return "synthetic-udid"
        def command(name, args, timeout, **kwargs):
            calls.append(name)
            self.assertTrue(name.endswith("install-fixture"))
            self.assertEqual(timeout, 180)
            self.assertFalse(kwargs["required"])
            return {"command": args, "exitCode": 124, "timedOut": True, "timeoutSeconds": timeout}
        def dispose(device):
            calls.append("cleanup")
            if cleanup_fails:
                raise RuntimeError("synthetic cleanup failure")
            runner.simulators.remove(device)
        def observe(*_args):
            self.assertNotIn("cleanup", calls)
            calls.append("observation")
            observation(runner)
        runner.new_simulator, runner.command, runner.dispose_simulator, runner.observe_install_timeout = create, command, dispose, observe
        with patch.object(Path, "home", return_value=self.root / "empty-home"):
            self.assertEqual(runner.run(), 1)
        self.assertEqual(runner.report["error"], "control/install-fixture failed; see retained log (exit 124)")
        self.assertTrue(runner.report["installationFailure"]["result"]["timedOut"])
        self.assertEqual(calls, ["control/install-fixture", "observation", "cleanup"] + (["cleanup"] if cleanup_fails else []))
        return runner.report

    def test_observer_failure_never_masks_install_timeout_or_cleanup(self):
        def fail(_runner):
            raise RuntimeError("synthetic observer failure")
        report = self.timeout_run(fail)
        self.assertEqual(report["installationObservationError"], "synthetic observer failure")

    def test_late_container_and_cleanup_failure_cannot_replace_install_timeout(self):
        def late(runner):
            runner.report["installationObservations"] = {"lateContainerAvailable": True}
        report = self.timeout_run(late, cleanup_fails=True)
        self.assertEqual(report["cleanupErrors"], ["synthetic cleanup failure"])
        self.assertEqual(report["postInstallErrors"], ["synthetic cleanup failure"])
        self.assertEqual(report["outcome"], "diagnostic_failed")


if __name__ == "__main__":
    unittest.main()
