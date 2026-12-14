"""Regressions for the observed XCTest disconnect after credential submission."""
import importlib.util
import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

spec = importlib.util.spec_from_file_location("password_sheet", Path(__file__).with_name("ios-password-sheet.py"))
sheet = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sheet)


def trace():
    submit = {"idRegex": "auth-submit", "optional": False}
    decline = dict(sheet.DECLINE)
    events = [
        ("tapOnElement", "COMPLETED", {"selector": submit, "optional": False}),
        ("runFlowCommand", "RUNNING", {"condition": {"platform": "IOS"}}),
        ("assertConditionCommand", "COMPLETED", {"condition": {"notVisible": submit}, "optional": False}),
        ("runFlowCommand", "RUNNING", {"sourceDescription": "dismiss-password-save.yaml"}),
        ("applyConfigurationCommand", "COMPLETED", {"config": {"appId": "onesa.smartfarmer"}}),
        ("tapOnElement", "RUNNING", {"selector": decline, "optional": True}),
    ]
    return [{"command": {kind: data}, "metadata": {"status": status}} for kind, status, data in events]


class SubmittedLogin(unittest.TestCase):
    def checkpoint(self, failure, commands, flow="login"):
        with tempfile.TemporaryDirectory() as directory:
            root = ET.Element("testsuite")
            case = ET.SubElement(root, "testcase", file=f"smart-farmer-frontend/mobile/acceptance/{flow}.yaml")
            ET.SubElement(case, "failure").text = failure
            report = Path(directory, "result.xml")
            ET.ElementTree(root).write(report)
            evidence = Path(directory, "commands.json")
            evidence.write_text(json.dumps(commands))
            return sheet.checkpoint(report, evidence)

    def test_login_mode_sheet_close_requires_the_modal_control(self):
        # The localized selection label remains visible without a modal.
        # A close action is valid only if the real modal button is visible.
        contents = Path(__file__).with_name("credentials.yaml").read_text()
        self.assertIn("label: Dismiss an observed iOS sign-in mode selector", contents)
        section = contents.split("label: Dismiss an observed iOS sign-in mode selector", 1)[1]
        section = section.split("- scrollUntilVisible:", 1)[0]
        self.assertIn("when:\\n            visible:\\n              id: sheet-close".replace("\\n", "\n"), section)
        self.assertIn("tapOn:\\n                id: sheet-close".replace("\\n", "\n"), section)
        self.assertNotIn("text: '^Sarudza", section)

    def test_decline_selector_is_the_one_the_dismiss_flow_records(self):
        # 26868a3 removed `below:` from the flow but not from this recognizer, so
        # run 48796433651's reconcile-signin driver loss was not recognized.
        flow = Path(__file__).with_name("dismiss-password-save.yaml").read_text()
        tap = flow.split("- tapOn:\n", 1)[1].split("\n- ", 1)[0]
        fields = dict(line.strip().split(": ", 1) for line in tap.splitlines() if line.strip())
        self.assertEqual(fields, {"text": "'^Not Now$'", "optional": "true"})
        self.assertEqual(sheet.DECLINE, {"textRegex": "^Not Now$", "optional": True})

    def test_observed_reconcile_driver_loss_after_submit(self):
        # The exact tail retained by run 48796433651 after the session POST returned 200.
        observed = [
            ("tapOnElement", "COMPLETED", {"selector": {"idRegex": "auth-submit", "optional": False}, "optional": False}),
            ("runFlowCommand", "RUNNING", {"condition": {"platform": "IOS"}, "optional": False}),
            ("assertConditionCommand", "COMPLETED", {"condition": {"notVisible": {"idRegex": "auth-submit", "optional": False}}, "timeout": "120000", "optional": False}),
            ("runFlowCommand", "RUNNING", {"sourceDescription": "dismiss-password-save.yaml", "config": {"appId": "onesa.smartfarmer"}, "optional": False}),
            ("applyConfigurationCommand", "COMPLETED", {"config": {"appId": "onesa.smartfarmer"}, "optional": False}),
            ("tapOnElement", "RUNNING", {"selector": {"textRegex": "^Not Now$", "optional": True}, "retryIfNoChange": False, "optional": True}),
        ]
        commands = [{"command": {kind: data}, "metadata": {"status": status}} for kind, status, data in observed]
        self.assertEqual(self.checkpoint(sheet.DEVICE_LOSS + "\n  at driver", commands, "reconcile-signin"),
                         "submitted-driver-lost")
        # Only the decline the flow actually records is accepted.
        commands[-1]["command"]["tapOnElement"]["selector"]["below"] = {"textRegex": "^Other$", "optional": False}
        self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, commands, "reconcile-signin"))

    def test_reconcile_static_disconnect_requires_post_submit_decline(self):
        failure = sheet.STATIC_LOSS + "\n  at driver"
        self.assertEqual(self.checkpoint(failure, trace(), "reconcile-signin"), "submitted-driver-lost")
        self.assertIsNone(self.checkpoint(failure, trace(), "login"))
        self.assertIsNone(self.checkpoint(failure, trace()[:-1], "reconcile-signin"))
        incomplete = trace()
        incomplete[0]["metadata"]["status"] = "RUNNING"
        self.assertIsNone(self.checkpoint(failure, incomplete, "reconcile-signin"))

    def test_observed_login_and_reauthentication(self):
        for flow in ("login", "reconcile-signin"):
            self.assertEqual(self.checkpoint(sheet.DEVICE_LOSS + "\n  at driver", trace(), flow),
                             "submitted-driver-lost")

    def test_first_visibility_wait_requires_exactly_one_confirmed_session_from_that_tap(self):
        entries = trace()[:3]
        entries[-1]["metadata"]["status"] = "RUNNING"
        entries[0]["metadata"]["timestamp"] = 1700000000000
        with tempfile.TemporaryDirectory() as directory:
            proxy = Path(directory, "proxy.log")
            rows = [{"method": "POST", "route": "/v1/sessions", "status": status, "timestamp": stamp}
                    for status, stamp in [("pending", "2023-11-14T22:13:21Z"), (200, "2023-11-14T22:13:22Z")]]
            def accepts(events):
                proxy.write_text("".join("[native-proxy] " + json.dumps(row) + "\n" for row in events))
                return sheet.submitted_session_response(entries, proxy)
            self.assertTrue(accepts(rows))
            self.assertFalse(accepts(rows[:1]))
            self.assertFalse(accepts(rows + rows))
            self.assertFalse(accepts([rows[0], {**rows[1], "status": 403}]))
            self.assertFalse(accepts([rows[0], {**rows[1], "timestamp": "2023-11-14T22:17:22Z"}]))
            entries[0]["metadata"]["status"] = "RUNNING"
            self.assertFalse(accepts(rows))

    def test_unrecognized_loss_cannot_resume(self):
        self.assertIsNone(self.checkpoint("Device unreachable", trace()))
        self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, trace(), "accounting-intake-post"))
        self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, trace()[:-3]))
        self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, trace() + trace()[:1]))
        for index in range(6):
            incomplete = trace()
            incomplete[index]["metadata"]["status"] = "PENDING"
            self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, incomplete))
        for index, kind, field, value in [
            (0, "tapOnElement", "selector", {"idRegex": "auth-username", "optional": False}),
            (1, "runFlowCommand", "condition", {"platform": "ANDROID"}),
            (2, "assertConditionCommand", "condition", {"visible": {"idRegex": "auth-submit"}}),
            (3, "runFlowCommand", "sourceDescription", "other.yaml"),
            (4, "applyConfigurationCommand", "config", {"appId": "other"}),
            (5, "tapOnElement", "selector", {"textRegex": "^Continue$"}),
        ]:
            alternate = trace()
            alternate[index]["command"][kind][field] = value
            self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, alternate))

    def test_late_visible_password_sheet_after_decline_lookup(self):
        failure = r'Assertion is false: "^Save Password\?$" is not visible'
        events = trace()[-3:]
        events[0]["metadata"]["status"] = "FAILED"
        events[-1]["metadata"]["status"] = "WARNED"
        events.append({"command": {"assertConditionCommand": {"condition": {
            "notVisible": {"textRegex": r"^Save Password\?$", "optional": False}}}},
                       "metadata": {"status": "FAILED"}})
        self.assertEqual(self.checkpoint(failure, events), "password-sheet-visible")
        self.assertIsNone(self.checkpoint(failure, events[:-1]))
        events[-2]["command"]["tapOnElement"]["selector"]["textRegex"] = "^Save$"
        self.assertIsNone(self.checkpoint(failure, events))

    def test_record_tap_requires_prior_visibility_and_the_exact_failed_control(self):
        failure = "Element not found: Id matching regex: tab-record, Enabled"
        visible = {"metadata": {"status": "COMPLETED"}, "command": {
            "assertConditionCommand": {"condition": {"visible": {"idRegex": "tab-record", "optional": False}}}}}
        tap = {"metadata": {"status": "FAILED"}, "command": {
            "tapOnElement": {"selector": {"idRegex": "tab-record", "enabled": True, "optional": False}}}}
        self.assertEqual(self.checkpoint(failure, [visible, tap]), "record-tap")
        self.assertIsNone(self.checkpoint(failure, [tap]))
        self.assertIsNone(self.checkpoint(failure, [visible, tap, visible]))
        tap["command"]["tapOnElement"]["selector"]["idRegex"] = "other-tab"
        self.assertIsNone(self.checkpoint(failure, [visible, tap]))

    def test_navigation_scroll_covered_by_a_late_sheet_after_the_record_taps(self):
        # Run 49106641811: the sheet arrived after the two read-only Record taps.
        record = {"idRegex": "tab-record", "optional": False}
        tap = {"idRegex": "tab-record", "enabled": True, "optional": False}
        def step(status, kind, data):
            return {"metadata": {"status": status}, "command": {kind: data}}
        visible = step("COMPLETED", "assertConditionCommand", {"condition": {"visible": record}, "timeout": "45000"})
        loop = step("COMPLETED", "repeatCommand", {"times": "2", "condition": {"notVisible": {"idRegex": "record-project", "optional": False}}})
        taps = [step("COMPLETED", "tapOnElement", {"selector": tap, "optional": False})] * 2
        tail = [step("COMPLETED", "runFlowCommand", {"sourceDescription": "dismiss-password-save.yaml"}),
                step("COMPLETED", "applyConfigurationCommand", {"config": {"appId": "onesa.smartfarmer"}}),
                step("WARNED", "tapOnElement", {"selector": dict(sheet.DECLINE), "optional": True}),
                step("COMPLETED", "assertConditionCommand", {"condition": {"notVisible": {"textRegex": r"^Save Password\?$", "optional": False}}}),
                step("FAILED", "scrollUntilVisible", {"selector": {"idRegex": "workspace-language", "optional": False}, "direction": "UP", "optional": False})]
        events = [visible, loop, *taps, *tail]
        self.assertEqual(self.checkpoint(sheet.NAVIGATION_FAILURE, events), "record-navigation-covered")
        self.assertEqual(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, taps[0], *tail]), "record-navigation-covered")
        # Sign-in must have shown the tab, the taps must be the loop's only
        # commands and complete, the decline lookup must have missed, and the
        # header scroll must be the last command. Any other shape is unrecognized.
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [loop, *taps, *tail]))
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, *tail]))
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, *taps, taps[0], *tail]))
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, *taps, *tail, visible]))
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, *taps, *tail[:-1]]))
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, events, "reconcile-signin"))
        self.assertIsNone(self.checkpoint("No visible element found: id: record-project", events))
        failed_tap = dict(taps[0], metadata={"status": "FAILED"})
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, failed_tap, *tail]))
        completed_decline = dict(tail[2], metadata={"status": "COMPLETED"})
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, *taps, tail[0], tail[1], completed_decline, *tail[3:]]))
        down = dict(tail[4], command={"scrollUntilVisible": dict(tail[4]["command"]["scrollUntilVisible"], direction="DOWN")})
        self.assertIsNone(self.checkpoint(sheet.NAVIGATION_FAILURE, [visible, loop, *taps, *tail[:4], down]))
        flow = (Path(__file__).parent / "select-record-tab.yaml").read_text()
        self.assertIn("- scrollUntilVisible:\n    element:\n      id: workspace-language\n    direction: UP\n", flow)
        script = (Path(__file__).parent / "ios.sh").read_text()
        self.assertIn('if [[ "$checkpoint" == record-navigation-covered ]]; then', script)
        self.assertIn('step-*-scrollUntilVisible-workspace-language.png', script)
        self.assertIn('"$checkpoint" == password-sheet-visible || "$checkpoint" == record-navigation-covered ||', script)

    def test_previous_record_failures_still_require_frame_check(self):
        for failure in sheet.RECORD_CHECKPOINTS:
            self.assertEqual(self.checkpoint(failure, []), "record-assertion")

    def test_tablet_sheet_recovery_requires_the_first_failed_farm_tap(self):
        events = [{"command": {cmd: {}}, "metadata": {"status": status}} for cmd, status in (
            ("defineVariablesCommand", "COMPLETED"), ("applyConfigurationCommand", "COMPLETED"),
            ("repeatCommand", "FAILED"), ("tapOnElement", "FAILED"))]
        events[-1]["command"]["tapOnElement"]["selector"] = {"idRegex": "tab-farm", "enabled": True, "optional": False}
        failure = "Element not found: Id matching regex: tab-farm, Enabled"
        self.assertEqual(self.checkpoint(failure, events, "tablet"), "tablet-first-farm-tap")
        self.assertIsNone(self.checkpoint(failure, events + events[-1:], "tablet"))
        self.assertIsNone(self.checkpoint("Device became unreachable", events, "tablet"))
        events[-1]["command"]["tapOnElement"]["selector"]["idRegex"] = "tab-more"
        self.assertIsNone(self.checkpoint(failure, events, "tablet"))


    def test_invoice_requires_draft_restart_and_exact_driver_disconnect(self):
        def visible(key):
            return {"command": {"assertConditionCommand": {"condition": {"visible": {"idRegex": key, "optional": False}}}},
                    "metadata": {"status": "COMPLETED"}}

        def completed(name, value):
            return {"command": {name: value}, "metadata": {"status": "COMPLETED"}}

        prefix = [visible("invoice-local-source-image"), visible("^invoice-upload-[0-9a-f-]+$"),
                  completed("stopAppCommand", {}), completed("launchAppCommand", {}),
                  visible("device-reauthenticate"), completed("tapOnElement", {"selector": {"idRegex": "device-reauthenticate", "optional": False}}),
                  visible("auth-username")]
        flow = "accounting-intake-check-local"
        self.assertEqual(self.checkpoint(sheet.STATIC_LOSS, prefix + trace(), flow), "invoice-restored-postlogin")
        self.assertIsNone(self.checkpoint(sheet.STATIC_LOSS, prefix[1:] + trace(), flow))
        self.assertIsNone(self.checkpoint(sheet.STATIC_LOSS, prefix[:2] + prefix[3:] + trace(), flow))
        self.assertIsNone(self.checkpoint(sheet.STATIC_LOSS, prefix + trace()[:-1], flow))
        self.assertIsNone(self.checkpoint("Missing element: invoice-local-source-image", prefix + trace(), flow))
        self.assertIsNone(self.checkpoint(sheet.STATIC_LOSS, prefix + trace(), "accounting-intake-post"))
        shown = prefix[4]["command"]["assertConditionCommand"]["condition"]["visible"]
        tapped = prefix[5]["command"]["tapOnElement"]["selector"]
        for selector in (shown, tapped):
            selector["enabled"] = True
        self.assertEqual(self.checkpoint(sheet.DEVICE_LOSS, prefix + trace(), flow), "invoice-restored-postlogin")
        for selector in (shown, tapped):
            selector["enabled"] = False
            self.assertIsNone(self.checkpoint(sheet.DEVICE_LOSS, prefix + trace(), flow))
            selector["enabled"] = True

if __name__ == "__main__":
    unittest.main()
