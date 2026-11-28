"""Test the real selector used before any native runner starts."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


selection = load("native_suite_selection", HERE / "select-native-suites.py")
ci_gate = load("invoice_full_release_gate", ROOT / "scripts/mobile_release/ci_gate.py")


class NativeSuiteSelection(unittest.TestCase):
    def test_default_and_pull_request_matrices_stay_unchanged(self):
        expected = {"android": True, "ios": ["farm", "onesa", "tablet"]}
        for event in ["push", "pull_request", "workflow_dispatch"]:
            with self.subTest(event=event):
                self.assertEqual(selection.select_suites(event), expected)
        for event in ["push", "pull_request"]:
            self.assertEqual(selection.select_suites(event, {"ios_invoice_only": True}), expected)
            self.assertEqual(selection.select_suites(event, {"ios_invoice_only": "untrusted"}), expected)

    def test_existing_invoice_inclusion_and_onesa_diagnostics_stay_unchanged(self):
        invoice = {"android": True, "ios": ["farm", "onesa", "invoice", "tablet"]}
        onesa = {"android": False, "ios": ["onesa"]}
        self.assertEqual(selection.select_suites("workflow_dispatch", {"ios_invoice": True}), invoice)
        self.assertEqual(selection.select_suites("pull_request", pr_body="[ios-invoice-replay]"), invoice)
        self.assertEqual(selection.select_suites("workflow_dispatch", {"ios_onesa_diagnostics": "true", "ios_invoice": True}), onesa)
        self.assertEqual(selection.select_suites("pull_request", pr_body="[ios-onesa-only] [ios-invoice-replay]"), onesa)

    def test_invoice_only_requires_explicit_manual_selection(self):
        for flag in [True, "true"]:
            self.assertEqual(selection.select_suites("workflow_dispatch", {"ios_invoice_only": flag}),
                             {"android": False, "ios": ["invoice"]})
        for flag in [False, "false", None]:
            self.assertEqual(selection.select_suites("workflow_dispatch", {"ios_invoice_only": flag}),
                             {"android": True, "ios": ["farm", "onesa", "tablet"]})
        self.assertEqual(selection.select_suites("pull_request", {"ios_invoice_only": True}, "[ios-invoice-replay]"),
                         {"android": True, "ios": ["farm", "onesa", "invoice", "tablet"]})

    def test_conflicting_or_malformed_manual_selectors_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "conflicts"):
            selection.select_suites("workflow_dispatch", {"ios_invoice_only": True, "ios_onesa_diagnostics": "true"})
        for value in ["TRUE", "1", 1, [], {}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                selection.select_suites("workflow_dispatch", {"ios_invoice_only": value})
        with self.assertRaises(ValueError):
            selection.select_suites("workflow_dispatch", [])

    def test_cli_rejects_conflict_before_writing_outputs_or_running_native_jobs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            event, output = root / "event.json", root / "outputs"
            event.write_text(json.dumps({"inputs": {"ios_invoice_only": "true", "ios_onesa_diagnostics": "true"}}))
            env = {**os.environ, "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(output)}
            result = subprocess.run([sys.executable, str(HERE / "select-native-suites.py")], env=env, capture_output=True, check=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"conflicts", result.stderr)
            self.assertFalse(output.exists())
            workflow = (ROOT / ".github/workflows/native-acceptance.yml").read_text()
            self.assertEqual(workflow.count("needs: native-suites"), 2)
            self.assertIn("needs.native-suites.outputs.android == 'true'", workflow)
            self.assertIn("fromJSON(needs.native-suites.outputs.ios)", workflow)

    def test_cli_outputs_exact_single_invoice_matrix(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            event, output = root / "event.json", root / "outputs"
            event.write_text(json.dumps({"inputs": {"ios_invoice_only": "true", "ios_invoice": "false", "ios_onesa_diagnostics": "false"}}))
            env = {**os.environ, "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(output)}
            subprocess.run([sys.executable, str(HERE / "select-native-suites.py")], env=env, capture_output=True, check=True)
            self.assertEqual(output.read_text(), 'android=false\nios=["invoice"]\n')

    def test_invoice_success_cannot_replace_baseline_or_pr91_full_native_release_gate(self):
        baseline = json.loads((ROOT / ".github/mobile-release.json").read_text())
        # PR91 adds the explicit invoice gate. This follow-up must be integrated
        # together with it; neither the baseline nor combined gate accepts a
        # single invoice result as a replacement for the other native suites.
        for required in [baseline["requiredChecks"], list(dict.fromkeys([*baseline["requiredChecks"], "ios (invoice)"]))]:
            config = {**baseline, "requiredChecks": required}
            sha = "a" * 40
            names = [name for name in required if not name.startswith(("android (", "ios ("))]
            names.append("ios (invoice)")
            checks = [{"name": name, "id": number, "head_sha": sha,
                       "app": {"id": 15368, "slug": "github-actions"}, "status": "completed", "conclusion": "success",
                       "details_url": f'https://github.com/{baseline["repository"]}/actions/runs/98/job/{number}'}
                      for number, name in enumerate(names, 1)]
            with self.subTest(required=required), self.assertRaises(ValueError):
                ci_gate.verify(config, sha, {"GITHUB_TOKEN": "synthetic", "GITHUB_RUN_ID": "99"},
                               call=lambda *args, current=checks: {"total_count": len(current), "check_runs": current})


if __name__ == "__main__":
    unittest.main()
