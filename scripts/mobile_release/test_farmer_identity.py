"""Exercise Android and iOS identity isolation without any provider credentials."""
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import release


class FarmerIdentity(unittest.TestCase):
    def setUp(self):
        self.config = release.load_config()
        self.mobile = release.ROOT / self.config["mobilePath"]

    def test_ios_plist_already_declares_react_native_architecture(self):
        # React Native 0.88 rewrites the stamped plist during pod install unless this is true.
        path = self.mobile / "ios" / self.config["scheme"] / "Info.plist"
        self.assertIs(plistlib.loads(path.read_bytes()).get("RCTNewArchEnabled"), True)

    def test_android_sources_and_preview(self):
        self.assertEqual(self.config["androidPackage"], "onesa.farmer")
        self.assertEqual(self.config["appId"], "onesa.smartfarmer")
        release.source_version(self.config)
        gradle = (self.mobile / "android/app/build.gradle").read_text()
        for key in ("namespace", "applicationId"):
            self.assertIn(key + " 'onesa.farmer'", gradle)
        for name in ("MainActivity", "MainApplication"):
            path = self.mobile / "android/app/src/main/java/onesa/farmer" / (name + ".kt")
            self.assertEqual(path.read_text().splitlines()[0], "package onesa.farmer")
        self.assertIn("APP_ID: onesa.farmer", (release.ROOT / ".github/workflows/android-preview-apk.yml").read_text())

    def test_legacy_or_missing_android_id_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / ".github").mkdir()
            for wrong in (None, "eu.onesa.smartfarmer", "onesa.smartfarmer", "onesa.farmer.debug"):
                config = dict(self.config)
                if wrong is None:
                    del config["androidPackage"]
                else:
                    config["androidPackage"] = wrong
                (root / ".github/mobile-release.json").write_text(json.dumps(config))
                with self.assertRaisesRegex(ValueError, "Android package"):
                    release.load_config(root)

    def test_build_context_cannot_cross_platforms(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"GITHUB_SHA": "a" * 40}), \
                patch("release.command", return_value=b"a" * 40), patch("source_guard.initialize"):
            for platform, other, expected in [("android", "ios", "onesa.farmer"), ("ios", "android", "onesa.smartfarmer")]:
                work = Path(temp) / platform
                release.write_context(self.config, work, "9", platform)
                self.assertEqual(release.read_context(self.config, work, platform)["appId"], expected)
                with self.assertRaisesRegex(ValueError, "Build context"):
                    release.read_context(self.config, work, other)

    def test_android_flows_are_prepared_once_independently_of_sdk_grants(self):
        script = (self.mobile / "acceptance/onesa/device.sh").read_text()
        setup = 'flows=$(python3 "$dir/../android-flows.py")'
        self.assertEqual(script.count(setup), 1)
        android = script.split('case "$platform" in', 1)[1].split("  android)\n", 1)[1]
        self.assertTrue(android.lstrip().startswith(setup))
        self.assertLess(android.index(setup), android.index('$flows/onesa/entry.yaml'))

    def test_shared_maestro_flows_keep_ios_identity_and_target_android(self):
        source = self.mobile / "acceptance"
        output = Path(subprocess.check_output([sys.executable, source / "android-flows.py"], text=True).strip())
        self.addCleanup(shutil.rmtree, output)
        for key in ("login", "onesa/entry", "onesa/android-complete", "accounting-intake-pick", "products"):
            self.assertEqual((output / (key + ".yaml")).read_text().splitlines()[0], "appId: onesa.farmer")
        self.assertEqual((source / "login.yaml").read_text().splitlines()[0], "appId: onesa.smartfarmer")

    def test_ios_native_suites_are_serialized_for_hosted_runner_capacity(self):
        workflow = (release.ROOT / ".github/workflows/native-acceptance.yml").read_text()
        self.assertIn("max-parallel: 1", workflow)
        self.assertNotIn("max-parallel: 2", workflow)
        for suite in ('farm', 'onesa', 'invoice', 'tablet'):
            self.assertIn(f'"{suite}"', workflow)

    def test_tablet_waits_for_project_destination_before_retry(self):
        flow = (self.mobile / "acceptance/tablet.yaml").read_text()
        initial_tap = flow.index("- tapOn:\n    id: project-open-${PROJECT_ID}")
        optional_destination = flow.index(
            "- extendedWaitUntil:\n    visible:\n      id: project-workspace",
            initial_tap,
        )
        retry = flow.index(
            "- runFlow:\n    when:\n      notVisible:\n        id: project-workspace",
            optional_destination,
        )
        mandatory_destination = flow.index(
            "- extendedWaitUntil:\n    visible:\n      id: project-workspace",
            optional_destination + 1,
        )
        self.assertLess(initial_tap, optional_destination)
        self.assertLess(optional_destination, retry)
        self.assertLess(retry, mandatory_destination)
        self.assertIn("    optional: true", flow[optional_destination:retry])
        self.assertIn("        id: project-open-${PROJECT_ID}", flow[retry:mandatory_destination])

    def test_ios_secure_password_is_read_back_before_any_submit(self):
        flow = (self.mobile / "acceptance/credentials.yaml").read_text()
        password = "- inputText: NativeAcceptanceOnly!2026"
        first_input = flow.index(password)
        optional_readback = flow.index(
            "- extendedWaitUntil:\n          visible:\n            id: auth-password",
            first_input,
        )
        retry = flow.index(
            "- runFlow:\n          label: Retype the synthetic password once",
            optional_readback,
        )
        final_readback = flow.index(
            "- assertVisible:\n          id: auth-password",
            retry,
        )
        submit = flow.index("- tapOn:\n    id: auth-submit", final_readback)
        self.assertLess(first_input, optional_readback)
        self.assertLess(optional_readback, retry)
        self.assertLess(retry, final_readback)
        self.assertLess(final_readback, submit)
        section = flow[optional_readback:submit]
        self.assertEqual(section.count("text: '^[•●]{25}        script = (release.ROOT / "scripts/mobile_release/android-gradle.sh").read_text()
        mirror = script.split("name = 'FarmerCentralMirror'", 1)[1]
        self.assertEqual(mirror.count("includeGroup('org.jetbrains.kotlin')"), 1)
        self.assertEqual(mirror.count("includeGroup('io.github.java-diff-utils')"), 1)
        self.assertIn(
            "includeVersion('org.jetbrains.kotlin.jvm', "
            "'org.jetbrains.kotlin.jvm.gradle.plugin', '2.2.0')",
            mirror,
        )
        self.assertNotIn("includeGroup('org.gradle.toolchains')", mirror)
"), 3)
        self.assertEqual(section.count(password), 1)
        self.assertIn("          optional: true", section)
        self.assertNotIn("id: auth-submit", section)

    def test_android_gradle_mirror_covers_locked_transitives(self):
        script = (release.ROOT / "scripts/mobile_release/android-gradle.sh").read_text()
        mirror = script.split("name = 'FarmerCentralMirror'", 1)[1]
        self.assertEqual(mirror.count("includeGroup('org.jetbrains.kotlin')"), 1)
        self.assertEqual(mirror.count("includeGroup('io.github.java-diff-utils')"), 1)
        self.assertIn(
            "includeVersion('org.jetbrains.kotlin.jvm', "
            "'org.jetbrains.kotlin.jvm.gradle.plugin', '2.2.0')",
            mirror,
        )
        self.assertNotIn("includeGroup('org.gradle.toolchains')", mirror)
