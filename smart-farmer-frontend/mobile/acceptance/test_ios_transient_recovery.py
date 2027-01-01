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
    def test_cold_browser_wait_still_requires_consent_and_issuer(self):
        browser = body("@MainActor private func awaitBrowser(", "private var issuerReloads")
        self.assertIn("deliveredConsentTaps < 2, failedConsentTaps < 3", browser)
        self.assertIn("}, seconds: 180)", browser)
        self.assertIn("guard visible else", browser)
        self.assertIn("return observe(.issuerLookup)", browser)
        self.assertNotIn("typeText(", browser)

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

    def test_guard_wraps_only_frames_snapshots_consent_reads_reloads_and_single_keys(self):
        calls = re.findall(r"transient\(\.(\w+)", SOURCE)
        self.assertCountEqual(set(calls), {"consentLookupFailed", "frameCaptureFailed", "consentTapFailed",
                                           "ownerSnapshotFailed", "issuerReloadFailed", "keyTypingFailed",
                                           "fieldReadbackFailed"})
        guarded = re.findall(r"transient\(\.(\w+)(?:, \{|\) \{)([^}]*)\}", SOURCE)
        self.assertTrue(guarded)
        for name, call in guarded:
            for unsafe in ("submit(", "invitation.tap()", "join", "sync.tap()", "typeText(value", "typeText(invitation"):
                self.assertNotIn(unsafe, call)
            # Only one key event may be sent again, and only by the typing guard.
            if "typeText(" in call:
                self.assertEqual(name, "keyTypingFailed")
                self.assertEqual(call.strip(), "keyboardTarget.typeText(String(character))")

    def test_a_rejected_key_is_retyped_at_most_twice_and_the_exact_readback_still_decides(self):
        enter = body("@MainActor private func enter(", "@MainActor private func dismissNativeKeyboard")
        typing = enter.split("var keyRetries = 0", 1)[1].split("var lastFactorReadback", 1)[0]
        self.assertIn("while !typed && keyRetries < 2 {", typing)
        self.assertIn('_ = try XCTUnwrap(typed ? true : nil, "Browser key event was delivered")', typing)
        self.assertEqual(typing.count("typeText("), 2)
        readback = enter.split("var lastFactorReadback", 1)[1]
        self.assertIn("transient(.fieldReadbackFailed", readback)
        self.assertIn("}) else { return false }", readback)
        self.assertIn("return actual == value", readback)
        self.assertIn("return elementType == .secureTextField && actual.count == value.count", readback)
        self.assertIn('_ = try XCTUnwrap(received ? true : nil, "Named browser input received the fixture value")', readback)
        # No submit or other control is touched before the exact readback.
        self.assertNotIn(".tap()", typing)

    def test_configuration_retry_is_read_only_bounded_and_still_requires_sign_in(self):
        start = body("@MainActor private func startOnesaSignIn(", "@MainActor private func browserConsent")
        loop = start.split("var configRetries = 0", 1)[1].split("if !ready {", 1)[0]
        self.assertIn("while firstResult && !ready && configRetries < 3 && retryReady() {", loop)
        self.assertEqual(loop.count("retry.tap()"), 1)
        self.assertIn("renderObserved(.configRetried)", loop)
        self.assertIn("signInReady()", loop)
        self.assertIn('let button = try XCTUnwrap(ready ? start : nil, "Installed release Farmer offers Onesa sign-in")', start)
        self.assertIn('XCTAssertEqual(button.label, "Sign in"', start)
        app = (ROOT.parent / "src" / "screens" / "AuthScreen.tsx").read_text()
        # The Retry control only bumps the public discovery attempt.
        self.assertIn('testID="auth-onesa-retry" theme={openingTheme} onPress={() => setConfigAttempt(value => value + 1)}>{t.retry}<', app)

    def test_first_issuer_submit_is_pressed_again_only_on_an_unchanged_idle_form(self):
        # Run 49537695329 attempt 2: the first issuer submit reached no Portal
        # login response and the factor field never appeared. Portal disables
        # the form and relabels Continue "Please wait…" while a login runs, and
        # any answer shows the factor field, a notice or leaves the page.
        submit = body("@MainActor private func submit(_ web: XCUIElement", "private enum BrowserAction")
        self.assertEqual(submit.count("control.tap()"), 1)
        self.assertEqual(submit.count("button.tap()"), 1)
        self.assertIn("guard firstSubmit else { return }", submit)
        self.assertLess(submit.index("control.tap()"), submit.index("guard firstSubmit else { return }"))
        self.assertIn("let texts = web.staticTexts.allElementsBoundByIndex.map { $0.label }", submit)
        self.assertIn("button.exists && button.isEnabled && button.isHittable && !advanced() &&\n"
                      "                web.staticTexts.allElementsBoundByIndex.map { $0.label } == texts", submit)
        self.assertIn("if !waitFor({ !unstarted() }, seconds: 20), unstarted() {\n"
                      "            renderObserved(.issuerSubmitRetried)\n            button.tap()\n        }", submit)
        self.assertNotIn("print(", submit)
        self.assertEqual(SOURCE.count("renderObserved(.issuerSubmitRetried)"), 1)
        # Only the first submit of the cold form may be pressed again; the
        # factor submit, which follows a shown notice, never is.
        self.assertEqual(SOURCE.count("firstSubmit: true"), 1)
        self.assertIn('try submit(web, firstSubmit: true) { self.field("Authenticator or recovery code", in: web).exists }', SOURCE)
        self.assertIn("checkpoint(.secondSubmit)\n                try submit(web)\n", SOURCE)

    def test_callback_outcome_is_read_only_and_records_fixed_categories(self):
        outcome = body("@MainActor private func recordCallbackOutcome() {", "@MainActor private func returnToFarmer(")
        self.assertNotIn(".tap()", outcome)
        self.assertNotIn("typeText", outcome)
        self.assertEqual(outcome.count("print("), 1)
        self.assertIn('for fact in facts { print("FARMER_XCUI_CALLBACK " + fact) }', outcome)
        self.assertIn('error = "auth-error-" + (known[text] ?? "other")', outcome)
        self.assertIn("returnLink(checkPasswordSheet: false)", outcome)
        cold = body("checkpoint(.nativeInvitation)", "checkpoint(.joinFarm)")
        self.assertIn("if !waitFor(invitationVisible, seconds: 25) {\n            recordCallbackOutcome()", cold)
        active = body("@MainActor func testActivePortal()", "@MainActor private func submitPreparedForumModeration")
        self.assertIn("if !restored { recordCallbackOutcome() }", active)
        self.assertEqual(SOURCE.count("recordCallbackOutcome()"), 3)
        auth = (ROOT.parent / "src" / "screens" / "AuthScreen.tsx").read_text()
        self.assertIn('{error ? <Notice testID="auth-error" text={errorText(language, error)} error /> : null}', auth)
        english = (ROOT.parent / "src" / "english.ts").read_text()
        for key, text in [("onesa_cancelled", "Onesa sign-in was cancelled. You can try again."),
                          ("onesa_unavailable", "Sign-in is temporarily unavailable."),
                          ("onesa_denied", "Onesa did not grant access to Onesa Farmer."),
                          ("unauthorized", "Sign in again to continue."),
                          ("network_error", "Could not connect to the server. Your saved records are still on this device."),
                          ("request_failed", "The action could not be completed. Check your entries and connection.")]:
            self.assertIn(f'"{key}": "{text}"', english)
            self.assertIn(f'"{text}":', outcome)

    def test_joined_farm_wait_is_read_only_and_never_replays_the_join(self):
        workspace = body("checkpoint(.farmWorkspace)", "boundary(.englishWorkspace, .begin")
        self.assertIn("seconds: 180)", workspace)
        self.assertIn("if !farmVisible { _ = observe(.joinPending, owner: .farmer) { join.exists } }", workspace)
        self.assertIn('XCTAssertTrue(farmVisible, "Joined farm becomes visible")', workspace)
        self.assertNotIn(".tap()", workspace)
        # Run 49080830078: the system cancelled the Join touch, so the app never
        # received a press and no accept request was started. The one retry
        # needs the control enabled, idle, with no workspace error and no farm
        # 15 s after the tap: a started request disables it, an accepted one
        # clears the invitation, a failed one shows the error.
        self.assertEqual(SOURCE.count("join.tap()"), 2)
        retry = body("boundary(.joinTap, .returned, owner: .farmer)\n", "checkpoint(.farmWorkspace)")
        self.assertEqual(retry.count("join.tap()"), 1)
        self.assertIn('let workspaceError = app.descendants(matching: .any)["workspace-error"].firstMatch', retry)
        self.assertIn("let joinIdle = { join.exists && join.isEnabled && join.isHittable && !farm.exists && !workspaceError.exists }", retry)
        self.assertIn("if !waitFor({ !joinIdle() }, seconds: 15), joinIdle() {", retry)
        self.assertIn("renderObserved(.joinTapRetried)", retry)
        self.assertEqual(SOURCE.count("renderObserved(.joinTapRetried)"), 1)
        self.assertNotIn("typeText", retry)
        # The first tap waits for the Join frame to stand still; it reads only.
        settle = body("self.observe(.joinReady, owner: .farmer)", "boundary(.joinTap, .begin, owner: .farmer)")
        self.assertIn("return frame == joinFrame", settle)
        self.assertNotIn(".tap()", settle)
        app = (ROOT.parent / "src" / "screens" / "WorkspaceScreen.tsx").read_text()
        self.assertIn('{work.error ? <Notice testID="workspace-error" error text={errorText(language, work.error)} /> : null}', app)
        ui = (ROOT.parent / "src" / "ui.tsx").read_text()
        self.assertIn("accessibilityState={{ disabled: disabled || busy, busy }} disabled={disabled || busy}", ui)

    def test_a_lost_forum_tap_is_pressed_once_more_only_when_nothing_opened(self):
        opened = body("checkpoint(.forumTab)\n", "try assertSeededDiscussion()")
        self.assertEqual(opened.count("forum.tap()"), 2)
        self.assertEqual(SOURCE.count("forum.tap()"), 2)
        self.assertIn("let forumIdle = { !newDiscussion.exists && forum.exists && forum.isHittable && !forum.isSelected && !workspaceError.exists }", opened)
        self.assertIn("if !waitFor({ !forumIdle() }, seconds: 15), forumIdle() {", opened)
        self.assertEqual(SOURCE.count("renderObserved(.forumTapRetried)"), 1)
        self.assertIn('XCTAssertTrue(newDiscussion.waitForExistence(timeout: 30), "Forum opened")', opened)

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

    def test_choice_sheets_reopen_once_only_when_the_sheet_is_closed(self):
        flow = self.read("open-choice.yaml")
        self.assertEqual(flow.count("\n- tapOn:\n    id: ${CHOICE_ID}\n"), 1)
        self.assertEqual(flow.count("- tapOn:\n          id: ${CHOICE_ID}\n          enabled: true"), 1)
        self.assertIn("visible:\n      id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n    timeout: 15000\n    optional: true", flow)
        # Run 48758094102: the first tap opened the sheet, but its options took
        # longer than the wait, and the retry then looked for the covered control.
        # The retry is gated on the sheet being closed, never on the option alone.
        retry = flow.split("- runFlow:\n", 1)[1]
        self.assertIn("when:\n      visible:\n        id: ${CHOICE_ID}\n      notVisible:\n        id: sheet-close\n", retry)
        self.assertNotIn("notVisible:\n        id: ${CHOICE_ID}-option-", flow)
        self.assertTrue(flow.rstrip().endswith("- tapOn:\n    id: ${CHOICE_ID}-option-${CHOICE_OPTION}"))
        ui = (ROOT.parent / "src" / "ui.tsx").read_text()
        choice = ui.split("export function Choice", 1)[1].split("export function", 1)[0]
        self.assertIn("<Sheet title={label} visible={open}", choice)
        self.assertNotIn("closeTestID", choice)
        self.assertIn("closeTestID = 'sheet-close'", ui)
        for name, choice, option in (("forum-restore-verify.yaml", "forum-mode", "all"),
                                     ("forum-hide-prepare.yaml", "forum-mode", "reports"),
                                     ("forum-hide-verify-restore-prepare.yaml", "forum-mode", "hidden"),
                                     ("forum-report.yaml", "forum-report-reason", "privacy"),
                                     ("forum-read.yaml", "forum-filter-topic", "crops")):
            text = self.read(name)
            self.assertIn(f"file: open-choice.yaml\n    env:\n      CHOICE_ID: {choice}\n      CHOICE_OPTION: {option}", text)
            self.assertNotIn(f"id: {choice}-option-", text)

    def test_choice_sheets_get_one_last_ios_tap_only_once_the_app_is_usable_again(self):
        # Run 53119710125: the system cancelled the first touch, and the second
        # came 0.7 s after the simulator lost its network for three seconds. The
        # Forum disables its controls while it is offline or its own requests run
        # (a farm refresh alone does not), so an enabled control is the sign that
        # a further read-only tap can be heard.
        flow = self.read("open-choice.yaml")
        self.assertEqual(flow.count("- tapOn:\n"), 4)
        self.assertEqual(flow.count("          id: ${CHOICE_ID}\n"), 3)
        second, last = flow.split("- tapOn:\n          id: ${CHOICE_ID}\n          enabled: true\n", 1)
        self.assertNotIn("platform: iOS", second)
        # The last tap sits inside the gated second one, so an opened sheet never pays for it.
        self.assertTrue(last.startswith("      - runFlow:\n          when:\n            platform: iOS\n          commands:\n"
                                        "            - extendedWaitUntil:\n                visible:\n                  id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n"
                                        "                timeout: 15000\n                optional: true\n"))
        self.assertIn("                when:\n                  visible:\n                    id: ${CHOICE_ID}\n                    enabled: true\n"
                      "                  notVisible:\n                    id: sheet-close\n                commands:\n"
                      "                  - tapOn:\n                      id: ${CHOICE_ID}\n                      enabled: true\n                      optional: true\n"
                      "- tapOn:\n    id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n", last)
        self.assertNotIn("repeat:", flow)
        # A sheet that opens between the check and the last tap hides the control;
        # only that tap may be missed. The option at the end stays required.
        self.assertEqual(flow.count("optional: true"), 3)
        self.assertTrue(flow.endswith("- tapOn:\n    id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n"))
        forum = (ROOT.parent / "src" / "screens" / "ForumScreen.tsx").read_text()
        self.assertIn("const available=work.online&&Boolean(work.farmId),disabled=!available||work.onlineBusy||loading||nativeBusy;", forum)
        for choice in ("forum-mode", "forum-filter-topic", "forum-report-reason"):
            self.assertIn(f'<Choice testID="{choice}" disabled={{disabled}}', forum)
        ui = (ROOT.parent / "src" / "ui.tsx").read_text()
        self.assertIn("accessibilityState={{ disabled: Boolean(disabled) }} disabled={disabled} onPress={() => setOpen(true)}", ui)

    def test_photos_picker_is_reopened_once_only_while_apple_shows_its_loading_view(self):
        # Run 49165351520 (main, ios invoice): the picker stayed on Apple's
        # PUPickerUnavailableView ("Loading...") for the whole 60 s wait.
        # Cancelling that sheet and opening the library once more selects
        # nothing; the grid is then required and the single selection stays.
        flow = self.read("accounting-intake-pick.yaml")
        ios = flow.split("    when:\n      platform: iOS\n", 1)[1]
        self.assertIn("      - extendedWaitUntil:\n          visible:\n            id: PXGGridLayout-Info\n          timeout: 60000\n          optional: true\n", ios)
        self.assertIn("          when:\n            visible:\n              id: PUPickerUnavailableView\n            notVisible:\n              id: PXGGridLayout-Info\n", ios)
        gated = ios.split("          commands:\n", 1)[1].split("      - extendedWaitUntil:\n          visible:", 1)[0]
        self.assertIn("            - tapOn:\n                text: '^Cancel$'\n", gated)
        self.assertIn("                notVisible:\n                  id: PUPickerUnavailableView\n                timeout: 15000\n", gated)
        self.assertIn("            - tapOn:\n                id: invoice-library\n                enabled: true\n", gated)
        self.assertEqual(gated.count("tapOn"), 2)
        self.assertNotIn("PXGGridLayout", gated)
        self.assertEqual(flow.count("text: '^Cancel$'"), 1)
        self.assertEqual(flow.count("id: invoice-library"), 3)
        self.assertEqual(flow.count("          timeout: 90000\n      - tapOn:\n          id: PXGGridLayout-Info\n          index: 0"), 1)
        self.assertEqual(flow.count("id: PXGGridLayout-Info"), 4)
        self.assertEqual(ios.count("optional: true"), 1)
        self.assertNotIn("point:", flow)
        self.assertNotIn("addMedia", ios)

    def test_more_panels_are_opened_once_more_only_while_no_sheet_is_shown(self):
        # Run 49127569820: the simulator cancelled the more-market touch right
        # after the centring scroll, Maestro reported the tap complete, and the
        # listing scroll ran over the More grid. Opening a panel shows a local
        # sheet and changes no data: press once more only while the control is
        # on screen with no sheet close control, then require the sheet.
        flow = self.read("open-more-panel.yaml")
        self.assertEqual(flow.count("- tapOn:\n    id: ${PANEL_ID}\n"), 1)
        self.assertEqual(flow.count("- tapOn:\n          id: ${PANEL_ID}\n          enabled: true"), 1)
        self.assertEqual(flow.count("tapOn"), 2)
        self.assertIn("- extendedWaitUntil:\n    visible:\n      id: sheet-close\n    timeout: 15000\n    optional: true\n- runFlow:\n    when:\n      visible:\n        id: ${PANEL_ID}\n      notVisible:\n        id: sheet-close\n", flow)
        self.assertTrue(flow.rstrip().endswith("- extendedWaitUntil:\n    visible:\n      id: sheet-close\n    timeout: 15000"))
        self.assertNotIn("repeat:", flow)
        self.assertNotIn("env:", flow)
        for name, panel in (("product-market.yaml", "more-market"), ("product-services.yaml", "more-services"),
                            ("product-security.yaml", "more-security"), ("product-finance.yaml", "more-finance"),
                            ("product-accounting.yaml", "more-finance"), ("product-equipment.yaml", "more-equipment")):
            text = self.read(name)
            self.assertEqual(text.count(f"- runFlow:\n    file: open-more-panel.yaml\n    env:\n      PANEL_ID: {panel}\n"), 1, name)
            self.assertNotIn(f'- tapOn:\n    id: "{panel}"', text)
            self.assertLess(text.index(f'id: "{panel}"'), text.index("open-more-panel.yaml"))
        ui = (ROOT.parent / "src" / "ui.tsx").read_text()
        self.assertIn("closeTestID = 'sheet-close'", ui)
        more = (ROOT.parent / "src" / "screens" / "MoreScreen.tsx").read_text()
        self.assertIn("<Sheet title={screen === 'sync' ? t.outbox : screen ? c(language, screen) : t.more} visible={Boolean(screen)}", more)
        self.assertNotIn("closeTestID", more)

    def test_a_field_tapped_after_a_swipe_has_a_keyboard_before_typing(self):
        helper = self.read("focus-field.yaml")
        self.assertIn("platform: iOS", helper)
        self.assertEqual(helper.count("- tapOn:"), 1)
        self.assertEqual(helper.count("id: '${FIELD}'"), 1)
        self.assertRegex(helper, r"when:\n\s+notVisible:\n\s+id: '\^inputView\$'\n\s+commands:\n\s+- swipe:\n(?:\s+[a-z]+: [^\n]+\n){3}\s+- tapOn:")
        self.assertNotIn("inputText", helper)
        used = re.compile(r"- tapOn:\n    id: [\"']?([\w-]+)[\"']?\n- runFlow:\n    file: focus-field\.yaml\n    env:\n      FIELD: ([\w-]+)\n(?:#[^\n]*\n)*- (?:inputText|eraseText)")
        expected = {"accounting-payment.yaml": 2, "product-accounting.yaml": 5, "product-finance.yaml": 3,
                    "product-market.yaml": 1, "product-services.yaml": 1, "forum-author.yaml": 2, "forum-offline.yaml": 1}
        for name, count in expected.items():
            pairs = used.findall(self.read(name))
            self.assertEqual(len(pairs), count, name)
            self.assertTrue(all(tapped == focused for tapped, focused in pairs), name)
            self.assertEqual(self.read(name).count("focus-field.yaml"), count, name)

    def test_a_control_already_in_view_is_not_swiped_behind_the_sheet_title(self):
        helper = self.read("show-in-sheet.yaml")
        ios, android = helper.split("platform: iOS")[1].split("platform: Android")
        self.assertIn("visibilityPercentage: 100", ios)
        self.assertIn("centerElement: false", ios)
        self.assertIn("centerElement: true", android)
        self.assertEqual(helper.count("id: '${TARGET}'"), 2)
        self.assertNotIn("tapOn", helper)
        for name, target, uses in [("product-finance.yaml", "form-amount", 2), ("accounting-payment.yaml", "form-reference", 1),
                                   ("product-accounting.yaml", "invoice-preview", 1), ("product-services.yaml", "product-review", 2)]:
            flow = self.read(name)
            self.assertEqual(flow.count("show-in-sheet.yaml"), uses, name)
            self.assertIn("    file: show-in-sheet.yaml\n    env:\n      TARGET: " + target + '\n- tapOn:\n    id: "' + target + '"\n', flow)

    def test_a_review_is_awaited_without_swiping_and_confirmed_once(self):
        # Main run 53103380625: the expense review took about 20 s to appear, and
        # centring then swiped at a confirm button the sheet could not move until
        # its 30 s ran out. Confirming saves, so it is never pressed again.
        helper = self.read("review-sheet.yaml")
        self.assertEqual(helper.count("platform: iOS"), 1)
        self.assertNotIn("Android", helper)
        self.assertIn("      - extendedWaitUntil:\n          notVisible:\n            id: '${OPENED_BY}'\n          timeout: 60000\n"
                      "      - waitForAnimationToEnd:\n          timeout: 5000\n", helper)
        for word in ("tapOn", "swipe:", "scrollUntilVisible", "optional", "env:"):
            self.assertNotIn(word, helper)
        for name, opener, confirm in [("product-finance.yaml", "product-review", "product-confirm"),
                                      ("product-market.yaml", "product-review", "product-confirm"),
                                      ("product-services.yaml", "product-review", "product-confirm"),
                                      ("product-equipment.yaml", "command-start", "command-confirm")]:
            flow = self.read(name)
            self.assertEqual(flow.count("review-sheet.yaml"), 1, name)
            self.assertEqual(flow.count(f'- tapOn:\n    id: "{confirm}"\n'), 1, name)
            self.assertIn(f'- tapOn:\n    id: "{opener}"\n- runFlow:\n    file: review-sheet.yaml\n    env:\n      OPENED_BY: {opener}\n'
                          f"- runFlow:\n    file: show-in-sheet.yaml\n    env:\n      TARGET: {confirm}\n"
                          f'- tapOn:\n    id: "{confirm}"\n- extendedWaitUntil:\n    notVisible:\n      id: "{confirm}"\n    timeout: 45000\n', flow, name)
            # One TARGET, one tap and the wait for the saved review to close.
            self.assertEqual(flow.count(confirm), 3, name)

    def test_tablet_farm_entry_is_awaited_after_each_read_only_tab_tap(self):
        # Run 49086940375: the farm's project entry arrived after the 5 s wait on
        # the large-font iPad, where one hierarchy fetch takes up to 10 s. The
        # loop still taps only the Farm tab, at most twice, and never a project.
        flow = self.read("tablet.yaml")
        loop = flow.split("- repeat:\n", 1)[1].split("\n- extendedWaitUntil:\n", 1)[0]
        self.assertIn("    times: 2\n    while:\n      notVisible:\n        id: project-open-${PROJECT_ID}\n", loop)
        self.assertEqual(loop.count("- tapOn:"), 1)
        self.assertIn('- tapOn:\n          id: "tab-farm"\n          enabled: true\n', loop)
        self.assertIn("- extendedWaitUntil:\n          visible:\n            id: project-open-${PROJECT_ID}\n"
                      "          timeout: 30000\n          optional: true", loop)
        self.assertLess(loop.index("- tapOn:"), loop.index("- extendedWaitUntil:"))
        after = flow.split(loop, 1)[1]
        self.assertTrue(after.startswith("\n- extendedWaitUntil:\n    visible:\n      id: project-open-${PROJECT_ID}\n    timeout: 30000\n"))
        self.assertNotIn("optional", after.split("- scrollUntilVisible:", 1)[0])
        # The password-sheet classifier still sees a failed first Farm tap as the
        # loop's first command: nothing runs before it inside the loop.
        self.assertEqual(loop.split("commands:\n", 1)[1].lstrip().startswith("- tapOn:"), True)

    def test_upload_is_pressed_once_more_only_while_the_source_is_an_unqueued_draft(self):
        # Run 49095335340: the system cancelled the upload touch, so the app never
        # received a press and no document request was made. Queueing is the
        # press's first step and leaves the draft state at once, so a draft still
        # shown 15 s later, with the control idle and no error, means nothing was
        # requested. The server keys the document by the attachment id.
        flow = self.read("accounting-intake-upload.yaml")
        self.assertEqual(flow.count("id: '^invoice-upload-[0-9a-f-]+$'\n    enabled: true"), 1)
        self.assertEqual(flow.count("id: '^invoice-upload-[0-9a-f-]+$'\n          enabled: true"), 1)
        self.assertEqual(flow.count("- tapOn:"), 2)
        first, retry = flow.split("- tapOn:\n    id: '^invoice-upload-[0-9a-f-]+$'\n    enabled: true\n", 1)
        self.assertNotIn("tapOn", first)
        self.assertIn("- extendedWaitUntil:\n    notVisible:\n      id: '^invoice-local-state-draft$'\n    timeout: 15000\n    optional: true\n", retry)
        self.assertIn("- runFlow:\n    when:\n      visible:\n        id: '^invoice-local-state-draft$'\n"
                      "      notVisible:\n        id: '^invoice-(local|upload)-error$'\n    commands:\n"
                      "      - tapOn:\n          id: '^invoice-upload-[0-9a-f-]+$'\n          enabled: true\n", retry)
        self.assertLess(retry.index("timeout: 15000"), retry.index("- runFlow:"))
        self.assertLess(retry.index("- runFlow:"), retry.index("- extendedWaitUntil:\n    notVisible:\n      id: '^invoice-upload-[0-9a-f-]+$'\n    timeout: 45000"))
        self.assertNotIn("optional", retry.split("- runFlow:", 1)[1])
        app = (ROOT.parent / "src" / "screens" / "AccountingDocuments.tsx").read_text()
        self.assertIn("<Text testID={`invoice-local-state-${item.state}`} style={styles.text}>{c(language, item.state)}", app)
        self.assertIn('<Notice testID="invoice-local-error" error text={errorText(language, new Error(item.lastError))} />', app)
        self.assertIn('{work.error ? <Notice testID="invoice-upload-error" error text={errorText(language, work.error)} /> : null}', app)
        self.assertIn("disabled={!work.online} busy={work.busy} onPress={() => { void upload(item.id, item.state === 'draft'); }}", app)
        self.assertIn("if (draft) await work.repository.queueAccountingDocument(work.farmId, id); await work.reloadLocal(); await work.sync(true);", app)

    def test_forum_new_is_brought_into_view_then_awaited_without_scrolling(self):
        flow = self.read("forum-open.yaml")
        tail = flow.split("id: workspace-language", 1)[1]
        scroll = "- scrollUntilVisible:\n    element:\n      id: forum-new\n    centerElement: true\n    direction: DOWN\n"
        wait = "- extendedWaitUntil:\n    visible:\n      id: forum-new\n      enabled: true\n    timeout: 60000\n"
        self.assertIn(scroll, tail)
        self.assertLess(tail.index(scroll), tail.index(wait))
        self.assertTrue(flow.rstrip().endswith(wait.rstrip()))
        self.assertNotIn("tapOn:\n    id: forum-new", flow)

    def test_composer_is_awaited_after_one_new_discussion_tap(self):
        # Publish, edit and reply in the author journey; one refused offline publish.
        for name, submits in (("forum-author.yaml", 3), ("forum-offline.yaml", 1)):
            flow = self.read(name)
            self.assertEqual(flow.count("id: forum-new"), 1, name)
            opened = flow.split("- tapOn:\n    id: forum-new\n", 1)[1]
            wait = "- extendedWaitUntil:\n    visible:\n      id: forum-compose-name\n    timeout: 90000\n"
            self.assertIn(wait, opened, name)
            self.assertLess(opened.index(wait), opened.index("- tapOn:\n    id: forum-compose-name"), name)
            # Each publication is still submitted exactly once.
            self.assertEqual(flow.count("- tapOn:\n    id: forum-compose-submit"), submits, name)

    def test_simulator_observation_is_renewed_once_before_each_equipment_command(self):
        # Run 49190582387: the pump seeded at job start (staleAfterSeconds 3600)
        # was refused as telemetry_stale when the equipment command came 64
        # minutes later. The renewal is harness seeding of the same reading and
        # never a second command press.
        smoke = self.read("product-smoke.sh")
        ios = smoke.split('if [[ "$NATIVE_PLATFORM" == ios ]]; then', 1)[1].split("else\n", 1)[0]
        android = smoke.split("else\n", 1)[1].split("fi\n", 1)[0]
        for platform, section in (("ios", ios), ("android", android)):
            renew = section.index('node "$NATIVE_DIR/acceptance/fixture.mjs" simulate > "$EVIDENCE/' + platform + '-simulator-refresh.txt"')
            flow = section.index("run_product_flow products-workspace-basics" if platform == "ios" else "run_product_flow products")
            self.assertLess(renew, flow)
            self.assertEqual(section.count("fixture.mjs\" simulate"), 1)
        fixture = self.read("fixture.mjs")
        command = fixture.split("process.argv[2] === 'simulate'", 1)[1].split("} else if", 1)[0]
        self.assertIn("/simulate`, { running: false, interlockOk: true }", command)
        self.assertNotIn("/commands", command)
        self.assertIn("assert.equal(result.status, 'simulated');", command)
        seed = fixture.split("process.argv[2] === 'seed'", 1)[1].split("} else if", 1)[0]
        self.assertIn("staleAfterSeconds: 3600", seed)
        self.assertIn("/simulate`, { running: false, interlockOk: true }", seed)

    def test_fixture_servers_outlast_ios_connection_reuse(self):
        portal = (ROOT.parent.parent.parent / "scripts" / "portal-device-fixture.mjs").read_text()
        self.assertIn("const DEVICE_KEEP_ALIVE_MS = 600_000;", portal)
        listener = portal.split("const server = https.createServer(tls, handleRequest);", 1)[1].split("servers.push(server);", 1)[0]
        self.assertIn("server.keepAliveTimeout = DEVICE_KEEP_ALIVE_MS;", listener)
        farm = self.read("fixture.mjs")
        proxy = farm.split("const proxy = createServer(", 1)[1]
        self.assertLess(proxy.index("proxy.keepAliveTimeout = 600_000;"), proxy.index("proxy.listen(3001, '127.0.0.1'"))

    def test_search_draft_is_retyped_once_and_still_asserted_exactly(self):
        flow = self.read("forum-read.yaml")
        retry = flow.split("- inputText: Native community discussion\n", 1)[1]
        self.assertIn("true: ${maestro.copiedText !== 'Native community discussion'}", retry)
        self.assertEqual(flow.count("\n- inputText: Native community discussion\n"), 1)
        self.assertEqual(flow.count("      - inputText: Native community discussion"), 1)
        self.assertLess(retry.index("forum-search-clear.yaml"), retry.index("text: '(?-i)^Native community discussion$'"))
        self.assertLess(retry.index("text: '(?-i)^Native community discussion$'"), retry.index("forum-search-submit"))

    def test_metro_observer_keeps_request_records_after_the_heartbeat_budget(self):
        # Run 49034318880: 441 heartbeats exhausted the shared 256 KiB budget at
        # 37 minutes and the observer stopped, so the launcher's timed-out bundle
        # probe at 65 minutes left no request record.
        source = self.read("metro-request-observer.cjs")
        self.assertIn("const heartbeatByteLimit = 1024 * 1024;", source)
        self.assertIn("const exactBundle = process.env.ONESA_IOS_ACCEPTANCE_BUNDLE_PATH;", source)
        self.assertIn("function stopHeartbeat(reason) {", source)
        self.assertIn("write('heartbeat.stopped', { reason });", source)
        self.assertIn("if (heartbeatBytes + size > heartbeatByteLimit) {\n          stopHeartbeat('byte-limit');\n          return false;\n        }", source)
        self.assertIn("} else if (events >= eventLimit || bytes + size > byteLimit) {\n        stop();", source)
        self.assertIn("const exact = typeof exactBundle === 'string' && request.url === exactBundle;", source)
        self.assertIn("write('request.start', { id: item.id, method: item.method, path: item.path, exact })", source)
        # Only the heartbeat ends on its budget; request observation stays subscribed.
        stop_heartbeat = source.split("function stopHeartbeat(reason) {", 1)[1].split("\n  }\n", 1)[0]
        self.assertNotIn("unsubscribe", stop_heartbeat)
        self.assertNotIn("active = false", stop_heartbeat)

    def test_username_keys_are_retyped_at_most_once_after_a_long_exact_readback_wait(self):
        # Run 49073295518: the first username key took 20 s to appear and the
        # second never did within the default assertion limit, so sign-in
        # failed before any password was typed.
        key = self.read("type-username-key.yaml")
        # Run 49080830078: header env defaults are applied after the caller's
        # values, so they turned every readback into '^$'. No defaults.
        self.assertTrue(key.startswith("appId: onesa.smartfarmer\n---\n"))
        self.assertNotIn("\nenv:", key)
        self.assertEqual(key.count("- inputText: ${KEY}\n"), 2)
        self.assertIn("- extendedWaitUntil:\n    visible:\n      id: auth-username\n      text: '^${EXPECT}$'\n    timeout: 40000\n    optional: true\n", key)
        self.assertIn("    when:\n      notVisible:\n        id: auth-username\n        text: '^${EXPECT}$'\n    commands:\n      - inputText: ${KEY}\n", key)
        self.assertTrue(key.rstrip().endswith("- assertVisible:\n    id: auth-username\n    text: '^${EXPECT}$'"))
        self.assertNotIn("tapOn", key)
        self.assertNotIn("eraseText", key)
        self.assertNotIn("auth-password", key)
        self.assertNotIn("auth-submit", key)
        credentials = self.read("credentials.yaml")
        username = "native_owner"
        expected = "".join(f"- runFlow:\n    file: type-username-key.yaml\n    env:\n      KEY: '{k}'\n      EXPECT: '{username[:i + 1]}'\n"
                           for i, k in enumerate(username))
        self.assertIn(expected, credentials)
        self.assertEqual(credentials.count("type-username-key.yaml"), len(username) + 1)
        # Only the password is typed directly; the exact full username is still
        # asserted after the keyboard is dismissed and before the password.
        self.assertEqual(credentials.count("\n- inputText:"), 1)
        self.assertIn("- inputText: NativeAcceptanceOnly!2026\n", credentials)
        self.assertLess(credentials.index(expected), credentials.index("- assertVisible:\n    id: auth-username\n    text: '^native_owner$'\n- scrollUntilVisible:\n    element:\n      id: auth-password"))
        self.assertEqual(credentials.count("tapOn:\n    id: auth-submit"), 1)

    def test_locked_bundle_resume_dismisses_the_launcher_load_error_at_most_twice(self):
        # Run 49034318880: Expo's launcher HEAD probe gave up after 10 s while
        # Metro answered in 10-12 s, leaving "Error loading app" over the home
        # screen. Only that alert is dismissed, and only the recent local
        # bundle is opened again, at most twice.
        flow = self.read("ios-resume-locked-bundle.yaml")
        url = ("'^http://127\\.0\\.0\\.1:8081/index\\.bundle\\?platform=ios&dev=true&hot=false&lazy=true"
               "&transform\\.engine=hermes&transform\\.bytecode=1&transform\\.routerRoot=app"
               "&unstable_transformProfile=hermes-stable$'")
        self.assertEqual(flow.count("Toggle element inspector|Error loading app)$'"), 2)
        self.assertIn("    when:\n      visible: '^Enter URL manually$'\n      notVisible: '^Error loading app$'\n", flow)
        retry = flow.split("- repeat:\n", 1)[1]
        self.assertTrue(retry.startswith("    times: 2\n    while:\n      visible: '^Error loading app$'\n    commands:\n"))
        self.assertIn("      - tapOn:\n          text: '^OK$'\n          below: '^Error loading app$'\n", retry)
        self.assertIn("          notVisible: '^Error loading app$'\n          timeout: 10000\n", retry)
        self.assertEqual(flow.count("          text: " + url + "\n          optional: true\n"), 2)
        self.assertEqual(flow.count("- repeat:\n"), 1)
        self.assertNotIn("stopApp", flow)
        self.assertNotIn("launchApp", flow)
        self.assertNotIn("inputText", flow)
        self.assertIn("timeout: 120000\n          optional: true\n", retry)
        # The locked workspace itself is still required after any retry.
        self.assertIn("- extendedWaitUntil:\n    visible: '^(Pinda zvakare paindaneti|Ngena futhi nge-inthanethi|This is the developer menu", retry)

    def test_project_chooser_is_kept_below_the_sheet_header_and_never_centred(self):
        # Run 48991045057 (main, d74e468): centring the project chooser while
        # its sheet was still sliding in left it above the fixed header, the tap
        # missed, and the option scroll moved the sheet contents instead.
        flow = self.read("open-sheet-choice.yaml")
        self.assertNotIn("centerElement", flow)
        self.assertIn("- extendedWaitUntil:\n    visible:\n      id: ${CHOICE_ID}\n      enabled: true\n    timeout: 15000\n    optional: true", flow)
        self.assertIn("- scrollUntilVisible:\n    element:\n      id: ${CHOICE_ID}\n      below:\n        id: sheet-close\n    direction: UP\n", flow)
        self.assertEqual(flow.count("- tapOn:\n    id: ${CHOICE_ID}\n    below:\n      id: sheet-close\n"), 1)
        self.assertIn("visible:\n      id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n    timeout: 15000\n    optional: true", flow)
        retry = flow.split("- runFlow:\n", 1)[1]
        self.assertIn("when:\n      visible:\n        id: ${CHOICE_ID}\n      notVisible:\n        id: ${CHOICE_ID}-option-.*\n", retry)
        self.assertEqual(retry.count("      - tapOn:\n          id: ${CHOICE_ID}\n          below:\n            id: sheet-close\n          enabled: true"), 1)
        self.assertIn("- tapOn:\n    id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n", retry)
        self.assertTrue(flow.rstrip().endswith("- extendedWaitUntil:\n    notVisible:\n      id: ${CHOICE_ID}-option-${CHOICE_OPTION}\n    timeout: 15000"))
        project = self.read("product-project.yaml")
        for option in ("planning", "assessments", "performance", "history", "companion"):
            self.assertIn(f"file: open-sheet-choice.yaml\n    env:\n      CHOICE_ID: project-workspace\n      CHOICE_OPTION: {option}", project)
        self.assertNotIn("project-workspace-option-", project)
        self.assertNotIn('id: "project-workspace"', project)
        self.assertNotIn("centerElement: true\n    element:\n      id: \"project-workspace\"", project)



class FixtureSettleWait(unittest.TestCase):
    DEVICE = ROOT / "onesa" / "device.sh"

    def functions(self):
        source = self.DEVICE.read_text()
        start = source.index("ios_probe_services() {")
        end = source.index("ios_maestro() {")
        return source[start:end]

    def run_settle(self, outcomes):
        import os
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as temp:
            stub = Path(temp) / "curl"
            state = Path(temp) / "calls"
            # Every pass starts with the IPv4 issuer readiness probe; all of
            # that pass's probes then share one scripted outcome.
            stub.write_text("#!/bin/bash\n"
                            "if [[ \"$*\" == *--ipv4*46501/api/v1/ready* ]]; then\n"
                            "  echo $(($(cat \"$STATE\" 2>/dev/null || echo 0) + 1)) > \"$STATE\"\n"
                            "fi\n"
                            "outcome=$(printf '%s' \"$OUTCOMES\" | cut -c$(cat \"$STATE\"))\n"
                            "[[ \"$outcome\" == 1 ]]\n")
            stub.chmod(0o755)
            sleep = Path(temp) / "sleep"
            sleep.write_text("#!/bin/bash\nexit 0\n")
            sleep.chmod(0o755)
            script = "set -euo pipefail\n" + self.functions() + "ios_services_settled\n"
            env = dict(os.environ, PATH=temp + ":" + os.environ["PATH"], STATE=str(state),
                       OUTCOMES=outcomes, RUNNER_TEMP=temp)
            result = subprocess.run(["/bin/bash", "-c", script], capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout

    def test_two_consecutive_clean_passes_settle_the_fixture(self):
        self.assertEqual(self.run_settle("011011"), "ONESA_DEVICE_SETTLED round 3\n")

    def test_a_stalled_pass_restarts_the_count(self):
        self.assertEqual(self.run_settle("1011"), "ONESA_DEVICE_SETTLED round 4\n")

    def test_the_wait_is_bounded_and_never_fails_the_role(self):
        self.assertEqual(self.run_settle("0" * 30), "ONESA_DEVICE_SETTLED unsettled\n")

    def test_settle_runs_after_the_hard_readiness_check_and_before_start(self):
        source = self.DEVICE.read_text()
        loop = source.split("if ! ios_services_ready; then", 1)[1].split("portal_log_start=", 1)[0]
        self.assertLess(loop.index("FAIL iOS fixture readiness"), loop.index("ios_services_settled |"))
        self.assertLess(loop.index("ios_services_settled |"), loop.index("printf 'START"))
        self.assertIn("for round in $(seq 1 24); do", source)
        self.assertIn("--retry 8 --retry-all-errors --retry-max-time 60", source)


if __name__ == "__main__":
    unittest.main()
