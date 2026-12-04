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
            "bounds.intersects(frame)",
            "frame.minY > bounds.minY + bounds.height * 0.75",
            '["Sign in to Onesa"]',
            '["Remember this browser"]',
            "owner.webViews.firstMatch.exists",
            "cancelRevealAttempted = true",
            "press(forDuration: 0.15, thenDragTo: finish)",
        ):
            self.assertIn(required, body)
        for unsafe in ("typeText(", "auth-submit", "redeemOnesa(", "smartfarmer://"):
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
        rendered = SOURCE.split("private func renderedCancel(", 1)[1].split("func testCancelPortal()", 1)[0]
        self.assertIn("cancelRevealAttempted ? .controls : .coldForm", rendered)
        self.assertIn("observedScreen ?? renderedScreen(purpose: purpose)", rendered)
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
        self.assertIn("alreadyRevealed == self.cancelRevealAttempted", cancel)
        callback = SOURCE.split("private func returnToFarmer(", 1)[1].split("private func rememberedSessionActions", 1)[0]
        self.assertNotIn(".coldForm", callback)
        active = SOURCE.split("func testActivePortal()", 1)[1].split("func testDismissSystemPasswordSheet()", 1)[0]
        self.assertNotIn(".coldForm", active)

    def test_cold_return_searches_the_observed_web_view_before_cross_app_snapshots(self):
        return_link = SOURCE.split("private func returnLink(", 1)[1].split("private func callbackAction(", 1)[0]
        candidate, fallback = return_link.split("for owner in browserOwners + [springboard]", 1)
        for required in (
            "issuerSurface: XCUIElement?",
            "issuerSurface.links.matching(names)",
            "link.exists && link.isHittable && links.count == 1",
            "tapVisiblePasswordDecline(in: $0)",
        ):
            self.assertIn(required, candidate)
        self.assertIn("owner.links.matching(names)", fallback)
        callback = SOURCE.split("private func callbackAction(", 1)[1].split("private func rememberedSessionActions(", 1)[0]
        self.assertLess(
            callback.index("returnLink(issuerSurface: issuerSurface"), callback.index("return renderedAction(")
        )
        cold = SOURCE.split("func testColdPortal()", 1)[1].split("func testActivePortal()", 1)[0]
        self.assertIn("try returnToFarmer(issuerSurface: surface)", cold)

    def test_exact_system_consent_prefers_the_prompt_owners_live_button_bounds(self):
        lookup = SOURCE.split("private func browserConsent()", 1)[1].split("private func captureConsentFailure()", 1)[0]
        for required in (
            "-> XCUICoordinate?", "label MATCHES[c] %@", "for owner in [springboard, app]",
            "title.exists", "cancel.exists", "accept.isEnabled", "accept.isHittable",
            "bounds.contains(frame)", "frame.midX - bounds.minX",
            "owner.coordinate(withNormalizedOffset: .zero).withOffset(offset)",
        ):
            self.assertIn(required, lookup)
        await_browser = SOURCE.split("private func awaitBrowser(", 1)[1].split("private func field(", 1)[0]
        self.assertIn("screen?.systemConsentPoint()", await_browser)
        self.assertIn("consent = .point(self.browserConsent() ?? point)", await_browser)
        self.assertNotIn("consent = .element", await_browser)

    def test_browser_readiness_uses_the_embedded_service_without_accepting_it_as_sign_in(self):
        owners = SOURCE.split("private var browserOwners:", 1)[1].split("private func startOnesaSignIn(", 1)[0]
        self.assertIn("[.runningForeground, .runningBackground].contains(authSheet.state)", owners)
        await_browser = SOURCE.split("private func awaitBrowser(", 1)[1].split("private func field(", 1)[0]
        self.assertIn("self.browserOwners.contains { $0.webViews.firstMatch.exists }", await_browser)
        self.assertIn("if let frame = issuerFrame, ready(frame) { return true }", await_browser)
        self.assertIn("return waitFor({ ready(nil) }) || ready(nil)", await_browser)
        consent_touch = await_browser.index("self.boundary(.consentTap, .returned)")
        verified_web_view = await_browser.index("if purpose == .controls, lastConsentTap != nil,")
        first_frame = await_browser.index("let screen = self.renderedScreen(purpose: purpose)")
        self.assertLess(consent_touch, verified_web_view)
        self.assertLess(verified_web_view, first_frame)
        cold = SOURCE.split("func testColdPortal()", 1)[1].split("func testActivePortal()", 1)[0]
        self.assertLess(cold.index("self.renderedColdFormReady(in: screen)"), cold.index("self.portalWeb()"))
        active = SOURCE.split("func testActivePortal()", 1)[1].split("private func submitPreparedForumModeration", 1)[0]
        self.assertIn("self.rememberedSessionActions(email)", active)
        self.assertIn("return callback != nil || account != nil", active)
        self.assertIn("Same farm and previously selected Forum restored after reauthentication", active)


if __name__ == "__main__":
    unittest.main()
