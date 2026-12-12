"""Receipt-based guard: only reveal an actual obstructed iOS issuer cancel.

This static contract complements, but cannot replace, the native iOS XCTest
cancel/denial flow. It must never turn a missing issuer callback into PASS.
"""
from pathlib import Path
import unittest

SOURCE = (Path(__file__).resolve().parent / "onesa" / "ios-xctest" / "PortalColdTests.swift").read_text()


class NativeIssuerCancelToolbar(unittest.TestCase):
    def test_single_observed_preinput_swipe_does_not_bypass_auth(self):
        body = SOURCE.split("private func revealObscuredCancel(", 1)[1].split(
            "private func portalCancel()", 1
        )[0]
        for required in (
            "currentCheckpoint == .consent",
            'ProcessInfo.processInfo.environment["FARMER_ROLE"] == "cancel"',
            "!cancelRevealAttempted",
            "element.exists",
            "element.isEnabled",
            "!element.isHittable",
            "bounds.contains(frame)",
            "frame.minY > bounds.minY + bounds.height * 0.75",
            '["Sign in to Onesa"]',
            '["Remember this browser"]',
            "cancelRevealAttempted = true",
            "press(forDuration: 0.15, thenDragTo: finish)",
            # Run 48962011995: the fixed start point lay on the Password field
            # and the drag never moved the page. Start on the static heading,
            # record the drag, and repeat it once only for an unmoved control.
            "let firstReveal = !cancelRevealAttempted",
            "Date().timeIntervalSince($0) >= 5",
            "guard firstReveal || (!cancelRevealRetried && settled && cancelRevealFrame == frame)",
            "cancelRevealAt = Date()",
            "let heading = title.frame, web = page.frame",
            "heading.midY - web.minY >= bounds.height * 0.08",
            "cancelRevealFrame = frame",
            "renderObserved(.cancelRevealed)",
            "cancelRevealRetried = true",
            "renderObserved(.cancelRevealRetried)",
            "dy: heading.midY - bounds.minY",
            "dy: web.minY + 24 - bounds.minY",
        ):
            self.assertIn(required, body)
        self.assertEqual(body.count("press(forDuration:"), 1)
        for unsafe in ("typeText(", "auth-submit", "redeemOnesa(", "smartfarmer://",
                       "withNormalizedOffset: CGVector(dx: 0.52", "dy: 0.73", "dy: 0.39"):
            self.assertNotIn(unsafe, body)

    def test_failed_hittability_only_scrolls_once_then_rechecks_real_control(self):
        body = SOURCE.split("private func portalCancel()", 1)[1].split(
            "func testCancelPortal()", 1
        )[0]
        self.assertIn("let hittable = controlReady(", body)
        self.assertIn("if !hittable {", body)
        self.assertIn("revealObscuredCancel(element, owner: owner)", body)
        self.assertIn("if !hittable {\n                    revealObscuredCancel(element, owner: owner)\n                    continue", body)
        self.assertIn("query.count == 1", body)
        self.assertIn("renderObserved(.actionReady)", body)

    def test_cancel_journey_still_requires_real_denial_and_no_session(self):
        body = SOURCE.split("func testCancelPortal()", 1)[1].split(
            "func testColdPortal()", 1
        )[0]
        for required in (
            "self.portalCancel()",
            "Actual issuer offers cancel sign-in",
            "try returnToFarmer(afterCancellation: true)",
            "Denied issuer callback restores signed-out Farmer",
            '["tab-forum"]',
            "XCTAssertFalse",
        ):
            self.assertIn(required, body)

    def test_only_initial_cancel_reveal_uses_cold_form_then_fresh_controls(self):
        rendered = SOURCE.split("private func renderedCancel()", 1)[1].split("func testCancelPortal()", 1)[0]
        self.assertIn("cancelRevealAttempted ? .controls : .coldForm", rendered)
        self.assertIn("renderedScreen(purpose: purpose)", rendered)
        self.assertIn('labels: ["Cancel sign-in"]', rendered)
        for required in ("currentCheckpoint == .consent", 'FARMER_ROLE"] == "cancel"',
                         "!cancelRevealAttempted", "screen.hasLoopbackChrome", "screen.coldFormReady",
                         "cancelRevealAttempted = true", "return nil"):
            self.assertIn(required, rendered)
        request = SOURCE.split("private func renderedScreen(purpose:", 1)[1].split("guard let session", 1)[0]
        self.assertIn("if purpose == .coldForm", request)
        self.assertIn("currentCheckpoint == .consent", request)
        self.assertIn('["cancel", "member", "admin"]', request)
        cancel = SOURCE.split("func testCancelPortal()", 1)[1].split("func testColdPortal()", 1)[0]
        self.assertIn("awaitBrowser(purpose: .coldForm)", cancel)
        callback = SOURCE.split("private func returnToFarmer(", 1)[1].split("private func rememberedSessionActions", 1)[0]
        self.assertNotIn(".coldForm", callback)
        active = SOURCE.split("func testActivePortal()", 1)[1].split("func testDismissSystemPasswordSheet()", 1)[0]
        self.assertNotIn(".coldForm", active)


if __name__ == "__main__":
    unittest.main()
