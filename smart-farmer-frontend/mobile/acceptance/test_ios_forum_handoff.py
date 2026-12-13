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

    def test_native_submit_is_app_scoped_and_single_tap(self):
        source = self.read("onesa/ios-xctest/PortalColdTests.swift")
        method = source.split("private func submitPreparedForumModeration(", 1)[1].split("@MainActor func testSubmitForumHide", 1)[0]
        self.assertEqual(method.count("submit.tap()"), 1)
        self.assertIn("reason.value as? String", method)
        self.assertIn("consent.value as? String", method)
        self.assertIn("submit.isHittable", method)
        self.assertIn("submit.waitForNonExistence", method)
        self.assertNotIn("springboard", method)
        helper = self.read("submit-ios-forum-moderation.sh")
        self.assertEqual(helper.count("xcodebuild test-without-building"), 1)
        self.assertIn("do not replay", helper)
        self.assertIn("s.passedTests !== 1", helper)

    def test_android_offline_draft_keeps_exact_validation_and_single_input(self):
        flow = self.read("forum-offline.yaml")
        start = flow.index("# Android can report a partially visible")
        end = flow.index("    when:\n      platform: iOS", start)
        draft = flow[start:end]
        for required in ("platform: Android", "visibilityPercentage: 80",
                         "centerElement: true", "timeout: 20000",
                         "android-offline-forum-draft-before-assert",
                         "extendedWaitUntil:", "timeout: 15000"):
            self.assertIn(required, draft)
        exact = "text: '^Synthetic unshared offline forum text[.]$'"
        self.assertEqual(draft.count(exact), 2)
        self.assertEqual(draft.count("- inputText:"), 1)
        self.assertLess(draft.index("centerElement: true"), draft.index("- inputText:"))
        self.assertLess(draft.index("- inputText:"), draft.index("dismiss-keyboard.yaml"))
        self.assertLess(draft.index("takeScreenshot:"), draft.index("extendedWaitUntil:"))
        self.assertLess(draft.index("extendedWaitUntil:"), draft.index("- assertVisible:"))
        self.assertNotIn("optional:", draft)
        self.assertIn("id: forum-compose-error", flow[end:])
        self.assertIn("native-forum-offline-not-queued", flow[end:])

if __name__ == "__main__":
    unittest.main()
