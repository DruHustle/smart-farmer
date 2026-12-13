import ast
import copy
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch
import zipfile

import ci_gate
import release
import source_guard
import upload


def write_selected_pod_fixture(root, mobile, profile, members):
    """Explicit lock/layout fixture; real macOS serialization is separately gated."""
    ios = root / mobile / "ios"
    podfile = (ios / "Podfile").read_bytes()
    framework = profile["framework"]
    lock = ("PODS:\n  - ExpoFileSystem (58.0.13):\n    - ExpoModulesCore\n\n"
            "EXTERNAL SOURCES:\n  ExpoFileSystem:\n    :podspec: \"" + framework["podspec"] + "\"\n\n"
            "PODFILE CHECKSUM: " + hashlib.sha1(podfile).hexdigest() + "\n\nCOCOAPODS: 1.16.2\n")
    (ios / "Pods").mkdir(parents=True, exist_ok=True)
    (ios / "Podfile.lock").write_text(lock)
    (ios / "Pods/Manifest.lock").write_text(lock)
    for name, data in members.items():
        path = ios / "Pods" / framework["pod"] / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


class SourceGuardTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name) / "repo"
        self.root.mkdir()
        self.work = Path(self.directory.name) / "release"
        self.work.mkdir()
        self.config = {"repository": "DruHustle/fixture", "framework": "capacitor", "mobilePath": "mobile",
                       "scheme": "App", "appId": "eu.onesa.fixture", "generatedNative": False}
        self.record = {"version": "1.2.3", "buildNumber": "17"}
        files = {"mobile/App.ts": "export const value = 1;\n", "backend/policy.ts": "export const allow = false;\n",
                 "package-lock.json": '{"lockfileVersion":3}\n', ".github/workflows/verify.yml": "name: Verify\n",
                 "mobile/android/app/build.gradle": 'versionCode 1\nversionName "1.2.3"\n',
                 "mobile/ios/App/App.xcodeproj/project.pbxproj": "synthetic project\n"}
        for name, text in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        plist = self.root / "mobile/ios/App/App/Info.plist"
        plist.parent.mkdir(parents=True)
        plist.write_bytes(plistlib.dumps({"CFBundleVersion": "1", "CFBundleShortVersionString": "1.2.3"}))
        self.git("init", "-b", "main")
        self.git("config", "user.name", "DruHustle")
        self.git("config", "user.email", "51920419+DruHustle@users.noreply.github.com")
        self.git("add", ".")
        self.git("commit", "-m", "Synthetic source fixture")
        self.sha = self.git("rev-parse", "HEAD").decode().strip()
        source_guard.initialize(self.config, self.work, self.root)

    def tearDown(self):
        self.directory.cleanup()

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout

    def test_permitted_counter_stamp_is_bound_and_later_edits_fail(self):
        for platform in ("android", "ios"):
            release.stamp_native(self.config, self.record, platform, self.root, work=self.work)
            self.assertRegex(source_guard.verify(self.config, self.work, self.root), r"^[a-f0-9]{64}$")
        (self.root / "mobile/android/app/build.gradle").write_text('versionCode 18\nversionName "1.2.3"\n')
        with self.assertRaisesRegex(ValueError, "outside the authorized"):
            source_guard.verify(self.config, self.work, self.root)

    def test_app_nonapp_lockfile_and_workflow_edits_are_rejected(self):
        for name in ("mobile/App.ts", "backend/policy.ts", "package-lock.json", ".github/workflows/verify.yml"):
            with self.subTest(path=name):
                path = self.root / name
                original = path.read_bytes()
                path.write_bytes(original + b"unexpected change\n")
                with self.assertRaisesRegex(ValueError, "outside the authorized"):
                    source_guard.verify(self.config, self.work, self.root)
                path.write_bytes(original)

    def test_untracked_source_staged_source_deletion_and_mode_change_are_rejected(self):
        path = self.root / "backend/new.ts"
        path.write_text("new source")
        with self.assertRaisesRegex(ValueError, "untracked source"):
            source_guard.verify(self.config, self.work, self.root)
        self.git("add", "backend/new.ts")
        with self.assertRaisesRegex(ValueError, "index changed"):
            source_guard.verify(self.config, self.work, self.root)
        self.git("reset", "--", "backend/new.ts")
        path.unlink()
        path = self.root / "mobile/App.ts"
        original = path.read_bytes()
        path.unlink()
        with self.assertRaises(ValueError):
            source_guard.verify(self.config, self.work, self.root)
        path.write_bytes(original)
        path.chmod(0o755)
        with self.assertRaises(ValueError):
            source_guard.verify(self.config, self.work, self.root)

    def test_signing_project_scope_cannot_accept_simultaneous_application_edit(self):
        project = self.root / source_guard.project_path(self.config)
        project.write_text("synthetic manual signing settings\n")
        source_guard.verify(self.config, self.work, self.root, stage="app-target-signing", allowed=[source_guard.project_path(self.config)])
        (self.root / "backend/policy.ts").write_text("changed backend source\n")
        with self.assertRaisesRegex(ValueError, "backend/policy.ts"):
            source_guard.verify(self.config, self.work, self.root, stage="app-target-signing", allowed=[source_guard.project_path(self.config)])

    def test_preupload_checks_actual_source_and_never_reaches_ci_after_corruption(self):
        origin = Path(self.directory.name) / "origin.git"
        subprocess.run(["git", "init", "--bare", str(origin)], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.git("remote", "add", "origin", str(origin))
        self.git("push", "origin", "main")
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
               "GITHUB_REPOSITORY": self.config["repository"], "GITHUB_SHA": self.sha}
        with patch("release.ci_gate.verify") as checks:
            release.check_source(self.config, self.sha, root=self.root, env=env, work=self.work)
        checks.assert_called_once()
        (self.root / "backend/policy.ts").write_text("changed source\n")
        with patch("release.ci_gate.verify") as checks, self.assertRaises(ValueError):
            release.check_source(self.config, self.sha, root=self.root, env=env, work=self.work)
        checks.assert_not_called()

    def test_source_cli_before_auth_verifies_the_prepared_checkout_and_current_main(self):
        origin = Path(self.directory.name) / "origin.git"
        subprocess.run(["git", "init", "--bare", str(origin)], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.git("remote", "add", "origin", str(origin))
        self.git("push", "origin", "main")
        release.stamp_native(self.config, self.record, "android", self.root, work=self.work)
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
               "GITHUB_REPOSITORY": self.config["repository"], "GITHUB_SHA": self.sha}
        argv = ["release.py", "source", "--source-sha", self.sha, "--build-number", "17"]
        check_source = release.check_source
        with patch("release.load_config", return_value=self.config), \
                patch("release.check_source", side_effect=lambda config, expected, **kwargs:
                      check_source(config, expected, root=self.root, env=env, **kwargs)), \
                patch("release.ci_gate.verify") as checks:
            with patch.object(sys, "argv", argv + ["--work", str(self.work)]):
                release.main()
            checks.assert_called_once_with(self.config, self.sha, env)
            checks.reset_mock()
            with patch.object(sys, "argv", argv), self.assertRaisesRegex(ValueError, "Tracked source is not clean"):
                release.main()
            (self.root / "backend/policy.ts").write_text("changed source\n")
            with patch.object(sys, "argv", argv + ["--work", str(self.work)]), \
                    self.assertRaisesRegex(ValueError, "outside the authorized"):
                release.main()
            checks.assert_not_called()


class ReleaseWorkflowCredentialBoundaryTests(unittest.TestCase):
    @staticmethod
    def condition(expression, **overrides):
        """Evaluate this workflow's boolean/equality subset for dispatch cases."""
        values = {"github.event_name": "workflow_dispatch", "github.repository": "DruHustle/smart-farmer",
                  "github.ref": "refs/heads/main", "github.run_attempt": "1",
                  "inputs.platform": "android-console", "inputs.play_console_reviewed": True,
                  "env.GOOGLE_PLAY_AUTH_MODE": "workload_identity_federation", "success": True, **overrides}
        expression = re.sub(r"\b(?:github|inputs|env)\.[a-zA-Z_]+\b", lambda match: repr(values[match[0]]), expression)
        expression = expression.replace("&&", " and ").replace("||", " or ")
        expression = re.sub(r"\btrue\b", "True", expression)
        def evaluate(node):
            if isinstance(node, ast.Constant):
                return node.value
            if isinstance(node, ast.BoolOp) and isinstance(node.op, (ast.And, ast.Or)):
                return (all if isinstance(node.op, ast.And) else any)(evaluate(item) for item in node.values)
            if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], ast.Eq):
                return evaluate(node.left) == evaluate(node.comparators[0])
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "success" and not node.args and not node.keywords:
                return values["success"]
            raise AssertionError("Unsupported workflow condition in credential-boundary test")
        return bool(evaluate(ast.parse(expression, mode="eval").body))

    def workflow_jobs(self):
        workflow = (release.ROOT / ".github/workflows/mobile-internal-release.yml").read_text()
        header, jobs_text = workflow.split("\njobs:\n", 1)
        return header, dict(re.findall(r"^  ([a-z_]+):\n(.*?)(?=^  [a-z_]+:\n|\Z)", jobs_text, re.M | re.S))

    @staticmethod
    def step_condition(step):
        return next(line.strip()[4:] for line in step.splitlines() if line.strip().startswith("if: "))

    def test_google_oidc_is_android_only_and_follows_reviewed_prepared_source(self):
        header, jobs = self.workflow_jobs()
        android = jobs["android"]
        self.assertNotIn("id-token:", header + "".join(body for name, body in jobs.items() if name != "android"))
        self.assertRegex(android, r"permissions:\n(?:      [^\n]+\n)*      id-token: write")
        steps = android.split("\n      - ")[1:]
        auth_index = next(index for index, step in enumerate(steps) if "uses: google-github-actions/auth@" in step)
        auth = steps[auth_index]
        for condition in ("env.GOOGLE_PLAY_AUTH_MODE == 'workload_identity_federation'",
                          "inputs.play_console_reviewed == true", "github.run_attempt == '1'"):
            self.assertIn(condition, next(line for line in auth.splitlines() if line.strip().startswith("if:")))
        self.assertIn("create_credentials_file: false", auth)
        self.assertIn("export_environment_variables: false", auth)
        self.assertIn("access_token_scopes: https://www.googleapis.com/auth/androidpublisher", auth)
        self.assertIn("release.py source", steps[auth_index - 1])
        self.assertIn('--work "$RUNNER_TEMP/onesa-mobile-release"', steps[auth_index - 1])
        self.assertTrue(any("release.py sign --platform android" in step for step in steps[:auth_index - 1]))
        self.assertIn("release.py upload --platform android", steps[auth_index + 1])
        self.assertIn("GOOGLE_PLAY_ACCESS_TOKEN: ${{ steps.google_play_auth.outputs.access_token }}", steps[auth_index + 1])

    def test_console_dispatch_keeps_main_gates_and_cannot_select_google_oauth_or_upload(self):
        header, jobs = self.workflow_jobs()
        self.assertIn("options: [validate, both, android, ios, android-console]", header)
        self.assertIn("default: validate", header)
        android = jobs["android"]
        self.assertIn("environment: mobile-internal", android)
        job_condition = self.step_condition(android.split("    steps:\n", 1)[0])
        steps = android.split("\n      - ")[1:]
        auth = next(step for step in steps if "uses: google-github-actions/auth@" in step)
        upload_step = next(step for step in steps if "release.py upload --platform android" in step)
        full_preflight = next(step for step in steps if step.rstrip().endswith("release.py preflight --platform android"))
        console_preflight = next(step for step in steps if "release.py preflight --platform android --signing-only" in step)
        self.assertNotIn("GOOGLE_", console_preflight)
        for platform in ("validate", "both", "android", "ios", "android-console", "unknown"):
            selected = {"inputs.platform": platform}
            with self.subTest(platform=platform):
                self.assertEqual(self.condition(job_condition, **selected), platform in {"both", "android", "android-console"})
                for step in (auth, upload_step, full_preflight):
                    self.assertEqual(self.condition(self.step_condition(step), **selected), platform in {"both", "android"})
                self.assertEqual(self.condition(self.step_condition(console_preflight), **selected), platform == "android-console")
        for invalid in ({"github.event_name": "pull_request"}, {"github.ref": "refs/heads/topic"},
                        {"github.repository": "DruHustle/another-app"}):
            with self.subTest(invalid=invalid):
                self.assertFalse(self.condition(job_condition, **invalid))

    def test_validation_never_enters_either_signing_environment(self):
        _, jobs = self.workflow_jobs()
        for name in ("android", "ios"):
            condition = self.step_condition(jobs[name].split("    steps:\n", 1)[0])
            self.assertFalse(self.condition(condition, **{"inputs.platform": "validate"}))
        self.assertNotIn("secrets.", jobs["qualify"])
        self.assertNotIn("environment:", jobs["qualify"])
        self.assertIn("for platform in ios android; do", jobs["qualify"])
        self.assertIn("inputs.platform != 'validate'", jobs["qualify"])

    def test_console_preparation_requires_fresh_review_and_exports_only_after_success(self):
        _, jobs = self.workflow_jobs()
        review = next(step for step in jobs["qualify"].split("\n      - ")[1:] if "PLAY_CONSOLE_REVIEWED:" in step)
        self.assertTrue(self.condition(self.step_condition(review)))
        gate = textwrap.dedent(review.split("        run: |\n", 1)[1])
        for reviewed, attempt, valid in (("true", "1", True), ("false", "1", False), ("true", "2", False), ("true", "", False)):
            with self.subTest(reviewed=reviewed, attempt=attempt):
                result = subprocess.run(["bash", "-c", gate], env={"PLAY_CONSOLE_REVIEWED": reviewed, "GITHUB_RUN_ATTEMPT": attempt},
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
                self.assertEqual(result.returncode == 0, valid)
        steps = jobs["android"].split("\n      - ")[1:]
        direct_index = next(index for index, step in enumerate(steps) if "archive: false" in step)
        direct = steps[direct_index]
        self.assertTrue(self.condition(self.step_condition(direct)))
        self.assertFalse(self.condition(self.step_condition(direct), success=False))
        self.assertFalse(self.condition(self.step_condition(direct), **{"inputs.platform": "android"}))
        self.assertIn("path: ${{ runner.temp }}/onesa-mobile-release/artifacts/upload.aab", direct)
        self.assertIn("if-no-files-found: error", direct)
        source_index = next(index for index, step in enumerate(steps) if "release.py source" in step and '--work "$RUNNER_TEMP/onesa-mobile-release"' in step)
        sign_index = next(index for index, step in enumerate(steps) if "release.py sign --platform android" in step)
        self.assertLess(sign_index, source_index)
        self.assertLess(source_index, direct_index)
        self.assertNotIn("continue-on-error:", "".join(steps[:direct_index + 1]))


class FarmerPrivacyAggregationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name) / "repo"
        self.root.mkdir()
        self.work = Path(self.directory.name) / "release"
        self.work.mkdir()
        self.config = {"repository": "DruHustle/fixture", "framework": "expo", "mobilePath": "mobile",
                       "scheme": "SmartFarmer", "generatedNative": False}
        self.rn_version, self.rn_integrity = "0.88.1", "sha512-synthetic-react-native"
        self.name = source_guard.privacy_path(self.config)
        self.path = self.root / self.name
        self.path.parent.mkdir(parents=True)
        self.original = {"NSPrivacyTracking": False, "NSPrivacyTrackingDomains": [],
                         "NSPrivacyCollectedDataTypes": [{"NSPrivacyCollectedDataType": "SyntheticFixture",
                                                          "NSPrivacyCollectedDataTypeLinked": True}],
                         source_guard.PRIVACY_APIS: [self.entry("FileTimestamp", ["ABCD.1"])]}
        self.path.write_bytes(plistlib.dumps(self.original))
        (self.root / ".gitignore").write_text("mobile/node_modules/\nmobile/ios/Pods/\nmobile/ios/Podfile.lock\n")
        (self.root / "mobile/App.ts").write_text("export const synthetic = true;\n")
        locked = {"packages": {"node_modules/react-native": {
            "version": self.rn_version,
            "integrity": self.rn_integrity},
            "node_modules/expo-file-system": {"version": "58.0.13", "integrity": "sha512-synthetic-filesystem"}}}
        (self.root / "mobile/package-lock.json").write_text(json.dumps(locked))
        self.dependency = self.root / "mobile/node_modules/react-native"
        self.dependency.mkdir(parents=True)
        (self.dependency / "package.json").write_text(json.dumps({"name": "react-native", "version": self.rn_version}))
        # Synthetic dependency bytes exercise content pinning without requiring
        # CocoaPods or npm dependencies in this credential-free Python suite.
        inputs = {"scripts/cocoapods/privacy_manifest_utils.rb": b"# synthetic aggregation helper\n",
                  "React/Resources/PrivacyInfo.xcprivacy": plistlib.dumps({source_guard.PRIVACY_APIS: [
                      self.entry("FileTimestamp", ["C617.1"]), self.entry("UserDefaults", ["CA92.1"])]}),
                  "ReactCommon/react/timing/PrivacyInfo.xcprivacy": plistlib.dumps({source_guard.PRIVACY_APIS: [
                      self.entry("SystemBootTime", ["35F9.1"])]})}
        for name, data in inputs.items():
            path = self.dependency / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.filesystem = self.root / "mobile/node_modules/expo-file-system"
        self.filesystem.mkdir(parents=True)
        (self.filesystem / "package.json").write_text(json.dumps({"name": "expo-file-system", "version": "58.0.13"}))
        filesystem_inputs = {
            "ios/ExpoFileSystem.podspec": b"# synthetic resource_bundles privacy input\n",
            "ios/PrivacyInfo.xcprivacy": plistlib.dumps({source_guard.PRIVACY_APIS: [
                self.entry("FileTimestamp", ["0A2A.1", "3B52.1"]),
                self.entry("DiskSpace", ["E174.1", "85F4.1"])]})}
        for name, data in filesystem_inputs.items():
            path = self.filesystem / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.input_files = [(self.dependency / name, data) for name, data in inputs.items()]
        self.input_files += [(self.filesystem / name, data) for name, data in filesystem_inputs.items()]
        contract = {"schema": 1, "target": self.config, "packages": {
            "node_modules/react-native": {"name": "react-native", "version": self.rn_version,
                "integrity": self.rn_integrity, "files": {name: hashlib.sha256(data).hexdigest() for name, data in inputs.items()}},
            "node_modules/expo-file-system": {"name": "expo-file-system", "version": "58.0.13",
                "integrity": "sha512-synthetic-filesystem",
                "files": {name: hashlib.sha256(data).hexdigest() for name, data in filesystem_inputs.items()}}}}
        podfile = self.root / "mobile/ios/Podfile"
        podfile.write_text("# synthetic reviewed precompiled Podfile\n")
        autolinking = self.root / "mobile/node_modules/expo-modules-autolinking"
        autolinking.mkdir()
        (autolinking / "package.json").write_text(json.dumps({"name": "expo-modules-autolinking", "version": "58.0.17"}))
        (autolinking / "selection.rb").write_bytes(b"# synthetic pinned selector\n")
        locked["packages"]["node_modules/expo-modules-autolinking"] = {
            "version": "58.0.17", "integrity": "sha512-synthetic-autolinker"}
        (self.root / "mobile/package-lock.json").write_text(json.dumps(locked))
        archive = self.filesystem / "precompiled.tar.gz"
        archive.write_bytes(b"synthetic pinned tarball")
        members = {"ExpoFileSystem.xcframework/Info.plist": b"synthetic pinned framework info",
                   "ExpoFileSystem.xcframework/ios-arm64/ExpoFileSystem.framework/PrivacyInfo.xcprivacy":
                       filesystem_inputs["ios/PrivacyInfo.xcprivacy"]}
        self.profile = {"id": "expo-filesystem-precompiled-58.0.13",
            "configurationFiles": {"ios/Podfile": hashlib.sha256(podfile.read_bytes()).hexdigest()},
            "autolinking": {"package": "node_modules/expo-modules-autolinking", "name": "expo-modules-autolinking",
                "version": "58.0.17", "integrity": "sha512-synthetic-autolinker",
                "files": {"selection.rb": hashlib.sha256((autolinking / "selection.rb").read_bytes()).hexdigest()}},
            "framework": {"pod": "ExpoFileSystem", "podspec": "../node_modules/expo-file-system/ios/ExpoFileSystem.podspec",
                "archives": {"node_modules/expo-file-system/precompiled.tar.gz": hashlib.sha256(archive.read_bytes()).hexdigest()},
                "members": {name: hashlib.sha256(data).hexdigest() for name, data in members.items()}},
            "appAPIs": {"NSPrivacyAccessedAPICategoryUserDefaults": ["CA92.1"],
                        "NSPrivacyAccessedAPICategoryFileTimestamp": ["C617.1"],
                        "NSPrivacyAccessedAPICategorySystemBootTime": ["35F9.1"]}}
        contract["profile"] = self.profile
        write_selected_pod_fixture(self.root, "mobile", self.profile, members)
        self.pins = patch.object(source_guard, "load_privacy_inputs", return_value=contract)
        self.pins.start()
        self.addCleanup(self.pins.stop)
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Synthetic release fixture")
        self.git("config", "user.email", "review@example.invalid")
        self.git("add", ".")
        self.git("commit", "-m", "Synthetic reviewed privacy declarations")
        source_guard.initialize(self.config, self.work, self.root)
        self.prepared = copy.deepcopy(self.original)
        self.prepared[source_guard.PRIVACY_APIS] = [self.entry("UserDefaults", ["CA92.1"]),
            self.entry("FileTimestamp", ["C617.1", "ABCD.1"]), self.entry("SystemBootTime", ["35F9.1"])]

    def tearDown(self):
        self.directory.cleanup()

    @staticmethod
    def entry(kind, reasons):
        return {"NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategory" + kind,
                "NSPrivacyAccessedAPITypeReasons": reasons}

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout

    def checkpoint(self, value=None, stage="pods"):
        self.path.write_bytes(plistlib.dumps(self.prepared if value is None else value))
        return source_guard.verify(self.config, self.work, self.root, stage=stage,
                                   allowed=source_guard.preparation_paths(self.config, "ios", "pods"))

    def test_selected_precompiled_aggregation_preserves_existing_declarations_and_is_bound(self):
        self.assertRegex(self.checkpoint(), r"^[a-f0-9]{64}$")
        record = json.loads((self.work / "source-state.json").read_text())
        transform = record["transforms"][-1]
        self.assertEqual(transform["stage"], "pods")
        self.assertEqual(transform["paths"], [self.name])
        self.assertEqual(transform["privacyAggregation"]["packages"][0]["version"], self.rn_version)
        self.assertEqual(sum(len(package["inputs"]) for package in transform["privacyAggregation"]["packages"]), 5)
        self.assertEqual(transform["privacyAggregation"]["profile"]["id"], self.profile["id"])
        source_guard.verify(self.config, self.work, self.root)
        changed = copy.deepcopy(self.prepared)
        changed[source_guard.PRIVACY_APIS][0]["NSPrivacyAccessedAPITypeReasons"] = ["CA92.2"]
        self.path.write_bytes(plistlib.dumps(changed))
        with self.assertRaises(ValueError):
            source_guard.verify(self.config, self.work, self.root)

    def test_privacy_collection_tracking_and_other_plist_values_cannot_change(self):
        mutations = [lambda value: value.update(NSPrivacyTracking=True),
                     lambda value: value.update(NSPrivacyCollectedDataTypes=[]),
                     lambda value: value.update(NSPrivacyTrackingDomains=["synthetic.example"]),
                     lambda value: value.update(Unexpected="value"),
                     lambda value: value.pop("NSPrivacyCollectedDataTypes"),
                     lambda value: value["NSPrivacyCollectedDataTypes"][0].update(NSPrivacyCollectedDataTypeLinked=1)]
        for mutate in mutations:
            value = copy.deepcopy(self.prepared)
            mutate(value)
            with self.subTest(mutation=mutate), self.assertRaisesRegex(ValueError, "privacy collection"):
                self.checkpoint(value)

    def test_missing_existing_or_core_reasons_and_unreviewed_new_reasons_are_refused(self):
        mutations = [lambda value: value[source_guard.PRIVACY_APIS].pop(),
                     lambda value: value[source_guard.PRIVACY_APIS][1].update(NSPrivacyAccessedAPITypeReasons=["C617.1"]),
                     lambda value: value[source_guard.PRIVACY_APIS][1].update(NSPrivacyAccessedAPITypeReasons=["3B52.1"]),
                     lambda value: value[source_guard.PRIVACY_APIS][0].update(NSPrivacyAccessedAPITypeReasons=["CA92.2"]),
                     lambda value: value[source_guard.PRIVACY_APIS].append(self.entry("DiskSpace", ["E174.1"]))]
        for mutate in mutations:
            value = copy.deepcopy(self.prepared)
            mutate(value)
            with self.subTest(mutation=mutate), self.assertRaisesRegex(ValueError, "reviewed aggregation"):
                self.checkpoint(value)

    def test_duplicate_or_arbitrary_api_records_and_malformed_plists_are_refused(self):
        mutations = [lambda value: value[source_guard.PRIVACY_APIS].append(copy.deepcopy(value[source_guard.PRIVACY_APIS][0])),
                     lambda value: value[source_guard.PRIVACY_APIS][0].update(NSPrivacyAccessedAPITypeReasons=["CA92.1", "CA92.1"]),
                     lambda value: value[source_guard.PRIVACY_APIS][0].update(Unexpected="value"),
                     lambda value: value[source_guard.PRIVACY_APIS][0].update(NSPrivacyAccessedAPITypeReasons=["not-a-reason"]),
                     lambda value: value.update(NSPrivacyAccessedAPITypes="not-a-list")]
        for mutate in mutations:
            value = copy.deepcopy(self.prepared)
            mutate(value)
            with self.subTest(mutation=mutate), self.assertRaises(ValueError):
                self.checkpoint(value)
        for data in [b"not a plist", plistlib.dumps(self.prepared).replace(
                b"<dict>", b"<dict><key>NSPrivacyTracking</key><true/>", 1)]:
            self.path.write_bytes(data)
            with self.assertRaisesRegex(ValueError, "valid plist"):
                source_guard.verify(self.config, self.work, self.root, stage="pods",
                                    allowed=source_guard.preparation_paths(self.config, "ios", "pods"))

    def test_dependency_content_version_and_lock_integrity_must_match_reviewed_inputs(self):
        for path, original in self.input_files:
            path.write_bytes(original + b"changed")
            with self.subTest(input=path), self.assertRaisesRegex(ValueError, "reviewed dependency"):
                self.checkpoint()
            path.write_bytes(original)
        path = self.dependency / "package.json"
        path.write_text(json.dumps({"version": "0.88.2"}))
        with self.assertRaisesRegex(ValueError, "renewed source review"):
            self.checkpoint()
        path.write_text(json.dumps({"name": "react-native", "version": self.rn_version}))
        path = self.root / "mobile/package-lock.json"
        value = json.loads(path.read_text())
        value["packages"]["node_modules/react-native"]["integrity"] = "sha512-changed"
        path.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError, "renewed source review"):
            self.checkpoint()

    def test_privacy_permission_is_limited_to_pods_and_never_includes_other_app_source(self):
        for stage in [None, "verify", "native-sync", "app-target-signing"]:
            with self.subTest(stage=stage), self.assertRaisesRegex(ValueError, "CocoaPods checkpoint"):
                self.checkpoint(stage=stage)
        (self.root / "mobile/App.ts").write_text("unexpected application edit")
        with self.assertRaisesRegex(ValueError, "mobile/App.ts"):
            self.checkpoint()

    def test_manifest_deletion_mode_changes_and_symlink_replacement_are_refused(self):
        self.path.unlink()
        with self.assertRaisesRegex(ValueError, "may not delete"):
            source_guard.verify(self.config, self.work, self.root, stage="pods",
                                allowed=source_guard.preparation_paths(self.config, "ios", "pods"))
        self.path.write_bytes(plistlib.dumps(self.prepared))
        self.path.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "non-executable"):
            self.checkpoint()
        self.path.unlink()
        self.path.symlink_to(self.root / "mobile/App.ts")
        with self.assertRaisesRegex(ValueError, "symlinks"):
            source_guard.verify(self.config, self.work, self.root, stage="pods",
                                allowed=source_guard.preparation_paths(self.config, "ios", "pods"))

    def test_filesystem_version_and_lock_identity_are_pinned_independently(self):
        metadata = self.filesystem / "package.json"
        original = metadata.read_bytes()
        for value in [{"name": "expo-file-system", "version": "58.0.14"},
                      {"name": "other", "version": "58.0.13"}]:
            metadata.write_text(json.dumps(value))
            with self.assertRaisesRegex(ValueError, "renewed source review"):
                self.checkpoint()
        metadata.write_bytes(original)
        lock = self.root / "mobile/package-lock.json"
        value = json.loads(lock.read_text())
        value["packages"]["node_modules/expo-file-system"]["integrity"] = "sha512-changed"
        lock.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError, "renewed source review"):
            self.checkpoint()

    def test_postpods_dependency_content_mode_and_links_remain_in_custody(self):
        digest = self.checkpoint()
        for path, original in self.input_files:
            path.write_bytes(original + b"changed after pods")
            with self.subTest(input=path), self.assertRaisesRegex(ValueError, "reviewed dependency"):
                source_guard.verify(self.config, self.work, self.root)
            path.write_bytes(original)
        path = self.filesystem / "ios/PrivacyInfo.xcprivacy"
        path.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "non-executable"):
            source_guard.verify(self.config, self.work, self.root)
        path.chmod(0o644)
        original = path.read_bytes()
        replacement = self.filesystem / "same-bytes.xcprivacy"
        replacement.write_bytes(original)
        path.unlink()
        path.symlink_to(replacement)
        with self.assertRaisesRegex(ValueError, "symlinks"):
            source_guard.verify(self.config, self.work, self.root)
        path.unlink()
        path.write_bytes(original)
        self.assertEqual(source_guard.verify(self.config, self.work, self.root), digest)

    def test_unchanged_tracked_aggregate_still_records_durable_dependency_validation(self):
        self.path.write_bytes(plistlib.dumps(self.prepared))
        self.git("add", self.name)
        self.git("commit", "-m", "Synthetic already aggregated source manifest")
        source_guard.initialize(self.config, self.work, self.root)
        digest = source_guard.verify(self.config, self.work, self.root, stage="pods",
                                     allowed=source_guard.preparation_paths(self.config, "ios", "pods"))
        record = json.loads((self.work / "source-state.json").read_text())
        self.assertEqual(record["transforms"][-1]["paths"], [])
        self.assertIn("privacyAggregation", record["transforms"][-1])
        self.assertEqual(source_guard.verify(self.config, self.work, self.root), digest)
        target = self.filesystem / "ios/PrivacyInfo.xcprivacy"
        target.write_bytes(target.read_bytes() + b"changed after unchanged pods")
        with self.assertRaisesRegex(ValueError, "reviewed dependency"):
            source_guard.verify(self.config, self.work, self.root)

    def test_source_union_is_rejected_in_the_proven_precompiled_profile(self):
        value = copy.deepcopy(self.prepared)
        value[source_guard.PRIVACY_APIS].append(self.entry("DiskSpace", ["E174.1", "85F4.1"]))
        value[source_guard.PRIVACY_APIS][1]["NSPrivacyAccessedAPITypeReasons"] += ["0A2A.1", "3B52.1"]
        with self.assertRaisesRegex(ValueError, "reviewed aggregation"):
            self.checkpoint(value)
        self.checkpoint()

    def test_source_fallback_and_environment_overrides_are_not_qualified(self):
        overrides = {"EXPO_USE_PRECOMPILED_MODULES": "0", "RCT_USE_PREBUILT_RNCORE": "0",
                     "RCT_USE_RN_DEP": "0", "EXPO_PRECOMPILED_MODULES_PATH": "/synthetic",
                     "EXPO_PRECOMPILED_MODULES_BASE_URL": "https://synthetic.invalid",
                     "EXPO_USE_SOURCE_MODULES": "1", "EXPO_PRECOMPILED_FLAVOR": "release"}
        for name, value in overrides.items():
            with self.subTest(name=name), patch.dict(os.environ, {name: value}), self.assertRaises(ValueError):
                self.checkpoint()
        self.checkpoint()

    def test_profile_configuration_selector_and_tarball_are_pinned(self):
        paths = [self.root / "mobile/ios/Podfile",
                 self.root / "mobile/node_modules/expo-modules-autolinking/selection.rb",
                 self.filesystem / "precompiled.tar.gz"]
        for path in paths:
            original = path.read_bytes()
            path.write_bytes(original + b"changed profile")
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "profile input"):
                self.checkpoint()
            path.write_bytes(original)
        metadata = self.root / "mobile/node_modules/expo-modules-autolinking/package.json"
        value = json.loads(metadata.read_text())
        value["version"] = "58.0.18"
        metadata.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError, "autolinker identity"):
            self.checkpoint()

    def test_selected_lock_and_framework_remain_bound_after_preparation(self):
        digest = self.checkpoint()
        manifest = self.root / "mobile/ios/Pods/Manifest.lock"
        lock = self.root / "mobile/ios/Podfile.lock"
        original = lock.read_bytes()
        lock.write_bytes(original.replace(b"COCOAPODS: 1.16.2", b"COCOAPODS: 1.16.3"))
        manifest.write_bytes(lock.read_bytes())
        with self.assertRaisesRegex(ValueError, "profile changed after preparation"):
            source_guard.verify(self.config, self.work, self.root)
        lock.write_bytes(original)
        manifest.write_bytes(original)
        member = next(iter(self.profile["framework"]["members"]))
        path = self.root / "mobile/ios/Pods/ExpoFileSystem" / member
        original = path.read_bytes()
        path.write_bytes(original + b"changed")
        with self.assertRaisesRegex(ValueError, "framework privacy metadata"):
            source_guard.verify(self.config, self.work, self.root)
        path.write_bytes(original)
        self.assertEqual(source_guard.verify(self.config, self.work, self.root), digest)

    def test_unsigned_archive_inspects_actual_postpods_manifest_against_git(self):
        with self.assertRaisesRegex(ValueError, "reviewed aggregation"):
            source_guard.inspect_prepared_privacy(self.config, self.root)
        self.checkpoint()
        proof = source_guard.inspect_prepared_privacy(self.config, self.root)
        self.assertEqual(proof["sourceSha"], self.git("rev-parse", "HEAD").decode().strip())
        self.assertEqual(proof["manifestSha256"], hashlib.sha256(self.path.read_bytes()).hexdigest())
        changed = copy.deepcopy(self.prepared)
        changed["NSPrivacyTracking"] = True
        self.path.write_bytes(plistlib.dumps(changed))
        with self.assertRaisesRegex(ValueError, "privacy collection"):
            source_guard.inspect_prepared_privacy(self.config, self.root)

    def test_dependency_manifest_and_parent_symlinks_are_rejected(self):
        path = self.filesystem / "ios/PrivacyInfo.xcprivacy"
        original = path.read_bytes()
        alternative = self.filesystem / "replacement.xcprivacy"
        alternative.write_bytes(original)
        path.unlink()
        path.symlink_to(alternative)
        with self.assertRaisesRegex(ValueError, "symlinks"):
            self.checkpoint()

        path.unlink()
        path.write_bytes(original)
        moved = self.filesystem / "original-ios"
        path.parent.rename(moved)
        path.parent.symlink_to(moved, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlinks"):
            self.checkpoint()

    def test_tracked_manifest_parent_cannot_be_replaced_after_valid_preparation(self):
        self.checkpoint()
        replacement = self.dependency / "manifest-fixture"
        self.path.parent.rename(replacement)
        self.path.parent.symlink_to(replacement, target_is_directory=True)
        (self.root / ".git/info/exclude").write_text(str(self.path.parent.relative_to(self.root)) + "\n")
        with self.assertRaisesRegex(ValueError, "symlinks"):
            source_guard.verify(self.config, self.work, self.root)


class RetainedPrecompiledPrivacyTests(unittest.TestCase):
    """Real archive/dependency bytes, with explicit synthetic lock serialization."""

    def setUp(self):
        self.fixtures = Path(__file__).with_name("fixtures") / "privacy"
        self.provenance = json.loads((self.fixtures / "provenance.json").read_text())
        for name, expected in self.provenance["files"].items():
            self.assertEqual(hashlib.sha256((self.fixtures / name).read_bytes()).hexdigest(), expected)
        self.original = source_guard.privacy_plist((self.fixtures / "app-original.xcprivacy").read_bytes())
        self.prepared = source_guard.privacy_plist((self.fixtures / "app-precompiled.xcprivacy").read_bytes())
        self.profile = source_guard.load_privacy_inputs()["profile"]
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.config = {"mobilePath": "mobile"}
        (self.root / "mobile/ios").mkdir(parents=True)
        # Selection parsing is tested independently from the pinned profile inputs.
        (self.root / "mobile/ios/Podfile").write_bytes(b"# synthetic lock serialization fixture\n")
        members = {name: (self.fixtures / ("framework-info.plist" if name.endswith("Info.plist")
                                           else "filesystem.xcprivacy")).read_bytes()
                   for name in self.profile["framework"]["members"]}
        write_selected_pod_fixture(self.root, "mobile", self.profile, members)

    def test_real_081_and_836_app_manifest_matches_only_the_proven_precompiled_profile(self):
        self.assertEqual(self.provenance["app"]["manifestSha256"],
                         "23decadbb267f1ab336f7e0ac14b8384568cc7c866a043c3ccc01eba2d7247f5")
        proof = source_guard.selected_privacy_profile(self.config, self.root, self.profile)
        self.assertEqual(proof["frameworkMembers"], self.profile["framework"]["members"])
        self.assertEqual(source_guard.validate_privacy_contents(self.original, self.prepared, self.profile["appAPIs"]),
                         sorted(self.profile["appAPIs"]))
        filesystem = source_guard.privacy_plist((self.fixtures / "filesystem.xcprivacy").read_bytes())
        self.assertIn("NSPrivacyAccessedAPICategoryDiskSpace", source_guard.privacy_apis(filesystem))
        self.assertNotIn("NSPrivacyAccessedAPICategoryDiskSpace", source_guard.privacy_apis(self.prepared))

    def test_real_app_wrong_missing_or_extra_reasons_are_rejected(self):
        mutations = [lambda value: value[source_guard.PRIVACY_APIS].pop(),
                     lambda value: value[source_guard.PRIVACY_APIS][0].update(NSPrivacyAccessedAPITypeReasons=["CA92.2"]),
                     lambda value: value[source_guard.PRIVACY_APIS].extend(
                         source_guard.privacy_plist((self.fixtures / "filesystem.xcprivacy").read_bytes())[source_guard.PRIVACY_APIS])]
        for mutate in mutations:
            value = copy.deepcopy(self.prepared)
            mutate(value)
            with self.subTest(mutation=mutate), self.assertRaises(ValueError):
                source_guard.validate_privacy_contents(self.original, value, self.profile["appAPIs"])

    def test_real_app_tracking_collection_and_types_remain_unchanged(self):
        for key, value in [("NSPrivacyTracking", True), ("NSPrivacyTracking", 0),
                           ("NSPrivacyCollectedDataTypes", []), ("NSPrivacyTrackingDomains", ["synthetic.invalid"])]:
            changed = plistlib.loads(plistlib.dumps(self.prepared))
            changed[key] = value
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, "privacy collection"):
                source_guard.validate_privacy_contents(self.original, changed, self.profile["appAPIs"])

    def test_source_fallback_stale_or_ambiguous_selection_is_rejected(self):
        lock = self.root / "mobile/ios/Podfile.lock"
        installed = self.root / "mobile/ios/Pods/Manifest.lock"
        original = lock.read_text()
        mutations = [lambda text: text.replace(":podspec:", ":path:"),
                     lambda text: text.replace("58.0.13", "58.0.14"),
                     lambda text: text.replace("PODFILE CHECKSUM: ", "PODFILE CHECKSUM: 0"),
                     lambda text: text.replace("  ExpoFileSystem:\n", "  ExpoFileSystem:\n    :path: stale\n"),
                     lambda text: text.replace("PODFILE CHECKSUM:", "  'ExpoFileSystem':\n    :path: stale\n\nPODFILE CHECKSUM:"),
                     lambda text: text + "\nEXTERNAL SOURCES:\n  ExpoFileSystem:\n    :path: stale\n"]
        for mutate in mutations:
            lock.write_text(mutate(original))
            installed.write_bytes(lock.read_bytes())
            with self.subTest(mutation=mutate), self.assertRaises(ValueError):
                source_guard.selected_privacy_profile(self.config, self.root, self.profile)
        lock.write_text(original)
        with self.assertRaisesRegex(ValueError, "selected lock"):
            source_guard.selected_privacy_profile(self.config, self.root, self.profile)

    def test_actual_framework_resources_cannot_change_or_gain_a_root_source_manifest(self):
        base = self.root / "mobile/ios/Pods/ExpoFileSystem"
        for name in self.profile["framework"]["members"]:
            path = base / name
            original = path.read_bytes()
            path.write_bytes(original + b"changed")
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "framework privacy metadata"):
                source_guard.selected_privacy_profile(self.config, self.root, self.profile)
            path.write_bytes(original)
            path.chmod(0o755)
            with self.assertRaisesRegex(ValueError, "non-executable"):
                source_guard.selected_privacy_profile(self.config, self.root, self.profile)
            path.chmod(0o644)
        (base / "PrivacyInfo.xcprivacy").write_bytes((self.fixtures / "filesystem.xcprivacy").read_bytes())
        with self.assertRaisesRegex(ValueError, "Unexpected source privacy"):
            source_guard.selected_privacy_profile(self.config, self.root, self.profile)


class PackagedPayloadTests(unittest.TestCase):
    def setUp(self):
        self.config = {"framework": "capacitor", "appId": "com.onesa.pasofi"}
        self.embedded = {"appId": "com.onesa.pasofi", "plugins": {"PasoFiCustomerApi": {"origin": "https://pasofi.mobile.onesa.eu"}}}
        self.payload = {"capacitor.config.json": json.dumps(self.embedded).encode(),
                        "public/index.html": b'<script type="module" src="/assets/app.js"></script>',
                        "public/assets/app.js": b"console.log('synthetic application');"}

    def validate_both(self, payload):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ipa = root / "fixture.ipa"
            with zipfile.ZipFile(ipa, "w") as archive:
                for name, data in payload.items():
                    archive.writestr("Payload/App.app/" + name, data)
            with zipfile.ZipFile(ipa) as archive:
                archive.extractall(root / "unpacked")
            release.inspect_ios_payload(root / "unpacked/Payload/App.app", self.config)
            aab = root / "fixture.aab"
            with zipfile.ZipFile(aab, "w") as archive:
                for name, data in payload.items():
                    archive.writestr("base/assets/" + name, data)
            with zipfile.ZipFile(aab) as archive:
                release.validate_capacitor_payload(self.config, set(archive.namelist()), archive.read, prefix="base/assets/")

    def test_both_packaged_formats_require_config_and_actual_referenced_javascript(self):
        self.validate_both(self.payload)
        for name in self.payload:
            for replacement in (None, b""):
                with self.subTest(path=name, replacement=replacement):
                    payload = dict(self.payload)
                    if replacement is None:
                        del payload[name]
                    else:
                        payload[name] = replacement
                    with self.assertRaises(ValueError):
                        self.validate_both(payload)

    def test_wrong_origin_wrong_app_remote_webview_and_stale_entry_are_rejected(self):
        for mutate in (lambda value: value.update(appId="com.onesa.other"),
                       lambda value: value["plugins"]["PasoFiCustomerApi"].update(origin="https://stale.example"),
                       lambda value: value.update(server={"url": "https://remote.example"})):
            embedded = copy.deepcopy(self.embedded)
            mutate(embedded)
            with self.assertRaises(ValueError):
                self.validate_both({**self.payload, "capacitor.config.json": json.dumps(embedded).encode()})
        for source in ("/assets/missing.js", "https://remote.example/app.js", "../assets/app.js"):
            with self.subTest(source=source), self.assertRaises(ValueError):
                self.validate_both({**self.payload, "public/index.html": ('<script src="' + source + '"></script>').encode()})

    def test_expo_ipa_requires_nonempty_embedded_bundle(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / "Fixture.app"
            app.mkdir()
            with self.assertRaises(ValueError):
                release.inspect_ios_payload(app, {"framework": "expo"})
            (app / "main.jsbundle").write_bytes(b"")
            with self.assertRaises(ValueError):
                release.inspect_ios_payload(app, {"framework": "expo"})
            (app / "main.jsbundle").write_bytes(b"synthetic hermes payload")
            release.inspect_ios_payload(app, {"framework": "expo"})


class ExactProductCITests(unittest.TestCase):
    def setUp(self):
        self.sha = "a" * 40
        self.config = {"repository": "DruHustle/fixture", "requiredChecks": ["verify", "native"]}
        self.env = {"GITHUB_TOKEN": "synthetic-read-only-token", "GITHUB_RUN_ID": "99"}
        self.checks = [self.check("verify", 1), self.check("native", 2)]
        self.ref = {"ref": "refs/heads/main", "object": {"type": "commit", "sha": self.sha}}
        reader = patch("ci_gate.read_repository", return_value=self.ref)
        self.read_main = reader.start()
        self.addCleanup(reader.stop)

    def test_main_requires_exact_ref_and_commit_after_independent_ci(self):
        for result in (
            None,
            {},
            {**self.ref, "ref": "refs/heads/staging"},
            {**self.ref, "object": None},
            {**self.ref, "object": {"type": "tag", "sha": self.sha}},
            {**self.ref, "object": {"type": "commit", "sha": "b" * 40}},
        ):
            with self.subTest(result=result), self.assertRaisesRegex(ValueError, "current main"):
                self.read_main.return_value = result
                ci_gate.verify(self.config, self.sha, self.env, call=self.call)

    def test_no_anonymous_fallback_if_private_github_access_is_missing(self):
        with self.assertRaisesRegex(ValueError, "Read-only GitHub"):
            ci_gate.verify(self.config, self.sha, {**self.env, "GITHUB_TOKEN": ""}, call=self.call)
        self.read_main.assert_not_called()
        self.read_main.side_effect = ValueError("Access denied")
        with self.assertRaisesRegex(ValueError, "Access denied"):
            ci_gate.verify(self.config, self.sha, self.env, call=self.call)
        self.read_main.assert_called_once_with(
            self.config["repository"], "git/ref/heads/main", self.env["GITHUB_TOKEN"]
        )

    def check(self, name, identifier):
        return {"name": name, "id": identifier, "head_sha": self.sha, "app": {"id": 15368, "slug": "github-actions"},
                "status": "completed", "conclusion": "success",
                "details_url": f"https://github.com/DruHustle/fixture/actions/runs/10/job/{identifier}"}

    def call(self, *args):
        return {"total_count": len(self.checks), "check_runs": self.checks}

    def test_only_successful_exact_source_independent_product_checks_pass(self):
        ci_gate.verify(self.config, self.sha, self.env, call=self.call)
        for status, conclusion in [("queued", None), ("in_progress", None), ("completed", "skipped"),
                                   ("completed", "neutral"), ("completed", "cancelled"), ("completed", "failure")]:
            with self.subTest(status=status, conclusion=conclusion):
                self.checks[1].update(status=status, conclusion=conclusion)
                with self.assertRaisesRegex(ValueError, "native"):
                    ci_gate.verify(self.config, self.sha, self.env, call=self.call)

    def test_missing_forged_wrong_source_and_current_dispatch_checks_cannot_pass(self):
        for mutate in (lambda checks: checks.pop(),
                       lambda checks: checks[1].update(app={"id": 1, "slug": "other"}),
                       lambda checks: checks[1].update(head_sha="b" * 40),
                       lambda checks: checks[1].update(details_url="https://github.com/DruHustle/fixture/actions/runs/99/job/2")):
            self.checks = [self.check("verify", 1), self.check("native", 2)]
            mutate(self.checks)
            with self.assertRaises(ValueError):
                ci_gate.verify(self.config, self.sha, self.env, call=self.call)

    def test_newer_pending_result_blocks_older_success_and_pagination_is_read(self):
        latest = self.check("native", 3)
        latest.update(status="queued", conclusion=None)
        self.checks.append(latest)
        with self.assertRaises(ValueError):
            ci_gate.verify(self.config, self.sha, self.env, call=self.call)
        self.checks.pop()
        pages = []
        def page_call(repository, sha, page, token):
            pages.append(page)
            return {"total_count": 2, "check_runs": [self.checks[page - 1]]}
        ci_gate.verify(self.config, self.sha, self.env, call=page_call)
        self.assertEqual(pages, [1, 2])

    def test_release_jobs_cannot_be_used_as_their_own_product_gate(self):
        for name in ("Native source and release contract", "Sign and publish Google Play internal bundle",
                     "Sign and publish internal TestFlight build", "Prepare signed bundle for Play Console"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                ci_gate.required_checks({"requiredChecks": [name]})


class UnknownAppleOutcomeTests(unittest.TestCase):
    def test_altool_help_accepts_exact_option_on_stdout_or_stderr(self):
        for streams in [(b"--p8-file-path path", b""), (b"", b"--p8-file-path path")]:
            with self.subTest(streams=streams), patch("upload.subprocess.run", return_value=subprocess.CompletedProcess(
                    ["xcrun"], 0, stdout=streams[0], stderr=streams[1])) as runner:
                upload.require_altool_key_path(upload.altool_help())
                self.assertNotIn("APP_STORE_CONNECT_PRIVATE_KEY", runner.call_args.kwargs["env"])
        for near_match in (b"--p8-file-path-extra", b"--other--p8-file-path", b"no matching option"):
            with self.subTest(option=near_match), self.assertRaisesRegex(ValueError, "explicit API key-path"):
                upload.require_altool_key_path((near_match, b""))

    def test_assigned_build_requires_in_testing_readback_and_preserves_known_outcome(self):
        for states in (["READY_FOR_BETA_TESTING", "IN_BETA_TESTING"], ["MISSING_EXPORT_COMPLIANCE"], ["UNRECOGNIZED"]):
            with self.subTest(states=states), tempfile.TemporaryDirectory() as directory:
                work = Path(directory)
                artifacts = work / "artifacts"
                artifacts.mkdir()
                artifact = artifacts / "upload.ipa"
                artifact.write_bytes(b"synthetic IPA")
                path = artifacts / "receipt.json"
                record = {"version": "1.2.3", "buildNumber": "17", "appId": "eu.onesa.fixture"}
                path.write_text(json.dumps({**record, "platform": "ios", "artifactSha256": release.sha256(artifact),
                                            "preparedSourceSha256": "a" * 64, "distribution": "signed-not-uploaded"}))
                responses = [{"data": {"type": "buildBetaDetails", "attributes": {"internalBuildState": state}}}
                             for state in states]
                with patch("upload.upload_apple", return_value={"distribution": "internal-testflight-assigned",
                                                               "buildId": "test-build"}) as assignment, \
                        patch("upload.apple_token", return_value=("synthetic", None)), \
                        patch("upload.request", side_effect=responses) as readback, patch("upload.time.sleep"):
                    if states[-1] == "IN_BETA_TESTING":
                        upload.upload({}, record, "ios", work, source_digest="a" * 64)
                    else:
                        with self.assertRaises(ValueError):
                            upload.upload({}, record, "ios", work, source_digest="a" * 64)
                    assignment.assert_called_once()
                    self.assertEqual(readback.call_count, len(states))
                    for call in readback.call_args_list:
                        self.assertEqual(call.args[:2], ("GET", upload.APPLE + "/v1/builds/test-build/buildBetaDetail"))
                receipt = json.loads(path.read_text())
                self.assertEqual(receipt["distribution"], "internal-testflight-assigned")
                self.assertEqual(receipt.get("internalBuildState"), "IN_BETA_TESTING" if len(states) == 2 else None)

    def test_cli_failure_is_neutral_and_never_exposes_command_arguments(self):
        with self.assertRaises(ValueError) as caught:
            release.command("python3", "-c", "import sys; sys.exit(7)", "synthetic-secret")
        self.assertNotIn("synthetic-secret", str(caught.exception))
        self.assertNotIn("no upload completed", str(caught.exception))

    def test_altool_nonzero_timeout_and_interrupt_are_unknown_without_retry(self):
        record = {"appId": "com.onesa.pasofi", "version": "1.2.3", "buildNumber": "17"}
        env = {"APP_STORE_CONNECT_KEY_ID": "SYNTHETIC1", "APP_STORE_CONNECT_ISSUER_ID": "synthetic",
               "APP_STORE_CONNECT_APP_ID": "123"}
        for error in (ValueError("xcrun failed (exit 1)"), subprocess.TimeoutExpired("synthetic-secret", 1), KeyboardInterrupt()):
            with self.subTest(error=type(error).__name__), tempfile.TemporaryDirectory() as directory:
                private = Path(directory)
                with patch.dict(os.environ, env), patch("upload.apple_token", return_value=("synthetic", private / "key.p8")), \
                     patch("upload.verify_apple_destination"), patch("upload.request", return_value={"data": []}), \
                     patch("upload.altool_help", return_value=(b"", b"--p8-file-path")), \
                     patch("upload.command", side_effect=[b"", error]) as command, \
                     self.assertRaisesRegex(ValueError, "Apple upload response unknown") as caught:
                    upload.upload_apple(record, private / "fixture.ipa", private)
                self.assertNotIn("synthetic-secret", str(caught.exception))
                self.assertEqual(sum("--upload-app" in call.args for call in command.call_args_list), 1)

    def test_unknown_receipt_is_preserved_credential_files_removed_and_second_attempt_blocked(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            artifacts = work / "artifacts"
            artifacts.mkdir()
            artifact = artifacts / "upload.ipa"
            artifact.write_bytes(b"synthetic signed IPA")
            record = {"schema": 1, "repository": "DruHustle/fixture", "appId": "eu.onesa.fixture", "sourceSha": "a" * 40,
                      "version": "1.2.3", "buildNumber": "17"}
            receipt = {**record, "platform": "ios", "artifactSha256": release.sha256(artifact),
                       "preparedSourceSha256": "b" * 64, "distribution": "signed-not-uploaded"}
            path = artifacts / "receipt.json"
            path.write_text(json.dumps(receipt))
            def unknown(record, artifact, private):
                (private / "synthetic.p8").write_text("synthetic credential")
                raise ValueError("Apple upload response unknown")
            with patch("upload.upload_apple", side_effect=unknown) as provider, self.assertRaises(ValueError):
                upload.upload({}, record, "ios", work, source_digest="b" * 64)
            provider.assert_called_once()
            self.assertEqual(json.loads(path.read_text())["distribution"], "upload-started-outcome-unknown")
            self.assertEqual(list(work.glob("provider-credential-*")), [])
            with patch("upload.upload_apple") as provider, self.assertRaises(ValueError):
                upload.upload({}, record, "ios", work, source_digest="b" * 64)
            provider.assert_not_called()
            path.write_text(json.dumps(receipt))
            with patch("upload.upload_apple") as provider, self.assertRaises(ValueError):
                upload.upload({}, record, "ios", work, source_digest="c" * 64)
            provider.assert_not_called()


if __name__ == "__main__":
    unittest.main()
