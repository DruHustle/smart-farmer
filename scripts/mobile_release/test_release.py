import base64
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import release
import upload


class ReleaseContractTests(unittest.TestCase):
    def test_codesign_certificate_prefix_is_an_attached_option(self):
        prefix = Path("private dir/signer")
        app = Path("Payload/Test App.app")
        with patch.object(release, "command") as command:
            release.extract_apple_certificates(app, prefix)
        command.assert_called_once_with("codesign", "-d", "--extract-certificates=private dir/signer", app)

    def test_codesign_failure_reports_phase_without_arguments(self):
        result = subprocess.CompletedProcess([], 1, b"", b"sensitive output")
        with patch.object(release.subprocess, "run", return_value=result):
            with self.assertRaises(ValueError) as failure:
                release.extract_apple_certificates(Path("private.app"), Path("private/signer"))
        self.assertEqual(str(failure.exception), "codesign certificate extraction failed (exit 1)")

    def setUp(self):
        self.config = {"appId": "eu.onesa.fixture", "framework": "expo", "mobilePath": "mobile", "scheme": "Fixture"}
        self.record = {"appId": "eu.onesa.fixture", "version": "1.2.3", "buildNumber": "17"}

    def test_store_identity_and_package_segments(self):
        config = release.load_config()
        self.assertEqual(config["appId"], "onesa.smartfarmer")
        release.source_version(config)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest = root / ".github/mobile-release.json"
            manifest.parent.mkdir()
            for invalid in ("onesa", "onesa.", ".app", "onesa..app", "onesa.4app", "onesa.bad-id"):
                with self.subTest(app_id=invalid):
                    manifest.write_text(json.dumps({**config, "appId": invalid}))
                    with self.assertRaisesRegex(ValueError, "Invalid existing app ID"):
                        release.load_config(root)

    def test_unsigned_bundle_is_configured_before_gradle_locks_the_dsl(self):
        script = (release.ROOT / "scripts/mobile_release/build.sh").read_text()
        hook = script.split("<<'GRADLE'\n", 1)[1].split("\nGRADLE", 1)[0]
        configure, verify = hook.split("gradle.projectsEvaluated", 1)
        self.assertIn("if (gradle.parent == null)", configure)
        self.assertIn("withPlugin('com.android.application')", configure)
        self.assertIn("getByName('androidComponents').finalizeDsl", configure)
        self.assertIn("dsl.buildTypes.getByName('release').signingConfig = null", configure)
        self.assertNotIn("signingConfig", verify)
        self.assertIn("throw new GradleException", verify)

    def test_missing_inputs_report_names_without_values(self):
        with self.assertRaises(ValueError) as caught:
            release.preflight("android", {"ANDROID_PLAY_UPLOAD_STORE_PASSWORD": "synthetic-secret-value"})
        self.assertIn("ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64", str(caught.exception))
        self.assertNotIn("synthetic-secret-value", str(caught.exception))

    def test_all_credential_names_are_removed_from_build_children(self):
        values = {name: "synthetic" for names in release.SECRET_NAMES.values() for name in names}
        values.update({name: "synthetic" for name in release.OIDC_REQUEST_NAMES})
        with patch.dict(os.environ, {**values, "GITHUB_TOKEN": "synthetic", "CI": "1"}):
            env = release.public_environment()
        self.assertEqual(env["CI"], "1")
        self.assertFalse(set(values) & set(env))
        self.assertNotIn("GITHUB_TOKEN", env)

    def test_build_counter_rejects_shell_text_zero_and_overflow(self):
        for value in ("", "0", "01", "-1", "1.2", "1\n", "$(id)", "2100000001", "99999999999"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                release.build_number(value)
        self.assertEqual(release.build_number("2100000000"), "2100000000")

    def test_signer_pin_is_a_complete_sha256(self):
        self.assertEqual(release.fingerprint(":".join(["AB"] * 32)), "ab" * 32)
        for value in ("", "ab" * 20, "g" * 64):
            with self.assertRaises(ValueError):
                release.fingerprint(value)

    def test_source_must_be_canonical_main_and_still_current_before_upload(self):
        sha = "a" * 40
        config = {"repository": "DruHustle/fixture", "requiredChecks": ["verify"]}
        env = {
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": config["repository"],
            "GITHUB_SHA": sha,
            "GITHUB_TOKEN": "synthetic-read-only-token",
            "GITHUB_RUN_ID": "99",
        }
        check = {
            "name": "verify",
            "head_sha": sha,
            "status": "completed",
            "conclusion": "success",
            "app": {"id": 15368, "slug": "github-actions"},
            "details_url": "https://github.com/DruHustle/fixture/actions/runs/10/job/1",
            "id": 1,
        }
        checks = {"total_count": 1, "check_runs": [check]}
        main = {"ref": "refs/heads/main", "object": {"type": "commit", "sha": sha}}
        with (
            patch("release.command", side_effect=[sha.encode(), b""]),
            patch("urllib.request.build_opener") as opener,
        ):
            response = opener.return_value.open.return_value.__enter__.return_value
            response.read.side_effect = [json.dumps(checks).encode(), json.dumps(main).encode()]
            release.check_source(config, sha, env=env)
            request = opener.return_value.open.call_args.args[0]
            self.assertEqual(
                request.full_url,
                "https://api.github.com/repos/DruHustle/fixture/git/ref/heads/main",
            )
            self.assertEqual(request.get_header("Authorization"), "Bearer " + env["GITHUB_TOKEN"])
            self.assertIs(opener.call_args.args[0], release.ci_gate.NoRedirect)
        with patch("release.command") as run, self.assertRaises(ValueError):
            release.check_source(
                config, sha, env={**env, "GITHUB_REF": "refs/heads/topic"}
            )
        run.assert_not_called()
        with (
            patch("release.command", side_effect=[sha.encode(), b""]),
            patch("release.ci_gate.read_repository", side_effect=[checks, {
                **main, "object": {"type": "commit", "sha": "b" * 40},
            }]),
            self.assertRaisesRegex(ValueError, "current main"),
        ):
            release.check_source(config, sha, env=env)

    def profile(self):
        cert = b"public-test-certificate"
        return {"UUID": "00000000-0000-4000-8000-000000000000", "TeamIdentifier": ["ABCDEFGHIJ"],
                "ExpirationDate": dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=1),
                "DeveloperCertificates": [cert], "Entitlements": {"application-identifier": "OLDPREFIX.eu.onesa.fixture",
                "com.apple.developer.team-identifier": "ABCDEFGHIJ", "get-task-allow": False, "aps-environment": "production"}}, hashlib.sha256(cert).hexdigest()

    def test_production_push_required(self):
        for value in (None, "development"):
            profile, pin = self.profile()
            profile["Entitlements"]["aps-environment"] = value
            with self.assertRaisesRegex(ValueError, "Push Notifications"):
                release.validate_profile(profile, self.config, "ABCDEFGHIJ", pin)

    def test_profile_download_is_pinned_private_and_fails_closed(self):
        attrs = dict(profileContent="YWJj", profileType="IOS_APP_STORE", profileState="ACTIVE")
        data = dict(type="profiles", id="MVS9788835", attributes=attrs)
        with tempfile.TemporaryDirectory() as tmp, patch.object(upload, "apple_token", return_value=("test", None)):
            work = Path(tmp)
            for invalid in (dict(data, id="another"), *(dict(data, attributes=dict(attrs, **v)) for v in
                            (dict(profileState="INVALID"), dict(profileType="IOS_APP_ADHOC"), dict(profileContent="!")))):
                with self.assertRaises(ValueError):
                    upload.fetch_farmer_profile(work, call=lambda *args: {"data": invalid})
                self.assertEqual(list(work.iterdir()), [])

            def read(method, url, token):
                self.assertEqual((method, url, token), ("GET", upload.APPLE + "/v1/profiles/MVS9788835", "test"))
                return {"data": data}

            upload.fetch_farmer_profile(work, call=read)
            path = work / "farmer.mobileprovision"
            self.assertEqual(path.read_bytes(), b"abc")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(work.iterdir()), [path])

    def test_profile_preserves_legacy_prefix_separate_from_team(self):
        profile, pin = self.profile()
        self.assertEqual(release.validate_profile(profile, self.config, "ABCDEFGHIJ", pin), "OLDPREFIX.eu.onesa.fixture")

    def test_profile_rejects_expiry_wrong_team_wildcard_debug_and_wrong_cert(self):
        mutations = [lambda p: p.update(ExpirationDate=dt.datetime(2000, 1, 1)),
                     lambda p: p.update(TeamIdentifier=["OTHERTEAM1"]),
                     lambda p: p.update(ProvisionedDevices=["device"]),
                     lambda p: p.update(ProvisionsAllDevices=True),
                     lambda p: p.update(DeveloperCertificates=[b"other"]),
                     lambda p: p["Entitlements"].update({"application-identifier": "OLDPREFIX.*"}),
                     lambda p: p["Entitlements"].update({"get-task-allow": True})]
        for mutate in mutations:
            profile, pin = self.profile()
            mutate(profile)
            with self.assertRaises(ValueError):
                release.validate_profile(profile, self.config, "ABCDEFGHIJ", pin)

    def test_native_counter_stamp_preserves_marketing_version_and_app_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            mobile = root / "mobile"
            (mobile / "android/app").mkdir(parents=True)
            (mobile / "android/app/build.gradle").write_text('defaultConfig {\n applicationId "eu.onesa.fixture"\n versionCode 1\n versionName "1.2.3"\n}\n')
            config = {"expo": {"version": "1.2.3", "android": {"package": "eu.onesa.fixture"}, "ios": {"bundleIdentifier": "eu.onesa.fixture"}}}
            (mobile / "app.json").write_text(json.dumps(config))
            release.stamp_native(self.config, self.record, "android", root)
            self.assertIn('versionCode 17', (mobile / "android/app/build.gradle").read_text())
            updated = json.loads((mobile / "app.json").read_text())["expo"]
            self.assertEqual(updated["version"], "1.2.3")
            self.assertEqual(updated["android"]["package"], "eu.onesa.fixture")
            self.assertEqual(updated["ios"]["buildNumber"], "17")

    def test_ios_info_rejects_simulator_wrong_version_and_old_sdk(self):
        info = {"CFBundleIdentifier": self.record["appId"], "CFBundleVersion": "17",
                "CFBundleShortVersionString": "1.2.3", "CFBundleSupportedPlatforms": ["iPhoneOS"],
                "DTPlatformName": "iphoneos", "DTXcode": "2600",
                "ITSAppUsesNonExemptEncryption": False}
        release.validate_ios_info(info, self.config, self.record)
        for key, value in [("CFBundleVersion", "18"), ("CFBundleIdentifier", "eu.onesa.other"),
                           ("CFBundleSupportedPlatforms", ["iPhoneSimulator"]), ("DTXcode", "1600"),
                           ("ITSAppUsesNonExemptEncryption", True), ("ITSAppUsesNonExemptEncryption", "false"),
                           ("ITSAppUsesNonExemptEncryption", None)]:
            with self.assertRaises(ValueError):
                release.validate_ios_info({**info, key: value}, self.config, self.record)

    def test_provider_redirect_and_nonallowlisted_host_are_refused(self):
        for url in ("http://androidpublisher.googleapis.com/", "https://example.com/", "https://androidpublisher.googleapis.com@evil.test/"):
            with self.assertRaises(ValueError):
                upload.request("GET", url, "synthetic")
        self.assertIsNone(upload.NoRedirect().redirect_request(None, None, 302, "", {}, "https://evil.test"))

    def test_jwt_es256_uses_valid_raw_signature_from_real_openssl(self):
        with tempfile.TemporaryDirectory() as directory:
            private = Path(directory)
            key = private / "key.pem"
            subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(key)], check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            token = upload.jwt({"alg": "ES256", "typ": "JWT"}, {"iss": "synthetic", "exp": 123}, key, ec=True)
            signature = base64.urlsafe_b64decode(token.split(".")[2] + "==")
            self.assertEqual(len(signature), 64)
            # Convert JWT raw signature back to DER and verify the actual signed bytes.
            encoded = []
            for part in (signature[:32], signature[32:]):
                value = part.lstrip(b"\0") or b"\0"
                if value[0] & 0x80:
                    value = b"\0" + value
                encoded.append(b"\x02" + bytes([len(value)]) + value)
            content = b"".join(encoded)
            (private / "signature").write_bytes(b"\x30" + bytes([len(content)]) + content)
            public = release.command("openssl", "pkey", "-in", key, "-pubout")
            (private / "public.pem").write_bytes(public)
            result = release.command("openssl", "dgst", "-sha256", "-verify", private / "public.pem",
                                     "-signature", private / "signature", data=".".join(token.split(".")[:2]).encode())
            self.assertIn(b"Verified OK", result)

    def test_external_or_other_app_testflight_group_is_refused(self):
        env = {"APP_STORE_CONNECT_APP_ID": "123", "APP_STORE_CONNECT_INTERNAL_GROUP_ID": "group"}
        def call(method, url, token):
            if "/apps/" in url:
                return {"data": {"id": "123", "attributes": {"bundleId": self.record["appId"]}}}
            return {"data": {"id": "group", "attributes": {"isInternalGroup": False},
                             "relationships": {"app": {"data": {"id": "123"}}}}}
        with patch.dict(os.environ, env), self.assertRaises(ValueError):
            upload.verify_apple_destination(self.record, "synthetic", call=call)

    def test_automatic_distribution_is_read_from_the_verified_internal_group(self):
        env = {"APP_STORE_CONNECT_APP_ID": "123", "APP_STORE_CONNECT_INTERNAL_GROUP_ID": "group"}
        for setting in (True, False, None):
            def call(method, url, token, setting=setting):
                if "/apps/" in url:
                    return {"data": {"id": "123", "attributes": {"bundleId": self.record["appId"]}}}
                return {"data": {"id": "group", "attributes": {"isInternalGroup": True, "hasAccessToAllBuilds": setting},
                                 "relationships": {"app": {"data": {"id": "123"}}}}}
            with self.subTest(setting=setting), patch.dict(os.environ, env):
                self.assertIs(upload.verify_apple_destination(self.record, "synthetic", call=call), setting is True)

    def test_testflight_assignment_is_written_at_most_once_and_refusals_need_proof(self):
        env = {"APP_STORE_CONNECT_INTERNAL_GROUP_ID": "group"}
        def provider(listed, code=404, build="b"):
            calls = []
            def call(method, url, token, body=None):
                calls.append(method)
                if method == "POST" and code:
                    raise upload.ProviderRefused("POST", code)
                return {"data": {"id": build, "relationships": {"betaGroups": {"data": listed}}}}
            return call, calls
        with patch.dict(os.environ, env):
            call, calls = provider([])
            self.assertEqual(upload.assign_apple_build("b", True, "synthetic", call=call), "internal-testflight-automatic")
            self.assertEqual(calls, [])
            call, calls = provider([], code=None)
            self.assertEqual(upload.assign_apple_build("b", False, "synthetic", call=call), "internal-testflight-assigned")
            self.assertEqual(calls, ["POST"])
            call, calls = provider([{"type": "betaGroups", "id": "group"}])
            self.assertEqual(upload.assign_apple_build("b", False, "synthetic", call=call), "internal-testflight-assigned")
            self.assertEqual(calls, ["POST", "GET"])
            for listed, build in (([], "b"), (None, "b"), ([{"type": "betaGroups", "id": "other"}], "b"),
                                  ([{"type": "betaGroups", "id": "group"}], "other")):
                call, calls = provider(listed, build=build)
                with self.subTest(listed=listed, build=build), self.assertRaisesRegex(ValueError, "HTTP 404.*do not upload it again"):
                    upload.assign_apple_build("b", False, "synthetic", call=call)
                self.assertEqual(calls.count("POST"), 1)

    def test_unknown_testflight_response_is_never_treated_as_a_refusal(self):
        calls = []
        def call(method, url, token, body=None):
            calls.append(method)
            raise ValueError("Provider response unknown")
        with patch.dict(os.environ, {"APP_STORE_CONNECT_INTERNAL_GROUP_ID": "group"}), \
             self.assertRaisesRegex(ValueError, "response unknown"):
            upload.assign_apple_build("b", False, "synthetic", call=call)
        self.assertEqual(calls, ["POST"])

    def test_apple_build_requires_both_marketing_and_build_version(self):
        result = {"data": [{"id": "b", "attributes": {"version": "17"}, "relationships": {"preReleaseVersion": {"data": {"id": "v"}}}}],
                  "included": [{"type": "preReleaseVersions", "id": "v", "attributes": {"version": "1.2.3", "platform": "IOS"}}]}
        self.assertEqual(upload.matching_apple_build(result, self.record)["id"], "b")
        result["included"][0]["attributes"]["version"] = "1.2.2"
        self.assertIsNone(upload.matching_apple_build(result, self.record))


class GooglePlayAuthTests(unittest.TestCase):
    def setUp(self):
        self.signing = {"ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64": "synthetic-keystore",
                        "ANDROID_PLAY_UPLOAD_STORE_PASSWORD": "synthetic-store-password",
                        "ANDROID_PLAY_UPLOAD_KEY_PASSWORD": "synthetic-key-password",
                        "ANDROID_PLAY_UPLOAD_ALIAS": "fixture", "ANDROID_PLAY_UPLOAD_CERT_SHA256": "a" * 64}
        self.wif = {"GOOGLE_PLAY_AUTH_MODE": "workload_identity_federation",
                    "GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER": "projects/756595281178/locations/global/workloadIdentityPools/smart-farmer-github/providers/github",
                    "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL": "smart-farmer-play-publisher@onesa-mobile-releases.iam.gserviceaccount.com"}
        self.account = {"type": "service_account", "token_uri": "https://oauth2.googleapis.com/token",
                        "client_email": "fixture@synthetic.iam.gserviceaccount.com", "private_key": "synthetic-private-key"}

    def test_json_remains_the_default_and_requires_the_legacy_secret(self):
        for mode in (None, "", "service_account_json"):
            env = {**self.signing}
            if mode is not None:
                env["GOOGLE_PLAY_AUTH_MODE"] = mode
            with self.subTest(mode=mode):
                self.assertEqual(release.google_play_auth_mode(env), "service_account_json")
                with self.assertRaisesRegex(ValueError, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"):
                    release.preflight("android", env)
                release.preflight("android", {**env, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)})

    def test_wif_preflight_requires_signing_configuration_but_not_json_or_access_token(self):
        env = {**self.signing, **self.wif}
        release.preflight("android", env)
        for name in self.signing:
            missing = {key: value for key, value in env.items() if key != name}
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                release.preflight("android", missing)

    def test_console_preflight_needs_every_signing_input_without_a_google_credential(self):
        with patch("release.google_play_auth_mode") as google_config:
            release.preflight("android", self.signing, signing_only=True)
        google_config.assert_not_called()
        for name in self.signing:
            missing = {key: value for key, value in self.signing.items() if key != name}
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                release.preflight("android", missing, signing_only=True)
        with self.assertRaisesRegex(ValueError, "fingerprint"):
            release.preflight("android", {**self.signing, "ANDROID_PLAY_UPLOAD_CERT_SHA256": "not-a-pin"}, signing_only=True)
        with self.assertRaisesRegex(ValueError, "alias"):
            release.preflight("android", {**self.signing, "ANDROID_PLAY_UPLOAD_ALIAS": "invalid alias"}, signing_only=True)
        # Selecting signing-only in a separate preflight cannot persist a bypass
        # into the ordinary Android release's provider checks.
        with self.assertRaisesRegex(ValueError, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"):
            release.preflight("android", self.signing)

    def test_signing_only_cli_cannot_bypass_source_signing_or_upload_gates(self):
        for command, platform in (("source", "android"), ("sign", "android"),
                                  ("upload", "android"), ("preflight", "ios")):
            argv = ["release.py", command, "--platform", platform, "--signing-only"]
            with self.subTest(command=command, platform=platform), patch.object(sys, "argv", argv), \
                    patch("release.load_config") as config, patch("upload.upload") as provider:
                with self.assertRaisesRegex(ValueError, "allowed only for Android preflight"):
                    release.main()
                config.assert_not_called()
                provider.assert_not_called()

    def test_invalid_or_ambiguous_modes_do_not_select_a_credential_fallback(self):
        for mode in ("wif", "WORKLOAD_IDENTITY_FEDERATION", "workload_identity_federation ", "service_account_json\n"):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "GOOGLE_PLAY_AUTH_MODE"):
                release.google_play_auth_mode({**self.wif, "GOOGLE_PLAY_AUTH_MODE": mode})
        for mode in (None, "", "service_account_json"):
            for field in ("GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER", "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL"):
                env = {field: self.wif[field]}
                if mode is not None:
                    env["GOOGLE_PLAY_AUTH_MODE"] = mode
                with self.subTest(mode=mode, field=field), self.assertRaisesRegex(ValueError, "GOOGLE_PLAY_AUTH_MODE"):
                    release.google_play_auth_mode(env)

    def test_wif_rejects_missing_malformed_or_other_product_identities(self):
        provider = self.wif["GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER"]
        invalid = {"GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER": ["", provider + "/", "https://iam.googleapis.com/" + provider,
                       provider.replace("756595281178", "onesa-mobile-releases"), provider.replace("756595281178", "123456789012"),
                       provider.replace("global", "us-central1"), provider.replace("smart-farmer-github", "pasofi-github-internal"),
                       provider.replace("providers/github", "providers/another")],
                   "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL": ["", "someone@example.com",
                       "pasofi-play-publisher@onesa-mobile-releases.iam.gserviceaccount.com",
                       self.wif["GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL"] + " "]}
        for name, values in invalid.items():
            for value in values:
                with self.subTest(name=name, value=value), self.assertRaisesRegex(ValueError, name):
                    release.preflight("android", {**self.signing, **self.wif, name: value})
        for name in invalid:
            with self.subTest(missing=name), self.assertRaisesRegex(ValueError, name):
                release.preflight("android", {**self.signing, **{key: value for key, value in self.wif.items() if key != name}})

    def test_wif_uses_the_supplied_token_without_json_exchange_or_credential_files(self):
        env = {**self.wif, "GOOGLE_PLAY_ACCESS_TOKEN": "synthetic.short-lived-token",
               "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": "stale-json-must-not-be-read"}
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True), \
                patch("upload.jwt") as jwt, patch("upload.request") as oauth:
            self.assertEqual(upload.google_token(Path(directory)), env["GOOGLE_PLAY_ACCESS_TOKEN"])
            jwt.assert_not_called()
            oauth.assert_not_called()
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_wif_missing_or_malformed_tokens_cannot_fall_back_to_a_json_key(self):
        for token in (None, "", "synthetic token", "synthetic\ntoken", "synthetic;token", "x" * 8193):
            env = {**self.wif, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)}
            if token is not None:
                env["GOOGLE_PLAY_ACCESS_TOKEN"] = token
            with self.subTest(token_length=None if token is None else len(token)), tempfile.TemporaryDirectory() as directory, \
                    patch.dict(os.environ, env, clear=True), patch("upload.jwt") as jwt, patch("upload.request") as oauth:
                with self.assertRaisesRegex(ValueError, "GOOGLE_PLAY_ACCESS_TOKEN") as caught:
                    upload.google_token(Path(directory))
                self.assertNotIn("synthetic", str(caught.exception))
                jwt.assert_not_called()
                oauth.assert_not_called()
                self.assertEqual(list(Path(directory).iterdir()), [])

    def test_legacy_json_keeps_its_original_scope_and_ignores_unselected_access_token(self):
        env = {"GOOGLE_PLAY_AUTH_MODE": "service_account_json", "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account),
               "GOOGLE_PLAY_ACCESS_TOKEN": "unselected-token"}
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True), \
                patch("upload.jwt", return_value="synthetic-assertion") as jwt, \
                patch("upload.request", return_value={"access_token": "synthetic-json-token", "token_type": "Bearer"}) as oauth:
            private = Path(directory)
            self.assertEqual(upload.google_token(private), "synthetic-json-token")
            jwt.assert_called_once()
            self.assertEqual(jwt.call_args.args[1]["scope"], "https://www.googleapis.com/auth/androidpublisher")
            self.assertEqual(jwt.call_args.args[1]["iss"], self.account["client_email"])
            self.assertEqual(oauth.call_args.args, ("POST", "https://oauth2.googleapis.com/token"))
            self.assertEqual((private / "google.pem").stat().st_mode & 0o777, 0o600)


class PlayTransactionTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.artifact = Path(self.directory.name) / "fixture.aab"
        self.artifact.write_bytes(b"synthetic-bundle")
        self.record = {"appId": "eu.onesa.fixture", "version": "1.2.3", "buildNumber": "17"}
        self.calls = []
        self.fail = None
        self.existing = "16"
        self.wrong_hash = False
        reviewed = patch.dict(os.environ, {"PLAY_CONSOLE_REVIEWED": "true", "GITHUB_RUN_ATTEMPT": "1"})
        reviewed.start()
        self.addCleanup(reviewed.stop)

    def tearDown(self):
        self.directory.cleanup()

    def call(self, method, url, token, body=None, content_type=None):
        self.calls.append((method, url, body))
        if self.fail and self.fail in url:
            raise ValueError("synthetic provider outcome")
        if method == "DELETE":
            return {}
        if url.endswith("/edits"):
            return {"id": "owned-edit"}
        if url.endswith("/tracks"):
            return {"tracks": [{"track": "internal", "releases": [{"versionCodes": [self.existing]}]},
                               {"track": "production", "releases": [{"versionCodes": ["15"]}]}]}
        if "/bundles?" in url:
            return {"versionCode": 17, "sha256": "0" * 64 if self.wrong_hash else release.sha256(self.artifact)}
        if url.endswith("/tracks/internal"):
            return body
        if ":commit?" in url:
            return {"id": "owned-edit"}
        return {}

    def test_internal_only_hash_bound_validate_then_commit(self):
        result = upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
        self.assertEqual(result["distribution"], "internal-track-committed")
        writes = [(method, url, body) for method, url, body in self.calls if method == "PUT"]
        self.assertEqual(len(writes), 1)
        self.assertTrue(writes[0][1].endswith("/tracks/internal"))
        self.assertEqual(writes[0][2]["releases"][0]["versionCodes"], ["17"])
        self.assertTrue(self.calls[-2][1].endswith(":validate"))
        self.assertTrue(self.calls[-1][1].endswith(":commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW"))

    def prepare_receipt(self):
        work = Path(self.directory.name)
        artifacts = work / "artifacts"
        artifacts.mkdir()
        self.artifact = artifacts / "upload.aab"
        self.artifact.write_bytes(b"synthetic-bundle")
        receipt = {**self.record, "platform": "android", "artifactSha256": release.sha256(self.artifact),
                   "preparedSourceSha256": "a" * 64, "distribution": "signed-not-uploaded"}
        receipt_file = artifacts / "receipt.json"
        receipt_file.write_text(json.dumps(receipt))
        return work, receipt_file

    def test_unreviewed_console_blocks_before_oauth_edit_or_receipt_change(self):
        work, receipt_file = self.prepare_receipt()
        before = receipt_file.read_bytes()
        for value in (None, "", "false", "1", "True", "true "):
            env = {} if value is None else {"PLAY_CONSOLE_REVIEWED": value}
            with self.subTest(value=value), patch.dict(os.environ, env, clear=True), \
                    patch("upload.google_token") as token, patch("upload.request") as provider:
                with self.assertRaisesRegex(ValueError, "play_console_reviewed"):
                    upload.upload({}, self.record, "android", work, source_digest="a" * 64)
                with self.assertRaisesRegex(ValueError, "play_console_reviewed"):
                    upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
                token.assert_not_called()
                provider.assert_not_called()
                self.assertEqual(self.calls, [])
                self.assertEqual(receipt_file.read_bytes(), before)

    def test_rerun_or_missing_attempt_blocks_before_oauth_edit_or_receipt_change(self):
        work, receipt_file = self.prepare_receipt()
        before = receipt_file.read_bytes()
        for value in (None, "", "0", "01", "2", "true", "1 "):
            env = {"PLAY_CONSOLE_REVIEWED": "true"}
            if value is not None:
                env["GITHUB_RUN_ATTEMPT"] = value
            with self.subTest(value=value), patch.dict(os.environ, env, clear=True), \
                    patch("upload.google_token") as token, patch("upload.request") as provider:
                with self.assertRaisesRegex(ValueError, "GITHUB_RUN_ATTEMPT"):
                    upload.upload({}, self.record, "android", work, source_digest="a" * 64)
                with self.assertRaisesRegex(ValueError, "GITHUB_RUN_ATTEMPT"):
                    upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
                token.assert_not_called()
                provider.assert_not_called()
                self.assertEqual(self.calls, [])
                self.assertEqual(receipt_file.read_bytes(), before)

    def test_fresh_review_allows_one_verified_upload_without_persisting_acknowledgement(self):
        work, receipt_file = self.prepare_receipt()
        google = upload.upload_google
        with patch("upload.google_token", return_value="synthetic") as token, \
                patch("upload.upload_google", side_effect=lambda record, artifact, access:
                      google(record, artifact, access, call=self.call)) as provider:
            upload.upload({}, self.record, "android", work, source_digest="a" * 64)
        token.assert_called_once()
        provider.assert_called_once()
        receipt = json.loads(receipt_file.read_text())
        self.assertEqual(receipt["distribution"], "internal-track-committed")
        self.assertEqual(receipt["artifactSha256"], release.sha256(self.artifact))
        self.assertNotIn("PLAY_CONSOLE_REVIEWED", receipt)
        self.assertNotIn("play_console_reviewed", receipt)
        self.assertEqual(sum(":commit?" in url for _, url, _ in self.calls), 1)

    def test_missing_federated_token_stops_before_edit_or_receipt_change(self):
        work, receipt_file = self.prepare_receipt()
        before = receipt_file.read_bytes()
        env = {"GOOGLE_PLAY_AUTH_MODE": "workload_identity_federation",
               "GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER": release.GOOGLE_PLAY_PROVIDER,
               "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL": release.GOOGLE_PLAY_PUBLISHER,
               "GOOGLE_PLAY_ACCESS_TOKEN": "", "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": "stale-json"}
        with patch.dict(os.environ, env), patch("upload.jwt") as jwt, patch("upload.request") as oauth, \
                patch("upload.upload_google") as provider:
            with self.assertRaisesRegex(ValueError, "GOOGLE_PLAY_ACCESS_TOKEN"):
                upload.upload({}, self.record, "android", work, source_digest="a" * 64)
            jwt.assert_not_called()
            oauth.assert_not_called()
            provider.assert_not_called()
        self.assertEqual(receipt_file.read_bytes(), before)
        self.assertEqual(list(work.glob("provider-credential-*")), [])

    def test_federated_token_keeps_verified_internal_transaction_without_persisting_credentials(self):
        work, receipt_file = self.prepare_receipt()
        google = upload.upload_google
        env = {"GOOGLE_PLAY_AUTH_MODE": "workload_identity_federation",
               "GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER": release.GOOGLE_PLAY_PROVIDER,
               "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL": release.GOOGLE_PLAY_PUBLISHER,
               "GOOGLE_PLAY_ACCESS_TOKEN": "synthetic.short-lived-token", "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": "stale-json"}
        with patch.dict(os.environ, env), patch("upload.jwt") as jwt, patch("upload.request") as oauth, \
                patch("upload.upload_google", side_effect=lambda record, artifact, access:
                      google(record, artifact, access, call=self.call)) as provider:
            upload.upload({}, self.record, "android", work, source_digest="a" * 64)
        jwt.assert_not_called()
        oauth.assert_not_called()
        provider.assert_called_once_with(self.record, self.artifact, env["GOOGLE_PLAY_ACCESS_TOKEN"])
        receipt = json.loads(receipt_file.read_text())
        self.assertEqual(receipt["distribution"], "internal-track-committed")
        self.assertEqual(receipt["artifactSha256"], release.sha256(self.artifact))
        self.assertEqual(sum(":commit?" in url for _, url, _ in self.calls), 1)
        self.assertNotIn(env["GOOGLE_PLAY_ACCESS_TOKEN"], receipt_file.read_text())
        self.assertNotIn("GOOGLE_PLAY", receipt_file.read_text())
        self.assertEqual(list(work.glob("provider-credential-*")), [])

    def test_duplicate_downgrade_and_unreadable_track_counter_refused_before_upload(self):
        for existing in ("17", "101", "unknown"):
            with self.subTest(existing=existing):
                self.calls.clear()
                self.existing = existing
                with self.assertRaises(ValueError):
                    upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
                self.assertFalse(any("/bundles?" in url for _, url, _ in self.calls))
                self.assertEqual(self.calls[-1][0], "DELETE")

    def test_larger_production_counter_also_blocks_internal_downgrade(self):
        self.record["buildNumber"] = "14"
        self.existing = "13"
        with self.assertRaisesRegex(ValueError, "greater than"):
            upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
        self.assertFalse(any("/bundles?" in url for _, url, _ in self.calls))

    def test_wrong_uploaded_hash_never_updates_track(self):
        self.wrong_hash = True
        with self.assertRaises(ValueError):
            upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
        self.assertFalse(any(method == "PUT" for method, _, _ in self.calls))
        self.assertEqual(self.calls[-1][0], "DELETE")

    def test_validation_failure_never_commits(self):
        self.fail = ":validate"
        with self.assertRaises(ValueError):
            upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
        self.assertFalse(any(":commit" in url for _, url, _ in self.calls))
        self.assertEqual(self.calls[-1][0], "DELETE")

    def test_unknown_commit_is_not_retried_or_deleted(self):
        self.fail = ":commit"
        with self.assertRaises(ValueError):
            upload.upload_google(self.record, self.artifact, "synthetic", call=self.call)
        self.assertEqual(sum(":commit" in url for _, url, _ in self.calls), 1)
        self.assertFalse(any(method == "DELETE" for method, _, _ in self.calls))


if __name__ == "__main__":
    unittest.main()


class BuildScriptTests(unittest.TestCase):
    script = (Path(__file__).resolve().parent / "build.sh").read_text()

    def init_script(self):
        start = self.script.index("<<'GRADLE'\n") + len("<<'GRADLE'\n")
        return self.script[start:self.script.index("\nGRADLE\n", start)]

    def test_release_init_script_checks_the_app_only_in_the_root_build(self):
        # Gradle applies init scripts to the included React Native and Expo
        # plugin builds as well; run 49186662605 failed their evaluation with
        # "Expected one Android app project" before the root build was reached.
        script = self.init_script()
        guard = script.index("if (gradle.parent == null) {")
        lookup = script.index("rootProject.findProject(':app')")
        self.assertLess(guard, lookup)
        self.assertIn("hasPlugin('com.android.application')", script)
        self.assertIn("throw new GradleException('Expected one Android app project')", script)
        self.assertIn("dsl.buildTypes.getByName('release').signingConfig = null", script)
        self.assertLess(guard, script.index("gradle.beforeProject"))
        self.assertTrue(script.rstrip().endswith("}\n}"))
        self.assertEqual(script.count("gradle.projectsEvaluated {"), 1)
        self.assertNotIn("signingConfigs", script)

    def test_release_build_uses_the_tracked_native_projects_without_prebuild(self):
        # Native sync is reviewed source: only Capacitor, or a product that
        # declares generatedNative, regenerates during the release preparation.
        prepare = self.script[self.script.index("  prepare)"):self.script.index("  android)")]
        self.assertIn('elif [[ "$(cd "$root" && field generatedNative)" == True ]]; then', prepare)
        self.assertIn("npx --no-install expo prebuild", prepare)
        self.assertLess(prepare.index("release.py stamp"), prepare.index("pod install --project-directory=ios"))
        self.assertLess(prepare.index("pod install --project-directory=ios"), prepare.index("checkpoint pods"))
