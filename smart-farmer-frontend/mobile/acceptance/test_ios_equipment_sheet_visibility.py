"""Ensure iOS equipment panel scrolls to the real resource before actuation.

Window visibility alone does not establish that a row is inside its sheet.
The bounded pre-scroll does not waive the tap, authorization or confirmation.
This static guard cannot substitute for real native hardware acceptance.
"""
import unittest
from pathlib import Path

BASE = Path(__file__).resolve().parent

class EquipmentSheetVisibility(unittest.TestCase):
    def test_nested_scroll_preserves_actual_open_and_safe_simulated_command(self):
        src = (BASE / "product-equipment.yaml").read_text()
        marker = 'id: "asset-open-${ASSET_ID}"'
        self.assertEqual(src.count(marker), 2)
        first = src.index(marker)
        navigation = src[src.index('- runFlow:\n    file: open-more-panel.yaml\n    env:\n      PANEL_ID: more-equipment'):first]
        self.assertIn("platform: iOS", navigation)
        self.assertIn('- assertVisible:\n          id: "sheet-close"', navigation)
        self.assertEqual(navigation.count("- swipe:"), 1)
        self.assertIn('start: "50%,75%"', navigation)
        self.assertIn('end: "50%,35%"', navigation)
        self.assertIn("duration: 600", navigation)
        self.assertNotIn("repeat:", navigation)
        self.assertNotIn("optional:", navigation)
        before = src[max(0, first-150):first]
        self.assertIn("centerElement: false", before)
        self.assertIn("visibilityPercentage: 50", before)
        later = src[first:]
        for exact in (
            '- tapOn:\n    id: "asset-open-${ASSET_ID}"',
            'id: "equipment-tabs-option-commands"',
            'id: "command-start"',
            'id: "command-confirm"',
            'notVisible:\n      id: "command-confirm"',
        ):
            self.assertIn(exact, later)

if __name__=="__main__":
    unittest.main()
