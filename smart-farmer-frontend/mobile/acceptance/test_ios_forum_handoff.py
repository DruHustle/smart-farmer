import pathlib
import unittest

ROOT = pathlib.Path(__file__).parent

class ForumHandoffTests(unittest.TestCase):
    def read(self, name):
        return (ROOT / name).read_text()

    def test_android_keeps_all_three_moderation_flow_actions(self):
        combined = self.read("forum-moderation.yaml")
        self.assertEqual(combined.count("id: forum-action-submit\n"), 2)
        self.assertEqual(self.read("forum-report.yaml").count("- tapOn:\n    id: forum-action-submit\n"), 1)
        self.assertIn("forum-hide-verify-restore-prepare.yaml", combined)
        self.assertIn("forum-restore-verify.yaml", combined)

    def test_ios_prepares_exactly_two_actions_without_submitting_in_maestro(self):
        for name in ("forum-hide-prepare.yaml", "forum-hide-verify-restore-prepare.yaml"):
            flow = self.read(name)
            self.assertNotIn("- tapOn:\n    id: forum-action-submit\n", flow)
            self.assertIn("id: forum-action-submit\n      enabled: true", flow)
            self.assertIn("forum-moderation-reason.yaml", flow)
        script = self.read("product-smoke.sh")
        checkpoints = [
            "run_product_flow products-workspace-basics",
            "run_product_flow products-workspace-forum-report",
            "run_product_flow products-workspace-forum-hide",
            'submit-ios-forum-moderation.sh" "$2" hide',
            "verify-forum-moderation hide",
            "run_product_flow products-workspace-forum-restore",
            'submit-ios-forum-moderation.sh" "$2" restore',
            "verify-forum-moderation restore",
            "run_product_flow products-workspace-forum-author",
            "verify-products",
        ]
        positions = [script.index(x) for x in checkpoints]
        self.assertEqual(positions, sorted(positions))
        for x in checkpoints[:-1]:
            self.assertEqual(script.count(x), 1)
        self.assertIn("forum-restore-verify.yaml", self.read("products-workspace-forum-author.yaml"))
        self.assertIn("forum-author.yaml", self.read("products-workspace-forum-author.yaml"))

    def test_native_submit_is_app_scoped_and_presses_once_more_only_with_an_idle_prepared_form(self):
        # Run 49268998909 (PR #144): the first XCTest touch after the Maestro
        # handoff never activated the submit; no request reached the proxy and
        # the prepared sheet stayed open. The control is pressed once more only
        # when, 25 s later, the same prepared form is still open with the button
        # enabled, idle and hittable and no forum-action-error shown.
        source = self.read("onesa/ios-xctest/PortalColdTests.swift")
        method = source.split("private func submitPreparedForumModeration(", 1)[1].split("@MainActor func testSubmitForumHide", 1)[0]
        self.assertEqual(method.count("submit.tap()"), 2)
        first, retry = method.split("submit.tap()", 2)[:2]
        self.assertIn('print("FARMER_FORUM_MODERATION prepared")', first)
        self.assertIn('print("FARMER_FORUM_MODERATION tapped")', retry)
        self.assertIn('["forum-action-error"]', retry)
        self.assertIn("submit.exists && submit.isEnabled && submit.isHittable && !error.exists", retry)
        self.assertIn("(reason.value as? String) == expectedReason", retry)
        self.assertIn('(consent.value as? String) == "1"', retry)
        self.assertIn("if !waitFor({ !prepared() }, seconds: 25), prepared() {", retry)
        self.assertIn('print("FARMER_FORUM_MODERATION retried")', retry)
        self.assertIn("reason.value as? String", method)
        self.assertIn("consent.value as? String", method)
        self.assertIn("submit.isHittable", method)
        self.assertEqual(method.count("submit.waitForNonExistence"), 1)
        self.assertNotIn("springboard", method)
        screen = (ROOT.parent / "src" / "screens" / "ForumScreen.tsx").read_text()
        decision = screen.split("function Decision(", 1)[1]
        self.assertIn('<Notice testID="forum-action-error" error', decision)
        helper = self.read("submit-ios-forum-moderation.sh")
        self.assertEqual(helper.count("xcodebuild test-without-building"), 1)
        self.assertIn("do not replay", helper)
        self.assertIn("(prepared|tapped|retried|closed)", helper)
        self.assertIn("s.passedTests !== 1", helper)

if __name__ == "__main__":
    unittest.main()
