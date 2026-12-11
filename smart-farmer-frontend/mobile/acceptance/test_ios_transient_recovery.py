"""Static contracts for bounded recovery from transient iOS automation faults.

These guards keep the native journeys reliable on freshly booted hosted
simulators without weakening what they prove: only read-only observations,
Apple's own consent prompt, local UI sheets and unsent local drafts may be
retried, and every assertion, credential entry and server write runs once.
"""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent
SOURCE = (ROOT / "onesa" / "ios-xctest" / "PortalColdTests.swift").read_text()


def body(start, end):
    return SOURCE.split(start, 1)[1].split(end, 1)[0]


class TransientAutomationGuard(unittest.TestCase):
    def test_only_the_guarded_body_is_absorbed_and_every_other_issue_is_recorded(self):
        record = body("override func record(_ issue: XCTIssue)", "@MainActor private func transient")
        self.assertIn("if absorbingTransientIssue {", record)
        self.assertIn("super.record(issue)", record)
        guard = body("@MainActor private func transient<T>", "@MainActor private var browserOwners")
        self.assertLess(guard.index("absorbingTransientIssue = true"), guard.index("let result = body()"))
        self.assertLess(guard.index("let result = body()"), guard.index("absorbingTransientIssue = false"))
        self.assertIn("continueAfterFailure = stopOnFailure", guard)
        self.assertIn("renderObserved(failure)", guard)
        # XCTExpectFailure would change the xcresult status the harness requires.
        self.assertNotIn("XCTExpectFailure", SOURCE)

    def test_guard_wraps_only_frames_snapshots_consent_and_the_issuer_reload(self):
        calls = re.findall(r"transient\(\.(\w+)", SOURCE)
        self.assertCountEqual(set(calls), {"consentLookupFailed", "frameCaptureFailed", "consentTapFailed",
                                           "ownerSnapshotFailed", "issuerReloadFailed"})
        for unsafe in ("typeText(", "submit(", "invitation.tap()", "join", "sync.tap()"):
            for call in re.findall(r"transient\(\.\w+, \{([^}]*)\}\)", SOURCE):
                self.assertNotIn(unsafe, call)

    def test_consent_is_acknowledged_at_most_twice_and_failed_taps_are_bounded(self):
        browser = body("@MainActor private func awaitBrowser(", "private var issuerReloads")
        self.assertIn("guard deliveredConsentTaps < 2, failedConsentTaps < 3 else { return }", browser)
        self.assertIn("Date().timeIntervalSince(previous) < 5", browser)
        self.assertEqual(browser.count("consent.tap()"), 1)
        self.assertNotIn("accept.tap()", browser)

    def test_issuer_reload_needs_the_exact_unavailable_page_and_is_bounded(self):
        reload = body("@MainActor private func reloadUnavailableIssuer()", "@MainActor private func field(")
        for required in ("currentCheckpoint == .consent", "issuerReloads < 2", "< 10",
                         'screen.unique("Onesa Account is")', 'screen.unique("temporarily unavailable")',
                         'screen.unique("Try again")', 'screen.unique("Email address") == nil',
                         'screen.unique("Password") == nil', "heading.maxY < titleBottom",
                         "reason.maxY < heading.minY", "retry.maxY < reason.minY"):
            self.assertIn(required, reload)
        self.assertEqual(reload.count(".tap()"), 1)
        lookup = body("return observe(.issuerLookup) {", "private var issuerReloads")
        self.assertIn("seconds: 120", lookup)
        self.assertIn("if ready() { return true }", lookup)

    def test_second_cancel_reveal_requires_an_unmoved_preinput_form(self):
        rendered = body("private func renderedCancel()", "func testCancelPortal()")
        retry = rendered.split("if cancelRevealAttempted, !cancelRevealRetried", 1)[1].split("guard currentCheckpoint", 1)[0]
        for required in ("let origin = cancelRevealTitle", 'FARMER_ROLE"] == "cancel"', "screen.coldFormReady",
                         '!screen.words.contains("Cancel sign-in")', "abs(title.minY - origin.minY) < 0.004",
                         "abs(title.minX - origin.minX) < 0.004", "cancelRevealRetried = true", "return nil"):
            self.assertIn(required, retry)
        self.assertIn("cancelRevealTitle = title", rendered)
        self.assertNotIn(".tap()", retry)

    def test_invitation_keyboard_dismissal_retries_only_the_done_control(self):
        cold = body("@MainActor func testColdPortal()", "@MainActor func testActivePortal()")
        keyboard = cold.split("let keyboardAbsent = {", 1)[1].split("boundary(.invitationReadback, .begin", 1)[0]
        self.assertEqual(keyboard.count("dismiss.tap()"), 1)
        self.assertIn("renderObserved(.keyboardDismissRetried)", keyboard)
        self.assertIn('"Native invitation keyboard dismissed before joining"', keyboard)
        self.assertEqual(cold.count("invitation.typeText(expectedInvitation)"), 1)


class LocalFlowRecovery(unittest.TestCase):
    def read(self, name):
        return (ROOT / name).read_text()

    def test_choice_sheets_reopen_once_only_when_the_option_never_appeared(self):
        flow = self.read("open-choice.yaml")
        self.assertEqual(flow.count("\n- tapOn:\n    id: ${CHOICE_ID}\n"), 1)
        self.assertEqual(flow.count("- tapOn:\n          id: ${CHOICE_ID}\n          enabled: true"), 1)
        self.assertIn("notVisible:\n        id: ${CHOICE_ID}-option-${CHOICE_OPTION}", flow)
        for name, choice, option in (("forum-restore-verify.yaml", "forum-mode", "all"),
                                     ("forum-hide-prepare.yaml", "forum-mode", "reports"),
                                     ("forum-hide-verify-restore-prepare.yaml", "forum-mode", "hidden"),
                                     ("forum-report.yaml", "forum-report-reason", "privacy"),
                                     ("forum-read.yaml", "forum-filter-topic", "crops")):
            text = self.read(name)
            self.assertIn(f"file: open-choice.yaml\n    env:\n      CHOICE_ID: {choice}\n      CHOICE_OPTION: {option}", text)
            self.assertNotIn(f"id: {choice}-option-", text)

    def test_search_draft_is_retyped_once_and_still_asserted_exactly(self):
        flow = self.read("forum-read.yaml")
        retry = flow.split("- inputText: Native community discussion\n", 1)[1]
        self.assertIn("true: ${maestro.copiedText !== 'Native community discussion'}", retry)
        self.assertEqual(flow.count("\n- inputText: Native community discussion\n"), 1)
        self.assertEqual(flow.count("      - inputText: Native community discussion"), 1)
        self.assertLess(retry.index("forum-search-clear.yaml"), retry.index("text: '(?-i)^Native community discussion$'"))
        self.assertLess(retry.index("text: '(?-i)^Native community discussion$'"), retry.index("forum-search-submit"))


if __name__ == "__main__":
    unittest.main()
