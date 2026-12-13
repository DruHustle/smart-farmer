"""Regression guard for the large-font iPad project entry.

Static source checks do not replace installed iPad acceptance.
"""
from pathlib import Path
import unittest

BASE = Path(__file__).resolve().parent


class TabletProjectVisibility(unittest.TestCase):
    def test_project_scroll_and_wait_use_the_same_enabled_target_as_tap(self):
        flow = (BASE / "tablet.yaml").read_text()
        start = flow.index("- scrollUntilVisible:\n    element:\n      id: workspace-language")
        end = flow.index("# The large-font iPad driver", start)
        entry = flow[start:end]
        selector = "id: project-open-${PROJECT_ID}"
        self.assertIn("- scrollUntilVisible:\n    element:\n      " + selector + "\n      enabled: true", entry)
        self.assertIn("visibilityPercentage: 80", entry)
        self.assertIn("centerElement: false", entry)
        self.assertIn("timeout: 30000", entry)
        self.assertIn("- extendedWaitUntil:\n    visible:\n      " + selector + "\n      enabled: true\n    timeout: 15000", entry)
        self.assertIn("- tapOn:\n    " + selector + "\n    enabled: true", entry)
        self.assertNotIn("notVisible:", entry)
        self.assertNotIn("optional:", entry)
        self.assertIn("id: project-workspace-option-performance", flow[end:])
        self.assertIn("id: project-panel-performance", flow[end:])


if __name__ == "__main__":
    unittest.main()
