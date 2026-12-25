import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("failure_evidence", Path(__file__).parent / "onesa/ios-xctest/failure-evidence.py")
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


class FailureEvidence(unittest.TestCase):
    def test_device_network_receipts_reject_private_payloads_and_limit_output(self):
        script = (Path(__file__).parent / "onesa/device.sh").read_text()
        line = next(line for line in script.splitlines() if "awk -v from=" in line and "ONESA_DEVICE_NETWORK" in line)
        program = line.split("'", 2)[1]
        secret = "private-farm-record-or-credential"
        valid = ["ONESA_DEVICE_NETWORK config start 0 0",
                 "ONESA_DEVICE_NETWORK forum-feed finish 200 20000",
                 "ONESA_DEVICE_NETWORK config close 0 3600000",
                 "ONESA_DEVICE_NETWORK session finish 503 48210",
                 "ONESA_DEVICE_NETWORK token close 0 5000",
                 "ONESA_DEVICE_NETWORK identity-session finish 200 312",
                 "ONESA_DEVICE_TLS farmer certificate 4 1797047704523",
                 "ONESA_DEVICE_TLS portal reset 60012 1797047765000"]
        invalid = [valid[0] + " " + secret, "prefix " + valid[1],
                   "ONESA_DEVICE_NETWORK " + secret + " finish 200 1",
                   "ONESA_DEVICE_NETWORK sessions finish 200 1",
                   "ONESA_DEVICE_NETWORK token-" + secret + " finish 200 1",
                   "ONESA_DEVICE_NETWORK config finish 200 3600001",
                   "ONESA_DEVICE_NETWORK config finish 200 -1",
                   "ONESA_DEVICE_NETWORK config finish 200 01",
                   "ONESA_DEVICE_TLS farmer " + secret,
                   "ONESA_DEVICE_TLS " + secret + " reset",
                   "ONESA_DEVICE_TLS portal reset",
                   "ONESA_DEVICE_TLS portal reset 3600001 1797047765000",
                   "ONESA_DEVICE_TLS portal reset 012 1797047765000",
                   "ONESA_DEVICE_TLS portal reset 12 179704776500",
                   "ONESA_DEVICE_TLS portal reset 12 " + secret]
        result = subprocess.run(["awk", "-v", "from=1", program],
            input="\n".join([valid[0]] + invalid + valid + [valid[0]] * 200) + "\n",
            text=True, capture_output=True, check=True)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[:len(valid)], valid)
        self.assertEqual(len(lines), 128)
        self.assertNotIn(secret, result.stdout)

    def test_retry_and_forum_diagnostics_keep_only_fixed_control_facts(self):
        lines = ["FARMER_XCUI_CONTROL retry farmer signIn absent",
                 "FARMER_XCUI_CONTROL retry farmer configRetry present",
                 "FARMER_XCUI_CONTROL forum farmer discussion not-hittable",
                 "FARMER_XCUI_CONTROL forum farmer forumComposer disabled",
                 "FARMER_XCUI_CONTROL forum farmer forumScroll present",
                 "FARMER_XCUI_CONTROL issuer authSheet browserReload present",
                 "FARMER_XCUI_CONTROL issuer authSheet browserReload hittable"]
        secret = "private-farm-title-or-token"
        log = "\n".join(lines + [lines[0] + " " + secret,
            "FARMER_XCUI_CONTROL forum farmer " + secret + " present",
            "FARMER_XCUI_CONTROL forum farmer discussion " + secret,
            "FARMER_XCUI_BOUNDARY configRetry configRetryTap farmer begin",
            "FARMER_XCUI_BOUNDARY configRetry configRetryTap farmer returned"])
        result = evidence.classify(log, "member", "forumFeed")
        self.assertEqual(len(result["controls"]), len(lines))
        self.assertEqual(result["boundaries"], [
            dict(checkpoint="configRetry", operation="configRetryTap", owner="farmer", event="begin"),
            dict(checkpoint="configRetry", operation="configRetryTap", owner="farmer", event="returned")])
        self.assertNotIn(secret, json.dumps(result))

    @staticmethod
    def timing_marker(checkpoint, milliseconds):
        return (f"FARMER_XCUI_CHECKPOINT {checkpoint}\n"
                f"FARMER_XCUI_TIMING {checkpoint} {milliseconds}\n")

    def test_invitation_readback_keeps_exact_and_masked_length_evidence_distinct(self):
        for category in ["exact", "masked-length", "mismatch", "unavailable"]:
            log = f"FARMER_XCUI_INPUT invitation {category}\n"
            for role in ["member", "admin"]:
                self.assertEqual(evidence.classify(log, role, "joinFarm")["invitationReadback"], category)
                self.assertEqual(evidence.classify(log, role, "farmWorkspace")["invitationReadback"], category)
            self.assertNotIn("invitationReadback", evidence.classify(log, "cancel", "joinFarm"))
            self.assertNotIn("invitationReadback", evidence.classify(log, "admin", "mfa"))

    def test_invitation_readback_rejects_private_decorated_and_ambiguous_values(self):
        secret = "private-invitation-token"
        for log in [f"FARMER_XCUI_INPUT invitation {secret}\n",
                    f"FARMER_XCUI_INPUT invitation exact {secret}\n",
                    "prefix FARMER_XCUI_INPUT invitation exact\n",
                    "FARMER_XCUI_INPUT invitation masked-length length=43\n",
                    "FARMER_XCUI_INPUT invitation exact\nFARMER_XCUI_INPUT invitation mismatch\n"]:
            receipt = evidence.classify(log, "admin", "farmWorkspace")
            self.assertNotIn("invitationReadback", receipt)
            self.assertNotIn(secret, json.dumps(receipt))

    def test_boundary_facts_preserve_phase_owner_order_and_unreturned_operations(self):
        first = "FARMER_XCUI_BOUNDARY email keyboardAbsent authSheet false\n"
        log = (first * 1000
               + "FARMER_XCUI_BOUNDARY password keyboardAbsentOwners none begin\n"
               + "FARMER_XCUI_BOUNDARY password keyboardAbsentOwners none returned\n"
               + "FARMER_XCUI_BOUNDARY password keyboardAbsent authSheet begin\n"
               + "FARMER_XCUI_BOUNDARY password keyboardAbsent authSheet true\n"
               + "FARMER_XCUI_BOUNDARY password keyboardAbsent springboard begin\n")
        receipt = evidence.classify(log, "admin", "password")
        self.assertEqual(receipt["boundaries"], [
            dict(checkpoint="email", operation="keyboardAbsent", owner="authSheet", event="false"),
            dict(checkpoint="password", operation="keyboardAbsentOwners", owner="none", event="begin"),
            dict(checkpoint="password", operation="keyboardAbsentOwners", owner="none", event="returned"),
            dict(checkpoint="password", operation="keyboardAbsent", owner="authSheet", event="begin"),
            dict(checkpoint="password", operation="keyboardAbsent", owner="authSheet", event="true"),
            dict(checkpoint="password", operation="keyboardAbsent", owner="springboard", event="begin"),
        ])
        markers = [f"FARMER_XCUI_BOUNDARY {phase} {operation} {owner} {event}\n"
                   for phase in ["consent", "password", "farmWorkspace"]
                   for operation in ["browserReadiness", "keyboardAbsent", "namedFarm"]
                   for owner in ["none", "farmer", "safari", "authSheet", "springboard"]
                   for event in ["begin", "returned", "true", "false"]]
        facts = evidence.classify("".join(markers), "member", "farmWorkspace")["boundaries"]
        self.assertEqual(len(facts), 128)
        self.assertEqual(facts, [dict(zip(("checkpoint", "operation", "owner", "event"),
                                         marker.split()[1:])) for marker in markers[:128]])

    def test_boundary_facts_reject_private_unknown_and_decorated_payloads(self):
        secret = "synthetic-private-field"
        valid = "FARMER_XCUI_BOUNDARY password keyboardAbsent authSheet begin"
        markers = [
            valid + " " + secret, "prefix " + valid, valid + "\t",
            valid + " count=12", valid + " length=24", valid + " sha256=" + "a" * 64,
            valid.replace("password", secret), valid.replace("keyboardAbsent", secret),
            valid.replace("authSheet", secret), valid.replace("begin", secret),
            valid.replace("password", "test-launch"), valid.replace("begin", "1"),
        ]
        receipt = evidence.classify("\n".join(markers), "admin", "password")
        self.assertEqual(receipt["boundaries"], [])
        self.assertNotIn(secret, json.dumps(receipt))

    def test_checkpoint_timeline_retains_only_fixed_phase_names_and_elapsed_time(self):
        secret = "synthetic-private-field-value"
        log = (self.timing_marker("fixture", 0) + self.timing_marker("signedOut", 0)
               + self.timing_marker("email", 120_050) + self.timing_marker("password", 250_000)
               + f"Private XCTest input: {secret}\nTest exceeded its execution time allowance of 330 seconds\n")
        receipt = evidence.classify(log, "member", "password")
        self.assertEqual(receipt["checkpointTimings"], [
            {"checkpoint": "fixture", "elapsedMs": 0},
            {"checkpoint": "signedOut", "elapsedMs": 0},
            {"checkpoint": "email", "elapsedMs": 120_050},
            {"checkpoint": "password", "elapsedMs": 250_000},
        ])
        self.assertEqual(receipt["signals"], ["execution-timeout"])
        self.assertNotIn(secret, json.dumps(receipt))

    def test_checkpoint_timeline_rejects_malformed_or_private_payloads(self):
        secret = "synthetic-private-factor"
        prefix = self.timing_marker("fixture", 0)
        for marker in [
            f"FARMER_XCUI_TIMING {secret} 1", f"FARMER_XCUI_TIMING password {secret}",
            f"FARMER_XCUI_TIMING password 1 {secret}", "FARMER_XCUI_TIMING password -1",
            "FARMER_XCUI_TIMING password 1.0", "FARMER_XCUI_TIMING password 1e3",
            "FARMER_XCUI_TIMING password +1", "FARMER_XCUI_TIMING password 01",
            "FARMER_XCUI_TIMING password 1\t", "prefix FARMER_XCUI_TIMING password 1",
            "FARMER_XCUI_TIMING password 3600001", "FARMER_XCUI_TIMING password 99999999",
            "FARMER_XCUI_TIMING password 1 length=12", "FARMER_XCUI_TIMING password 1 count=4",
            "FARMER_XCUI_TIMING password 1 sha256=" + "a" * 64,
            "FARMER_XCUI_TIMING character 1", "FARMER_XCUI_TIMING test-launch 1",
        ]:
            with self.subTest(marker=marker):
                receipt = evidence.classify(prefix + "FARMER_XCUI_CHECKPOINT password\n" + marker + "\n", "member", "password")
                self.assertNotIn("checkpointTimings", receipt)
                self.assertNotIn(secret, json.dumps(receipt))

    def test_checkpoint_timeline_rejects_duplicates_reordering_and_incomplete_context(self):
        begin = self.timing_marker("fixture", 0)
        email = self.timing_marker("email", 20)
        password = self.timing_marker("password", 30)
        for log in [
            email + password,
            self.timing_marker("fixture", 1) + password,
            begin + password + email,
            begin + email + email + password,
            begin + email + self.timing_marker("fixture", 25) + password,
            begin + "FARMER_XCUI_CHECKPOINT email\n" + password,
            begin + "FARMER_XCUI_TIMING email 20\n" + password,
            begin + "FARMER_XCUI_CHECKPOINT password\nFARMER_XCUI_TIMING email 20\n",
            begin + self.timing_marker("completed", 25) + password,
            begin + password + "FARMER_XCUI_TIMING password 30\n" * 1000,
        ]:
            with self.subTest(log=log):
                self.assertNotIn("checkpointTimings", evidence.classify(log, "member", "password"))
        self.assertNotIn("checkpointTimings", evidence.classify(begin + email, "member", "password"))

    def test_absent_timing_markers_do_not_invent_elapsed_time(self):
        log = "FARMER_XCUI_CHECKPOINT fixture\nFARMER_XCUI_CHECKPOINT password\nTest execution time allowance exceeded\n"
        self.assertNotIn("checkpointTimings", evidence.classify(log, "member", "password"))

    def test_checkpoint_timing_artifact_keeps_post_input_screenshots_forbidden(self):
        secret = "synthetic-private-password"
        with tempfile.TemporaryDirectory() as directory, patch.object(evidence.subprocess, "run") as run:
            root = Path(directory)
            private_log = root / "private.log"
            private_log.write_text(self.timing_marker("fixture", 0)
                                   + self.timing_marker("password", 250_000)
                                   + "FARMER_XCUI_BOUNDARY password keyboardAbsent authSheet begin\n"
                                   + f"Private input: {secret}\nTest execution time allowance exceeded\n")
            output = root / "evidence"
            evidence.main([str(private_log), "member", "password", "not-a-device", str(output)])
            self.assertEqual([path.name for path in output.iterdir()], ["ios-member-failure.json"])
            receipt = json.loads((output / "ios-member-failure.json").read_text())
            self.assertEqual(receipt["checkpointTimings"][-1], {"checkpoint": "password", "elapsedMs": 250_000})
            self.assertEqual(receipt["boundaries"], [
                dict(checkpoint="password", operation="keyboardAbsent", owner="authSheet", event="begin"),
            ])
            self.assertEqual(receipt["screenshot"], "not-requested")
            self.assertNotIn(secret, json.dumps(receipt))
            run.assert_not_called()

    def test_cancel_launch_retry_requires_positive_evidence_and_no_interaction(self):
        counts = dict(totalTestCount=0, passedTests=0, failedTests=0, skippedTests=0)
        reason = evidence.launch_retry_reason
        receipts = ["ONESA_DEVICE_HTTP authorize 303 123"]
        self.assertEqual(reason("", counts, receipts, 1), "zero-tests")
        self.assertEqual(reason("Failed to install or launch the test runner", {}, [], 0), "runner-launch")
        self.assertIsNone(reason("unclassified failure", {}, [], 0))
        self.assertIsNone(reason("", counts, [], 1))
        self.assertIsNone(reason("", counts, receipts, 0))
        self.assertIsNone(reason("", counts, ["ONESA_DEVICE_PORTAL cancel 200"], 0))
        self.assertIsNone(reason("Failed to launch the test runner", dict(counts, failedTests=1), [], 0))
        for started in ("FARMER_XCUI_CHECKPOINT fixture", "FARMER_RENDER actionReady",
                        "Test Case '-[PortalColdTests testCancelPortal]' started."):
            self.assertIsNone(reason(started, counts, [], 0))

    def test_only_fixed_categories_and_source_lines_leave_private_log(self):
        secret = "synthetic-secret-must-not-leave-the-runner"
        log = f"/private/{secret}/PortalColdTests.swift:143: error: XCTUnwrap failed: {secret}\nApplication {secret} is not running\nTest exceeded its execution time allowance of 330 seconds\n"
        log += f"FARMER_RENDER frameRequested\nFARMER_RENDER frameWritten\nFARMER_RENDER frameWritten {secret}\n"
        receipt = evidence.classify(log, "cancel", "consent")
        self.assertEqual(receipt["renderObservations"], ["frameRequested", "frameWritten"])
        self.assertEqual(receipt["sourceLines"], [143])
        self.assertEqual(receipt["signals"], ["execution-timeout", "application-not-running", "assertion-failure"])
        self.assertNotIn(secret, json.dumps(receipt))
        self.assertNotIn("/private/", json.dumps(receipt))

    def test_invalid_checkpoint_cannot_export_arbitrary_input(self):
        with self.assertRaises(ValueError):
            evidence.classify("", "cancel", "synthetic-secret")

    def test_remembered_session_page_facts_never_export_account_or_callback_values(self):
        private_account = "synthetic-private-account@example.invalid"
        private_callback = "smartfarmer://onesa/callback?code=synthetic-private-code"
        log = "\n".join([
            "FARMER_RENDER callbackPage",
            "FARMER_RENDER rememberedAccountPage",
            "FARMER_RENDER callbackPage",
            f"FARMER_RENDER callbackPage {private_callback}",
            f"FARMER_RENDER rememberedAccountPage {private_account}",
            f"FARMER_RENDER {private_account}",
        ])
        receipt = evidence.classify(log, "member", "rememberedSession")
        self.assertEqual(receipt["renderObservations"], ["callbackPage", "rememberedAccountPage"])
        self.assertNotIn(private_account, json.dumps(receipt))
        self.assertNotIn(private_callback, json.dumps(receipt))
        with patch.object(evidence.subprocess, "run") as run:
            self.assertEqual(evidence.capture("ignored", Path("/tmp"), "member", "rememberedSession"), "not-requested")
            run.assert_not_called()

    def test_recovered_transient_automation_names_are_retained_without_messages(self):
        secret = "synthetic-private-element-description"
        names = ["frameCaptureFailed", "consentLookupFailed", "consentTapFailed", "ownerSnapshotFailed",
                 "issuerUnavailable", "issuerReloaded", "issuerReloadFailed", "browserLoadFailed", "cancelRevealed", "cancelRevealRetried",
                 "keyboardDismissRetried", "joinTapRetried", "forumTapRetried", "issuerSubmitRetried", "configRetried", "keyTypingFailed", "fieldReadbackFailed"]
        log = "\n".join([f"FARMER_RENDER {name}" for name in names] +
                        [f"FARMER_RENDER consentTapFailed {secret}", f"FARMER_RENDER {secret}",
                         f"Failed to take screenshot of {secret}"])
        receipt = evidence.classify(log, "member", "consent")
        self.assertEqual(receipt["renderObservations"], sorted(names))
        self.assertEqual(receipt["signals"], ["snapshot-failure"])
        self.assertNotIn(secret, json.dumps(receipt))

    def test_callback_outcome_keeps_only_fixed_screen_facts_in_order(self):
        secret = "synthetic-private-callback-code-and-label"
        facts = ["farmer-foreground", "browser-background", "return-link-absent", "sign-in-enabled",
                 "workspace-absent", "auth-error-unauthorized"]
        log = "\n".join([f"FARMER_XCUI_CALLBACK {fact}" for fact in facts] + [
            f"FARMER_XCUI_CALLBACK {secret}", f"FARMER_XCUI_CALLBACK auth-error-{secret}",
            f"FARMER_XCUI_CALLBACK farmer-foreground {secret}", f"prefix FARMER_XCUI_CALLBACK sign-in-absent",
            "FARMER_XCUI_CALLBACK farmer-foreground", "FARMER_XCUI_CALLBACK auth-error-network"])
        receipt = evidence.classify(log, "admin", "nativeInvitation")
        self.assertEqual(receipt["callbackOutcome"], facts)
        self.assertNotIn(secret, json.dumps(receipt))
        self.assertNotIn("callbackOutcome", evidence.classify("FARMER_XCUI_CALLBACK " + secret, "admin", "nativeInvitation"))
        browser = (Path(__file__).parent / "onesa/ios-xctest/browser.sh").read_text()
        self.assertIn("awk '/^FARMER_XCUI_CALLBACK (farmer-(foreground|background)|", browser)
        self.assertIn("&& !seen[$2]++ {print}' \\\n        \"$run/xcode-$1.log\"", browser)

    def test_a_pending_join_after_the_farm_wait_is_a_fixed_boundary_fact(self):
        secret = "synthetic-private-farm-name"
        receipt = evidence.classify("\n".join([
            "FARMER_XCUI_BOUNDARY farmWorkspace namedFarm farmer false",
            "FARMER_XCUI_BOUNDARY farmWorkspace joinPending farmer begin",
            "FARMER_XCUI_BOUNDARY farmWorkspace joinPending farmer true",
            f"FARMER_XCUI_BOUNDARY farmWorkspace joinPending {secret} true",
        ]), "admin", "farmWorkspace")
        self.assertEqual(receipt["boundaries"][-2:], [
            dict(checkpoint="farmWorkspace", operation="joinPending", owner="farmer", event="begin"),
            dict(checkpoint="farmWorkspace", operation="joinPending", owner="farmer", event="true")])
        self.assertNotIn(secret, json.dumps(receipt))

    def test_pre_input_hit_query_facts_identify_the_exact_control_without_private_text(self):
        secret = "synthetic-private-element-value"
        log = "\n".join([
            "FARMER_XCUI_CONTROL startup farmer signIn present",
            "FARMER_XCUI_CONTROL startup farmer signIn visible-frame",
            "FARMER_XCUI_CONTROL startup farmer signIn hittable-query",
            f"Failed to compute hit point for {secret}: Activation point invalid",
            f"FARMER_XCUI_CONTROL startup farmer {secret} present",
            f"FARMER_XCUI_CONTROL cancel farmer cancelButton {secret}",
            f"FARMER_XCUI_CONTROL cancel {secret} cancelButton present",
            f"FARMER_XCUI_CONTROL {secret} farmer cancelButton present",
            f"FARMER_XCUI_CONTROL cancel farmer cancelButton present {secret}",
        ])
        receipt = evidence.classify(log, "admin", "signedOut")
        self.assertEqual(receipt["signals"], ["hit-point-failure"])
        self.assertEqual([fact["fact"] for fact in receipt["controls"]],
                         ["present", "visible-frame", "hittable-query"])
        self.assertTrue(all(fact["control"] == "signIn" for fact in receipt["controls"]))
        self.assertNotIn(secret, json.dumps(receipt))

    def test_control_facts_are_deduplicated_and_bounded(self):
        log = "FARMER_XCUI_CONTROL cancel farmer cancelButton absent\n" * 1000
        log += "FARMER_XCUI_CONTROL cancel farmer cancelButton present\n"
        receipt = evidence.classify(log, "cancel", "consent")
        self.assertEqual([fact["fact"] for fact in receipt["controls"]], ["absent", "present"])
        combinations = (f"FARMER_XCUI_CONTROL {phase} {owner} {control} {fact}\n"
                        for phase in ["startup", "cancel"]
                        for owner in ["farmer", "safari", "authSheet"]
                        for control in ["signIn", "introduction", "developerMenu", "localChooser", "savedBundle", "cancelButton", "cancelLink"]
                        for fact in ["absent", "present", "enabled", "disabled", "visible-frame", "hittable-query"])
        self.assertEqual(len(evidence.classify("".join(combinations), "cancel", "consent")["controls"]), 64)

    def test_remote_alert_hit_point_failure_does_not_export_the_element_payload(self):
        secret = "synthetic-private-element"
        log = f"Failed to compute hit point for {secret}: Activation point invalid\nFailed to no matches found for {secret}\n"
        receipt = evidence.classify(log, "member", "returnLink")
        self.assertEqual(receipt["signals"], ["hit-point-failure", "element-query-failure"])
        self.assertNotIn(secret, json.dumps(receipt))

    def test_screenshots_are_forbidden_after_any_credential_checkpoint(self):
        with patch.object(evidence.subprocess, "run") as run:
            for checkpoint in ["email", "password", "mfa", "firstSubmit", "farmWorkspace"]:
                self.assertEqual(evidence.capture("ignored", Path("/tmp"), "admin", checkpoint), "not-requested")
            run.assert_not_called()

    def test_mfa_receipt_exports_only_one_fixed_mismatch_category(self):
        secret = "synthetic-private-recovery-value"
        for category in ["missing-or-empty", "masked", "length-mismatch", "case-only", "other"]:
            with self.subTest(category=category):
                log = (f"Private input value: {secret}\n"
                       f"FARMER_XCUI_INPUT mfa {category}\n"
                       f"FARMER_XCUI_INPUT mfa {category}\n"
                       f"PortalColdTests.swift:279: error: XCTUnwrap failed: {secret}\n")
                receipt = evidence.classify(log, "admin", "mfa")
                baseline = evidence.classify("PortalColdTests.swift:279: error: XCTUnwrap failed\n", "admin", "mfa")
                self.assertEqual(receipt, {**baseline, "inputMismatch": category})
                self.assertNotIn(secret, json.dumps(receipt))

    def test_mfa_receipt_rejects_payloads_unknown_categories_and_ambiguous_markers(self):
        secret = "synthetic-private-recovery-value"
        for marker in [
            f"FARMER_XCUI_INPUT mfa {secret}",
            f"FARMER_XCUI_INPUT mfa other {secret}",
            "FARMER_XCUI_INPUT mfa length-mismatch 36 35",
            "FARMER_XCUI_INPUT mfa case-only prefix=a",
            "FARMER_XCUI_INPUT mfa other sha256=" + "a" * 64,
            f"FARMER_XCUI_INPUT {secret} other",
            "FARMER_XCUI_INPUT mfa other\t",
            "prefix FARMER_XCUI_INPUT mfa other",
            "FARMER_XCUI_INPUT mfa other\nFARMER_XCUI_INPUT mfa case-only",
        ]:
            with self.subTest(marker=marker):
                receipt = evidence.classify(marker + "\n", "admin", "mfa")
                self.assertNotIn("inputMismatch", receipt)
                self.assertNotIn(secret, json.dumps(receipt))

    def test_mfa_marker_cannot_be_attributed_to_another_role_or_checkpoint(self):
        log = "FARMER_XCUI_INPUT mfa case-only\n"
        for role in ["cancel", "member", "admin"]:
            for checkpoint in ["consent", "email", "password", "mfa", "secondSubmit", "returnLink", "completed"]:
                receipt = evidence.classify(log, role, checkpoint)
                self.assertEqual("inputMismatch" in receipt, role == "admin" and checkpoint == "mfa")

    def test_mfa_failure_artifact_contains_no_input_or_screenshot(self):
        secret = "synthetic-private-factor-must-stay-local"
        with tempfile.TemporaryDirectory() as directory, patch.object(evidence.subprocess, "run") as run:
            root = Path(directory)
            private_log = root / "private.log"
            private_log.write_text(f"private input {secret}\nFARMER_XCUI_INPUT mfa case-only\n"
                                   f"PortalColdTests.swift:279: error: XCTUnwrap failed: {secret}\n")
            output = root / "evidence"
            evidence.main([str(private_log), "admin", "mfa", "not-a-device", str(output)])
            self.assertEqual([path.name for path in output.iterdir()], ["ios-admin-failure.json"])
            receipt = json.loads((output / "ios-admin-failure.json").read_text())
            self.assertEqual(receipt["inputMismatch"], "case-only")
            self.assertEqual(receipt["screenshot"], "not-requested")
            self.assertEqual(receipt["signals"], ["assertion-failure"])
            self.assertNotIn(secret, json.dumps(receipt))
            run.assert_not_called()

    def test_pre_input_capture_has_a_deadline_and_does_not_copy_command_output(self):
        device = "11111111-2222-3333-4444-555555555555"
        with tempfile.TemporaryDirectory() as directory, patch.object(evidence.subprocess, "run", side_effect=subprocess.TimeoutExpired("private-command", 20)) as run:
            self.assertEqual(evidence.capture(device, Path(directory), "cancel", "consent"), "timeout")
            self.assertEqual(run.call_args.kwargs["timeout"], 20)
            self.assertEqual(run.call_args.kwargs["stdout"], subprocess.DEVNULL)
            self.assertEqual(run.call_args.kwargs["stderr"], subprocess.DEVNULL)

if __name__ == "__main__":
    unittest.main()
