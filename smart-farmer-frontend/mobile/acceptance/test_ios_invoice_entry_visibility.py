"""Regression for a real native iPhone supplier invoice sheet scroll failure.

The failed 2026-11-21 Maestro receipt reported 'invoice-open' missing even
though the exact accessible control was inside the active invoice sheet
viewport. Remove forced centering; never skip a signed invoice workflow.
"""
from pathlib import Path
import unittest


HERE = Path(__file__).resolve().parent


class NativeInvoiceEntryVisibility(unittest.TestCase):
    def test_intake_finance_control_requires_full_visibility_without_centering(self):
        flow = (HERE / "accounting-intake-open.yaml").read_text(encoding="utf8")
        key = "id: finance-tabs\n"
        self.assertEqual(flow.count(key), 2, "Find and tap the actual finance selector")
        before, after = flow.split(key, 1)
        scroll = before.rsplit("- scrollUntilVisible:", 1)[1]
        self.assertIn("centerElement: false", scroll)
        self.assertIn("visibilityPercentage: 100", scroll)
        self.assertIn("direction: UP", after.split("- tapOn:", 1)[0])
        self.assertIn("timeout: 30000", after.split("- tapOn:", 1)[0])
        self.assertNotIn("optional:", scroll)
        self.assertIn("- tapOn:\n    id: finance-tabs\n", flow)
        self.assertIn("- tapOn:\n    id: finance-tabs-option-accounting", flow)
        self.assertIn("- runFlow: accounting-tab-control.yaml", flow)
        self.assertIn("- tapOn:\n    id: accounting-tabs-option-scanInvoice", flow)

    def test_retained_finance_control_is_fully_visible_in_top_scroll_band(self):
        # Sanitized hierarchy from run 46166133787/artifact 15273141582, not a
        # screenshot assertion or a replacement for running the actual journey.
        viewport = (12, 178, 390, 805)
        control = (28, 221, 374, 269)
        visible_width = min(control[2], viewport[2]) - max(control[0], viewport[0])
        visible_height = min(control[3], viewport[3]) - max(control[1], viewport[1])
        area = (control[2] - control[0]) * (control[3] - control[1])
        self.assertEqual(visible_width * visible_height, area, "The saved control is 100% visible")
        # Maestro's documented centering condition adds distance from the
        # viewport edge. This entire visible control lies in the top30% band;
        # it need not satisfy that separate position condition to be tapped.
        upper_band = viewport[1] + 0.30 * (viewport[3] - viewport[1])
        self.assertLess(control[3], upper_band)

    def test_supplier_invoice_scroll_preserves_an_actual_visible_control(self):
        flow = (HERE / "product-accounting.yaml").read_text(encoding="utf8")
        key = 'id: "invoice-open-${PURCHASE_INVOICE_ID}"'
        self.assertEqual(flow.count(key), 2, "The exact invoice ID must be located and tapped")
        scroll = flow.split(key, 1)[0].rsplit("- scrollUntilVisible:", 1)[1]
        self.assertIn("centerElement: false", scroll)
        self.assertIn("visibilityPercentage: 50", scroll)
        self.assertIn("direction: DOWN", flow.split(key, 1)[1])
        self.assertNotIn("visibilityPercentage: 0", scroll)

    def test_payment_and_posting_acceptance_still_require_real_results(self):
        flow = (HERE / "product-accounting.yaml").read_text(encoding="utf8")
        self.assertIn("file: accounting-finalize.yaml", flow)
        self.assertIn("file: accounting-payment.yaml", flow)
        self.assertIn('PAYMENT_AMOUNT: "7.50"', flow)
        self.assertIn('PAYMENT_AMOUNT: "10.00"', flow)
        self.assertIn("accounting-posted-bill-partial-payment", flow)
        self.assertIn("accounting-issued-invoice-partial-receipt", flow)
        payment = (HERE / "accounting-payment.yaml").read_text(encoding="utf8")
        self.assertIn('id: "invoice-payment-status"', payment)
        self.assertIn('id: "invoice-balance"', payment)
        self.assertIn('text: "${PAYMENT_AMOUNT_REGEX}"', payment)
        self.assertIn('text: "${OUTSTANDING_AMOUNT}"', payment)
        self.assertIn('id: "product-confirm"', payment)


if __name__ == "__main__":
    unittest.main()
