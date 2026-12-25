import XCTest
import UIKit

final class PortalColdTests: XCTestCase {
    private enum Checkpoint: String {
        case fixture, signedOut, reauthenticate, rememberedSession, configRetry, signInControl
        case consent, email, password, remember, firstSubmit
        case mfa, secondSubmit, returnLink, nativeInvitation, joinFarm
        case farmWorkspace, forumTab, forumScreen, forumFeed, completed
    }

    private var currentCheckpoint: Checkpoint = .fixture
    private var checkpointClock: TimeInterval?
    private var retainedCancelFrame = false
    private var cancelRevealAttempted = false
    private var cancelRevealRetried = false
    private var cancelRevealTitle: CGRect?
    private var cancelRevealFrame: CGRect?
    private var cancelRevealAt: Date?

    // Only these fixed names leave the runner. Never print a field, URL or assertion payload.
    private func checkpoint(_ value: Checkpoint) {
        currentCheckpoint = value
        print("FARMER_XCUI_CHECKPOINT " + value.rawValue)
        // Only fixed phase names and monotonic elapsed time leave the runner.
        // No input, field read, per-character event or new wait is introduced.
        let now = ProcessInfo.processInfo.systemUptime
        let origin = checkpointClock ?? now
        checkpointClock = origin
        let elapsedMilliseconds = Int((now - origin) * 1_000)
        print("FARMER_XCUI_TIMING \(value.rawValue) \(elapsedMilliseconds)")
    }

    private enum ControlPhase: String { case startup, retry, cancel, forum, issuer }
    private enum ControlOwner: String { case farmer, safari, authSheet }
    private enum FixtureControl: String {
        case signIn, configRetry, cancelButton, cancelLink, discussion, forumComposer, forumScroll, browserReload
    }
    private enum ControlFact: String {
        case absent, present, enabled, disabled, hittable
        case visibleFrame = "visible-frame", hiddenFrame = "not-visible-frame"
        case hitQuery = "hittable-query", notHittable = "not-hittable"
    }
    private enum MFAInputMismatch: String {
        case missingOrEmpty = "missing-or-empty", masked
        case lengthMismatch = "length-mismatch", caseOnly = "case-only", other

        static func classify(_ actual: String?, expected: String) -> Self {
            guard let actual, !actual.isEmpty else { return .missingOrEmpty }
            if actual.allSatisfy({ $0 == "•" || $0 == "●" }) { return .masked }
            if actual.count != expected.count { return .lengthMismatch }
            if actual != expected && actual.lowercased() == expected.lowercased() { return .caseOnly }
            return .other
        }
    }
    private enum InvitationReadback: String {
        case exact, maskedLength = "masked-length", mismatch, unavailable

        static func classify(_ actual: String?, expected: String) -> Self {
            guard let actual else { return .unavailable }
            if actual == expected { return .exact }
            if actual.count == expected.count && actual.allSatisfy({ $0 == "•" || $0 == "●" }) { return .maskedLength }
            return .mismatch
        }
    }
    private var recordedControls = Set<String>()

    private enum BoundaryOperation: String {
        case consentLookup, consentTap, browserReadiness, issuerLookup, cancelLookup, renderedCancelLookup, configRetryTap
        case keyboardDoneOwners, keyboardDoneLookup, keyboardDoneTap, keyboardPresent, keyboardAbsentOwners, keyboardAbsent
        case invitationVisible, unjoinedWorkspace, unjoinedForum, membershipSyncReady, membershipSync
        case invitationEntry, invitationReadback, joinHittable, joinReady, joinTap, namedFarm, joinPending, forumReady, englishWorkspace
    }
    private enum BoundaryOwner: String { case none, farmer, safari, authSheet, springboard }
    private enum BoundaryEvent: String { case begin, returned, yes = "true", no = "false" }
    private var recordedBoundaries = Set<String>()

    // First-seen progress only: a prior return does not prove a later poll returned.
    // No labels, inputs, element payloads, extra queries or per-key events leave here.
    private func boundary(_ operation: BoundaryOperation, _ event: BoundaryEvent, owner: BoundaryOwner = .none) {
        let value = [currentCheckpoint.rawValue, operation.rawValue, owner.rawValue, event.rawValue].joined(separator: " ")
        guard recordedBoundaries.count < 128, recordedBoundaries.insert(value).inserted else { return }
        print("FARMER_XCUI_BOUNDARY " + value)
    }

    @MainActor private func observe(_ operation: BoundaryOperation, owner: BoundaryOwner = .none,
                                   _ read: () -> Bool) -> Bool {
        boundary(operation, .begin, owner: owner)
        let result = read()
        boundary(operation, result ? .yes : .no, owner: owner)
        return result
    }

    @MainActor private func boundaryOwner(_ owner: XCUIApplication) -> BoundaryOwner {
        if owner === app { return .farmer }
        if owner === safari { return .safari }
        if owner === authSheet { return .authSheet }
        if owner === springboard { return .springboard }
        return .none
    }

    @discardableResult private func controlFact(_ phase: ControlPhase, _ owner: ControlOwner,
                                                _ control: FixtureControl, _ fact: ControlFact) -> Bool {
        let value = [phase.rawValue, owner.rawValue, control.rawValue, fact.rawValue].joined(separator: " ")
        guard recordedControls.count < 64, recordedControls.insert(value).inserted else { return false }
        print("FARMER_XCUI_CONTROL " + value)
        return true
    }

    @MainActor private func controlReady(_ element: XCUIElement, phase: ControlPhase,
                                        owner: ControlOwner, control: FixtureControl) -> Bool {
        guard element.exists else {
            controlFact(phase, owner, control, .absent)
            return false
        }
        // Record the exact known control before AX can abort while computing a
        // hit point. No element label, value, coordinate or user input is logged.
        if controlFact(phase, owner, control, .present) {
            controlFact(phase, owner, control, element.isEnabled ? .enabled : .disabled)
            let frame = element.frame
            let visible = !frame.isEmpty && !frame.isInfinite && app.frame.contains(frame)
            controlFact(phase, owner, control, visible ? .visibleFrame : .hiddenFrame)
        }
        controlFact(phase, owner, control, .hitQuery)
        let hittable = element.isHittable
        controlFact(phase, owner, control, hittable ? .hittable : .notHittable)
        return hittable
    }

    @MainActor private lazy var app = XCUIApplication(bundleIdentifier: "onesa.smartfarmer")
    @MainActor private lazy var safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    @MainActor private lazy var authSheet = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
    @MainActor private lazy var springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    @MainActor private func waitFor(_ check: () -> Bool, seconds: TimeInterval = 45) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            if check() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        } while Date() < deadline
        return false
    }

    // A freshly erased, still-migrating simulator can make XCTest fail one
    // read-only automation call (a compositor frame or an accessibility
    // snapshot/hit point of Apple's own consent prompt) or the tap on that
    // operating-system prompt. Only those calls use this guard. Each issue is
    // reported as a fixed observation, the bounded caller simply observes
    // again, and nothing here can enter input, submit the issuer form or
    // replace a server check. Every other issue, including any assertion, is
    // recorded unchanged and still stops the test.
    private var absorbingTransientIssue = false
    private var absorbedTransientIssue = false

    override func record(_ issue: XCTIssue) {
        if absorbingTransientIssue {
            absorbedTransientIssue = true
            return
        }
        super.record(issue)
    }

    @MainActor private func transient<T>(_ failure: RenderObservation, _ body: () -> T) -> T? {
        let stopOnFailure = continueAfterFailure
        continueAfterFailure = true
        absorbedTransientIssue = false
        absorbingTransientIssue = true
        let result = body()
        absorbingTransientIssue = false
        continueAfterFailure = stopOnFailure
        guard !absorbedTransientIssue else {
            renderObserved(failure)
            return nil
        }
        return result
    }

    // iOS embeds the Safari view service in Farmer. Its accessibility tree can
    // remain live while XCTest reports that service in the background.
    @MainActor private var browserOwners: [XCUIApplication] {
        var owners: [XCUIApplication] = []
        if [.runningForeground, .runningBackground].contains(authSheet.state) { owners.append(authSheet) }
        if safari.state == .runningForeground { owners.append(safari) }
        if app.state == .runningForeground { owners.append(app) }
        return owners
    }

    @MainActor private func startOnesaSignIn(reauthenticate: Bool = false) throws {
        app.launch()
        if reauthenticate {
            checkpoint(.reauthenticate)
            let lock = app.descendants(matching: .any)["device-reauthenticate"].firstMatch
            let ready = waitFor({ lock.exists && lock.isEnabled && lock.isHittable }, seconds: 60)
            try XCTUnwrap(ready ? lock : nil, "Restarted Farmer offers device reauthentication").tap()
            XCTAssertTrue(lock.waitForNonExistence(timeout: 30), "Device lock sheet dismissed before sign-in")
        }
        let start = app.descendants(matching: .any)["auth-onesa"].firstMatch
        let retry = app.descendants(matching: .any)["auth-onesa-retry"].firstMatch
        let signInReady: () -> Bool = {
            self.controlReady(start, phase: self.currentCheckpoint == .configRetry ? .retry : .startup,
                              owner: .farmer, control: .signIn) && start.isEnabled
        }
        let retryReady: () -> Bool = {
            self.controlReady(retry, phase: .startup, owner: .farmer, control: .configRetry) && retry.isEnabled
        }
        let firstResult = waitFor({
            self.app.state == .runningForeground && (signInReady() || retryReady())
        }, seconds: 60)
        XCTAssertTrue(firstResult, "Farmer resolves public sign-in configuration or offers Retry")
        // Retry repeats only Farmer's public, read-only configuration discovery.
        // A freshly booted hosted simulator can stall the local fixture for more
        // than one discovery window, so allow at most three Retry taps. Each one
        // starts a new request with its own bounded wait, and the actual sign-in
        // control is still required before authorization.
        var ready = firstResult && signInReady()
        var configRetries = 0
        while firstResult && !ready && configRetries < 3 && retryReady() {
            if configRetries == 0 { checkpoint(.configRetry) } else { renderObserved(.configRetried) }
            configRetries += 1
            boundary(.configRetryTap, .begin, owner: .farmer)
            retry.tap()
            boundary(.configRetryTap, .returned, owner: .farmer)
            ready = waitFor({ self.app.state == .runningForeground && signInReady() }, seconds: 60)
        }
        if firstResult && !ready && configRetries == 0 {
            ready = waitFor({ self.app.state == .runningForeground && signInReady() }, seconds: 60)
        }
        if !ready { _ = controlReady(retry, phase: .retry, owner: .farmer, control: .configRetry) }
        let button = try XCTUnwrap(ready ? start : nil, "Installed release Farmer offers Onesa sign-in")
        XCTAssertEqual(button.label, "Sign in", "English UI survives startup and reauthentication")
        checkpoint(.signInControl)
        button.tap()
    }

    @MainActor private func browserConsent() -> XCUIElement? {
        boundary(.consentLookup, .begin)
        defer { boundary(.consentLookup, .returned) }
        // Only query the exact system prompt. Enumerating every alert on a stale
        // background SafariViewService can abort XCTest before authorization.
        // A clean-install acceptance build still carries the SmartFarmer product
        // name while the store display name is Onesa Farmer; accept only these two.
        let prompt = NSPredicate(format: "label MATCHES[c] %@",
            #"^[“"](Smart|Onesa)\s?Farmer[”"]\s+Wants\s+to\s+Use\s+[“"](localhost|127[.]0[.]0[.]1)[”"]\s+to\s+Sign\s+In$"#)
        // A failed snapshot or hit-point query of this prompt is not consent:
        // report no control for this poll and let the bounded caller look again.
        let accept: XCUIElement?? = transient(.consentLookupFailed) {
            for owner in [springboard, app] {
                let title = owner.staticTexts.matching(prompt).firstMatch
                guard title.exists else { continue }
                let cancel = owner.buttons["Cancel"].firstMatch
                let accept = owner.buttons["Continue"].firstMatch
                if cancel.exists && accept.exists && accept.isEnabled && accept.isHittable { return accept }
            }
            return nil
        }
        return accept ?? nil
    }

    @MainActor private func captureConsentFailure() {
        guard let directory = ProcessInfo.processInfo.environment["FARMER_XCUI_EVIDENCE_DIR"] else { return }
        guard let data = transient(.frameCaptureFailed, { XCUIScreen.main.screenshot().image.pngData() }) ?? nil
        else { return }
        let destination = URL(fileURLWithPath: directory).appendingPathComponent("ios-consent-unresolved.png")
        try? data.write(to: destination, options: .atomic)
    }

    @MainActor private func awaitBrowser(captureFailure: Bool = true, purpose: RenderPurpose = .controls,
                                         _ ready: @escaping () -> Bool) -> Bool {
        var lastConsentTap: Date?
        var deliveredConsentTaps = 0
        var failedConsentTaps = 0
        // Apple's consent prompt is acknowledged at most twice, at least five
        // seconds apart. A tap that XCTest itself failed to deliver does not
        // count as an acknowledgement; it may be retried a bounded few times.
        let acknowledgeConsent: (BrowserAction) -> Void = { consent in
            self.renderObserved(.systemConsent)
            if let previous = lastConsentTap, Date().timeIntervalSince(previous) < 5 { return }
            guard deliveredConsentTaps < 2, failedConsentTaps < 3 else { return }
            lastConsentTap = Date()
            self.boundary(.consentTap, .begin)
            if self.transient(.consentTapFailed, { consent.tap() }) == nil {
                failedConsentTaps += 1
            } else {
                deliveredConsentTaps += 1
            }
            self.boundary(.consentTap, .returned)
            self.renderObserved(.consentTapped)
        }
        boundary(.browserReadiness, .begin)
        let visible = waitFor({
            // A SpringBoard consent alert can abort a full-screen XCTest
            // snapshot on a cold simulator. Prefer its exact verified native
            // accessibility controls before asking the compositor for pixels.
            if let accept = self.browserConsent() {
                acknowledgeConsent(.element(accept))
                return false
            }
            // When SpringBoard cannot publish the control, use the observed
            // frame (or an actual browser surface) instead of guessing a tap.
            let screen = self.renderedScreen(purpose: purpose)
            var consent: BrowserAction?
            // Prefer the actual verified operating-system Continue control.
            // A compositor frame can describe a real consent prompt while a
            // coordinate touch on the app window never reaches SpringBoard.
            // Keep the fixed-title accessibility guard; use the recognized
            // frame only when WebKit does not publish the native control.
            if screen?.systemConsentPoint() != nil, let button = self.browserConsent() {
                consent = .element(button)
            } else if let point = screen?.systemConsentPoint() {
                consent = .point(point)
            } else if screen?.hasLoopbackChrome == true {
                self.renderObserved(.browserVisible)
                return true
            } else if let button = self.browserConsent() {
                consent = .element(button)
            }
            if let consent {
                acknowledgeConsent(consent)
                return false
            }
            // Fall back to a visible live browser surface if OCR is unavailable.
            // The caller still has to identify the real issuer or return control.
            return [self.app, self.safari, self.authSheet].contains { owner in
                owner.state == .runningForeground && owner.webViews.firstMatch.exists
            }
        // A cold hosted simulator reached the authorization redirect 129 s
        // after configuration. Allow WebKit to appear after the consent tap
        // without increasing either the tap count or the issuer retry limit.
        }, seconds: 180)
        boundary(.browserReadiness, visible ? .yes : .no)
        guard visible else {
            if captureFailure { captureConsentFailure() }
            return false
        }
        // Host OCR shares a freshly booted runner with the simulator and both
        // fixture APIs; one frame can take tens of seconds. This window only
        // waits for the real issuer before any input, so allow two minutes.
        return observe(.issuerLookup) {
            let reloadsBefore = self.issuerReloads
            let lookup: () -> Bool = {
                if ready() { return true }
                if !self.reloadFailedBrowserLoad() { self.reloadUnavailableIssuer() }
                return false
            }
            // A reload starts the page load again. Give that load up to one
            // more minute, inside the role's XCTest time allowance.
            return waitFor(lookup, seconds: 120)
                || (self.issuerReloads > reloadsBefore && waitFor(lookup, seconds: 60))
                || ready()
        }
    }

    private var issuerReloads = 0
    private var lastIssuerCheck: Date?
    private var lastBrowserLoadCheck: Date?

    // Safari draws its own page when the sheet's request for the issuer gets
    // no answer. In run 48924875842 the authorization page showed "Safari
    // couldn't open the page because the server stopped responding." The
    // fixture saw three TLS resets on Portal's port and no authorization
    // request, so that request never reached Portal. Safari's own Reload
    // repeats that page load; nothing is typed or submitted. It shares the
    // issuer reload limits: twice, at least ten seconds apart. Returns true
    // when Safari's error page was seen.
    @MainActor private func reloadFailedBrowserLoad() -> Bool {
        guard currentCheckpoint == .consent, issuerReloads < 2 else { return false }
        if let previous = lastBrowserLoadCheck, Date().timeIntervalSince(previous) < 10 { return false }
        lastBrowserLoadCheck = Date()
        let failure = NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS %@", "Safari ", "open the page")
        let reloadControl = NSPredicate(format: "identifier == %@ OR label == %@", "ReloadButton", "Reload")
        for owner in browserOwners {
            guard owner.staticTexts.matching(failure).firstMatch.exists else { continue }
            renderObserved(.browserLoadFailed)
            let controlOwner: ControlOwner = owner === authSheet ? .authSheet : owner === safari ? .safari : .farmer
            let reload = owner.buttons.matching(reloadControl).firstMatch
            guard controlReady(reload, phase: .issuer, owner: controlOwner, control: .browserReload) else { return true }
            issuerReloads += 1
            if transient(.issuerReloadFailed, { reload.tap() }) != nil { renderObserved(.issuerReloaded) }
            return true
        }
        return false
    }

    // Portal shows this page when its public account configuration could not
    // be loaded. Its Try again button only repeats those read-only requests
    // for the same pending authorization and never submits credentials.
    // Reload at most twice, at most every ten seconds, from the verified page.
    @MainActor private func reloadUnavailableIssuer() {
        guard currentCheckpoint == .consent, issuerReloads < 2 else { return }
        if let previous = lastIssuerCheck, Date().timeIntervalSince(previous) < 10 { return }
        lastIssuerCheck = Date()
        guard let screen = renderedScreen(), let titleBottom = screen.titleBottom,
              let heading = screen.unique("Onesa Account is"),
              let reason = screen.unique("temporarily unavailable"),
              let retry = screen.unique("Try again"),
              heading.maxY < titleBottom, reason.maxY < heading.minY, retry.maxY < reason.minY,
              screen.unique("Email address") == nil, screen.unique("Password") == nil,
              let point = screen.point(at: CGPoint(x: retry.midX, y: retry.midY)) else { return }
        renderObserved(.issuerUnavailable)
        issuerReloads += 1
        if transient(.issuerReloadFailed, { point.tap() }) != nil { renderObserved(.issuerReloaded) }
    }

    @MainActor private func field(_ label: String, in web: XCUIElement) -> XCUIElement {
        let fields = label == "Password" ? web.secureTextFields : web.textFields
        // WebKit may expose the external HTML label on a neighbouring text
        // node. Only use the unnamed control if its type is unique in the
        // verified issuer form. The MFA page has another text input.
        if web is XCUIApplication {
            let exact = fields.matching(NSPredicate(format: "label == %@", label))
            if exact.count == 1 { return exact.firstMatch }
            if ["Email address", "Password"].contains(label), fields.count == 1 { return fields.firstMatch }
            return exact.firstMatch
        }
        let named = fields[label]
        return named.exists ? named : fields.matching(NSPredicate(format: "label CONTAINS[c] %@", label)).firstMatch
    }

    @MainActor private func keyboardReady(_ acceptedTutorial: inout Bool) -> Bool {
        let owners = browserOwners + [springboard]
        for surface in owners {
            let tutorial = surface.descendants(matching: .any)["UIContinuousPathIntroductionView"].firstMatch
            guard tutorial.exists else { continue }
            let explanation = surface.staticTexts["Speed up your typing by sliding your finger across the letters to compose a word."].firstMatch
            if !acceptedTutorial && explanation.exists {
                let buttons = surface.buttons.matching(NSPredicate(format: "label == %@", "Continue")).allElementsBoundByIndex
                if let button = buttons.first(where: { $0.isHittable && $0.frame.minY >= explanation.frame.maxY &&
                    tutorial.frame.intersects($0.frame) }) {
                    button.tap()
                    acceptedTutorial = true
                }
            }
            return false
        }
        return owners.contains { $0.keyboards.firstMatch.exists }
    }

    @MainActor private func enter(_ value: String, into label: String, in web: XCUIElement) throws {
        var acceptedTutorial = false
        let input = field(label, in: web)
        let editable = waitFor({ input.exists && input.isEnabled && !input.frame.intersection(self.app.frame).isEmpty }, seconds: 15)
        _ = try XCTUnwrap(editable ? true : nil, "Browser input is editable")
        if input.isHittable {
            input.tap()
        } else {
            // The remote view may be backgrounded while the embedded sheet is
            // visible. Tap the real field within the foreground app's display.
            let visible = input.frame.intersection(app.frame)
            let point = CGVector(dx: visible.midX - app.frame.minX, dy: visible.midY - app.frame.minY)
            app.coordinate(withNormalizedOffset: .zero).withOffset(point).tap()
        }
        if !waitFor({ self.keyboardReady(&acceptedTutorial) }, seconds: 6), input.exists && input.isEnabled && input.isHittable {
            // A newly presented WebKit field can appear before its first tap
            // gives the software keyboard focus. This repeat only focuses it.
            let visible = web.frame.intersection(input.frame)
            if web is XCUIApplication {
                input.tap()
            } else if !visible.isEmpty {
                let offset = CGVector(dx: visible.midX - web.frame.minX, dy: visible.midY - web.frame.minY)
                web.coordinate(withNormalizedOffset: .zero).withOffset(offset).tap()
            }
        }
        let ready = waitFor({ self.keyboardReady(&acceptedTutorial) }, seconds: 10)

        // A focused descendant receives real OS typing. Verify privately that
        // the intended field received it before entering another value.
        let typingTarget = web is XCUIApplication ? input : web
        let keyboardTarget = try XCTUnwrap(ready ? typingTarget : nil, "Browser keyboard is ready for input")
        // A bulk XCTest key stream dropped characters in the live WebKit email
        // field. Dispatch each key separately so the remote keyboard completes
        // one event before the next. Never submit or retry a mismatched value.
        // A failed XCTest snapshot can reject one key event. Type only that key
        // again, at most twice per field. The exact readback below still decides
        // before any submit, so a duplicated or missing key is never submitted.
        var keyRetries = 0
        for character in value {
            var typed = transient(.keyTypingFailed) { keyboardTarget.typeText(String(character)) } != nil
            while !typed && keyRetries < 2 {
                keyRetries += 1
                typed = transient(.keyTypingFailed) { keyboardTarget.typeText(String(character)) } != nil
            }
            _ = try XCTUnwrap(typed ? true : nil, "Browser key event was delivered")
        }
        var lastFactorReadback: String?
        let received = waitFor({
            // A failed read-only snapshot is not a value; poll again.
            guard let (elementType, snapshot) = self.transient(.fieldReadbackFailed, {
                () -> (XCUIElement.ElementType, String?) in
                let current = self.field(label, in: web)
                return (current.elementType, current.value as? String)
            }) else { return false }
            if label == "Authenticator or recovery code" { lastFactorReadback = snapshot }
            guard let actual = snapshot else { return false }
            if label == "Password" {
                return elementType == .secureTextField && actual.count == value.count &&
                    actual.allSatisfy { $0 == "•" || $0 == "●" }
            }
            return actual == value
        }, seconds: 5)
        if !received && label == "Authenticator or recovery code" {
            // Classify only the last value from the unchanged equality poll.
            // No new field read, input retry, value, length or hash leaves here.
            print("FARMER_XCUI_INPUT mfa " + MFAInputMismatch.classify(lastFactorReadback, expected: value).rawValue)
        }
        _ = try XCTUnwrap(received ? true : nil, "Named browser input received the fixture value")
    }

    @MainActor private func dismissNativeKeyboard() throws {
        var doneTyping: XCUIElement?
        XCTAssertTrue(waitFor({
            boundary(.keyboardDoneOwners, .begin)
            let owners = browserOwners + [springboard]
            boundary(.keyboardDoneOwners, .returned)
            for surface in owners {
                let done = surface.buttons["Done"].firstMatch
                if observe(.keyboardDoneLookup, owner: boundaryOwner(surface), { done.exists && done.isHittable }) {
                    doneTyping = done; return true
                }
            }
            return false
        }, seconds: 10), "Native browser Done control")
        boundary(.keyboardDoneTap, .begin)
        try XCTUnwrap(doneTyping).tap()
        boundary(.keyboardDoneTap, .returned)
        XCTAssertTrue(waitFor({
            self.boundary(.keyboardAbsentOwners, .begin)
            let owners = self.browserOwners + [self.springboard]
            self.boundary(.keyboardAbsentOwners, .returned)
            return owners.allSatisfy { owner in
                self.observe(.keyboardAbsent, owner: self.boundaryOwner(owner)) { !owner.keyboards.firstMatch.exists }
            }
        }, seconds: 10), "Native keyboard dismissed before form action")
    }

    @MainActor private func portalWeb() -> XCUIElement? {
        // SafariViewService may report background state while its embedded
        // authentication view remains visible inside Farmer. The input helper
        // already uses a foreground-app coordinate when a descendant is not
        // independently hittable, so do not discard that valid browser tree.
        for owner in browserOwners {
            let web = owner.webViews.firstMatch
            guard web.exists else { continue }
            let email = field("Email address", in: web)
            if email.exists && email.isEnabled && !email.frame.intersection(app.frame).isEmpty { return web }
        }
        return nil
    }

    // Verify the whole embedded sheet when the foreground web view lookup
    // misses it. HTML labels can be separate siblings of the input nodes.
    @MainActor private func embeddedIssuer() -> XCUIApplication? {
        for owner in browserOwners {
            guard owner.webViews.count > 0 else { continue }
            let nodes = owner.descendants(matching: .any)
            let cancelButton = owner.buttons["Cancel sign-in"].firstMatch
            let cancelLink = owner.links["Cancel sign-in"].firstMatch
            guard nodes["Sign in to Onesa"].firstMatch.exists,
                  nodes["Remember this browser"].firstMatch.exists,
                  cancelButton.exists || cancelLink.exists else { continue }
            let email = field("Email address", in: owner)
            let password = field("Password", in: owner)
            guard email.exists, password.exists, email.isEnabled, password.isEnabled,
                  !email.frame.intersection(app.frame).isEmpty else { continue }
            return owner
        }
        return nil
    }

    @MainActor private func remember(_ web: XCUIElement) throws {
        let checkbox = web.checkBoxes["Remember this browser"].firstMatch
        let toggle = web.switches["Remember this browser"].firstMatch
        try XCTUnwrap(waitFor({ checkbox.exists || toggle.exists }, seconds: 10) ? true : nil,
                      "Browser remembers this synthetic account")
        let control = checkbox.exists ? checkbox : toggle
        if control.value as? String != "1" { control.tap() }
        try XCTUnwrap(control.value as? String == "1" ? true : nil, "Remember control is checked")
    }

    @MainActor private func submit(_ web: XCUIElement, firstSubmit: Bool = false,
                                   advanced: @escaping () -> Bool = { false }) throws {
        let button = web.buttons["Continue"].firstMatch
        let ready = waitFor({ button.exists && button.isEnabled && button.isHittable }, seconds: 15)
        let control = try XCTUnwrap(ready ? button : nil, "Portal Continue is enabled")
        // Compared in memory only; issuer texts never leave the runner.
        let texts = web.staticTexts.allElementsBoundByIndex.map { $0.label }
        control.tap()
        guard firstSubmit else { return }
        // Run 49537695329 attempt 2: the first issuer submit reached no Portal
        // login response, and the factor field never appeared. While a login
        // runs, Portal disables the form and relabels Continue "Please wait…";
        // any answer shows the factor field, a notice, or leaves the page. So
        // an enabled Continue on the same unchanged form 20 s later means the
        // touch started no request. Press the same control once more, never a
        // second time, and never after a request could have started.
        let unstarted = {
            button.exists && button.isEnabled && button.isHittable && !advanced() &&
                web.staticTexts.allElementsBoundByIndex.map { $0.label } == texts
        }
        if !waitFor({ !unstarted() }, seconds: 20), unstarted() {
            renderObserved(.issuerSubmitRetried)
            button.tap()
        }
    }

    private enum BrowserAction {
        case element(XCUIElement)
        case point(XCUICoordinate)

        @MainActor func tap() {
            switch self {
            case .element(let element): element.tap()
            case .point(let point): point.tap()
            }
        }
    }

    private struct RenderedScreen {
        let rows: [(text: String, box: CGRect)]
        let display: CGRect
        let owners: [XCUIApplication]
        let coldFormReady: Bool

        var words: Set<String> { Set(rows.map { $0.text }) }
        let titleBottom: CGFloat?
        var hasLoopbackChrome: Bool { titleBottom != nil }

        func unique(_ text: String) -> CGRect? {
            let matches = rows.filter { $0.text == text }
            return matches.count == 1 ? matches[0].box : nil
        }

        @MainActor func systemConsentPoint() -> XCUICoordinate? {
            guard let title = unique("systemConsentTitle"),
                  let cancel = unique("Cancel"), let accept = unique("Continue"),
                  title.minY > max(cancel.maxY, accept.maxY),
                  cancel.maxX < accept.minX,
                  abs(cancel.midY - accept.midY) < max(cancel.height, accept.height)
            else { return nil }
            return point(at: CGPoint(x: accept.midX, y: accept.midY))
        }

        // These normalized boxes span the entire captured display and grow upward.
        // XCTest coordinates use points within the owner, which may be an inset
        // authentication sheet. Convert through display space before selecting it.
        @MainActor func point(at normalized: CGPoint) -> XCUICoordinate? {
            guard normalized.x >= 0, normalized.x <= 1, normalized.y >= 0, normalized.y <= 1 else { return nil }
            let target = CGPoint(x: display.minX + normalized.x * display.width,
                                 y: display.minY + (1 - normalized.y) * display.height)
            for owner in owners {
                let bounds = owner.frame
                guard !bounds.isEmpty, !bounds.isInfinite, bounds.contains(target) else { continue }
                return owner.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: target.x - bounds.minX, dy: target.y - bounds.minY))
            }
            return nil
        }
    }

    private enum RenderObservation: String { case systemConsent, consentTapped, browserVisible, frameRequested, frameWritten, requestWriteFailed, responseTimedOut, screenshotUnavailable, displayMismatch, noForegroundOwner, recognitionUnavailable, chromeMissing, landmarksMissing, callbackPage, rememberedAccountPage, ambiguousAction, outsideOwner, actionReady, frameCaptureFailed, consentLookupFailed, consentTapFailed, ownerSnapshotFailed, issuerUnavailable, issuerReloaded, issuerReloadFailed, browserLoadFailed, cancelRevealed, cancelRevealRetried, keyboardDismissRetried, joinTapRetried, forumTapRetried, issuerSubmitRetried, configRetried, keyTypingFailed, fieldReadbackFailed }
    private var renderObservations = Set<RenderObservation>()
    private func renderObserved(_ value: RenderObservation) {
        if renderObservations.insert(value).inserted { print("FARMER_RENDER " + value.rawValue) }
    }

    private enum RenderPurpose: String, Decodable { case controls, coldForm = "cold-form" }

    private struct ControlResponse: Decodable {
        struct Screen: Decodable {
            struct Row: Decodable {
                let text: String
                let box: [CGFloat]
            }
            let width: Int
            let height: Int
            let titleBottom: CGFloat?
            let rows: [Row]
            let coldFormReady: Bool
        }
        let id: String
        let purpose: RenderPurpose
        let screen: Screen?
    }

    @MainActor private func renderedScreen(purpose: RenderPurpose = .controls) -> RenderedScreen? {
        if purpose == .coldForm {
            guard currentCheckpoint == .consent,
                  ["cancel", "member", "admin"].contains(ProcessInfo.processInfo.environment["FARMER_ROLE"] ?? "")
            else { return nil }
        }
        guard let session = ProcessInfo.processInfo.environment["FARMER_OCR_SESSION"],
              let uuid = UUID(uuidString: session) else { return nil }
        guard let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            renderObserved(.requestWriteFailed); return nil
        }
        let directory = cache.appendingPathComponent("farmer-ocr-" + uuid.uuidString, isDirectory: true)
        let request = UUID().uuidString
        let frame = directory.appendingPathComponent(request + ".png")
        defer { try? FileManager.default.removeItem(at: frame) }
        // Capture through the XCTest session that owns the foreground browser.
        // The host recognizes this exact image and never starts a second display reader.
        renderObserved(.frameRequested)
        guard let png = transient(.frameCaptureFailed, { XCUIScreen.main.screenshot().pngRepresentation }),
              !png.isEmpty else { renderObserved(.screenshotUnavailable); return nil }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                     attributes: [.posixPermissions: 0o700])
            try png.write(to: frame, options: .atomic)
            renderObserved(.frameWritten)
            let observation = purpose == .coldForm ? "cold-form " + request : request
            try observation.write(to: directory.appendingPathComponent("request"), atomically: true, encoding: .utf8)
            // xcodebuild output stays private on the Mac. The observer validates
            // this directory inside the booted device; published receipts exclude it.
            print("FARMER_PRIVATE_OCR_DIRECTORY " + directory.path)
        } catch { renderObserved(.requestWriteFailed); return nil }
        var screen: ControlResponse.Screen?
        let received = waitFor({
            guard let data = try? Data(contentsOf: directory.appendingPathComponent("response.json")),
                  let response = try? JSONDecoder().decode(ControlResponse.self, from: data),
                  response.id == request, response.purpose == purpose else { return false }
            screen = response.screen
            return true
        }, seconds: 75)
        guard received else { renderObserved(.responseTimedOut); return nil }
        guard let screen else { renderObserved(.recognitionUnavailable); return nil }
        // Cancellation does not receive credentials. Retain one verified
        // pre-input screen using the same pixels that produced its landmarks.
        let labels = Set(screen.rows.map { $0.text })
        if currentCheckpoint == .consent, !retainedCancelFrame,
           ProcessInfo.processInfo.environment["FARMER_ROLE"] == "cancel",
           labels.contains("systemConsentTitle") ||
            (screen.titleBottom != nil && labels.contains("Sign in to Onesa") &&
             (labels.contains("Cancel sign-in") || screen.coldFormReady)),
           let base = ProcessInfo.processInfo.environment["FARMER_XCUI_EVIDENCE_DIR"] {
            let destination = URL(fileURLWithPath: base).appendingPathComponent("ios-cancel-live-consent.png")
            if (try? png.write(to: destination, options: .atomic)) != nil { retainedCancelFrame = true }
        }
        // The simulator may still render Farmer underneath the opening
        // authentication sheet. That frame has no browser action, and taking
        // accessibility snapshots of transitioning processes can abort XCTest.
        let hasSystemPrompt = labels.contains("systemConsentTitle") || labels.contains("Save Password?")
        guard screen.titleBottom != nil || hasSystemPrompt else {
            renderObserved(.landmarksMissing)
            return nil
        }
        let browserCandidates = [app, authSheet, safari]
        let candidates = hasSystemPrompt ? [springboard] + browserCandidates : browserCandidates
        let pixels = CGSize(width: screen.width, height: screen.height)
        // A failed owner state or frame snapshot leaves this frame unmatched.
        let located: (owners: [XCUIApplication], display: CGRect?)? = transient(.ownerSnapshotFailed) {
            let owners = candidates.filter { $0.state == .runningForeground }
            let display = owners.lazy.map({ $0.frame }).first(where: { frame in
                guard frame.origin == .zero, !frame.isEmpty, !frame.isInfinite else { return false }
                let scale = (pixels.width / frame.width).rounded()
                return scale >= 1 && abs(pixels.width - scale * frame.width) <= 1 &&
                    abs(pixels.height - scale * frame.height) <= 1
            })
            return (owners, display)
        }
        guard let located else { return nil }
        let owners = located.owners
        guard !owners.isEmpty else { renderObserved(.noForegroundOwner); return nil }
        guard let display = located.display else { renderObserved(.displayMismatch); return nil }
        let rows = screen.rows.compactMap { row -> (String, CGRect)? in
            let box = row.box
            guard box.count == 4, box.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1 }),
                  box[2] > 0, box[3] > 0, box[0] + box[2] <= 1.000001,
                  box[1] + box[3] <= 1.000001 else { return nil }
            return (row.text, CGRect(x: box[0], y: box[1], width: box[2], height: box[3]))
        }
        return RenderedScreen(rows: rows, display: display, owners: owners,
                              coldFormReady: screen.coldFormReady && rows.count == screen.rows.count,
                              titleBottom: screen.titleBottom)
    }

    @MainActor private func renderedColdFormReady() -> Bool {
        guard currentCheckpoint == .consent,
              ["member", "admin"].contains(ProcessInfo.processInfo.environment["FARMER_ROLE"] ?? ""),
              let screen = renderedScreen(purpose: .coldForm), screen.coldFormReady,
              screen.unique("Sign in to Onesa") != nil, screen.unique("Email address") != nil,
              screen.unique("Remember this browser") != nil else { return false }
        // The observer proves ordered public form geometry on this exact frame.
        // Recheck its landmark points against the live owners; readiness never taps.
        let landmarks: Set<String> = ["Sign in to Onesa", "Email address", "Password",
                                      "Remember this browser", "Email and password"]
        let controls = screen.rows.filter { landmarks.contains($0.text) }
        return controls.contains(where: { $0.text == "Password" }) && controls.allSatisfy {
            screen.point(at: CGPoint(x: $0.box.midX, y: $0.box.midY)) != nil
        }
    }

    // Embedded WebKit can render the issuer without publishing its DOM nodes
    // to XCTest. Recognized controls must belong to the verified visible page.
    @MainActor private func renderedAction(labels: Set<String>, landmarks: Set<String>,
                                          onPasswordSheet: ((XCUICoordinate) -> Void)? = nil) -> BrowserAction? {
        guard let screen = renderedScreen() else { return nil }
        return renderedAction(in: screen, labels: labels, landmarks: landmarks, onPasswordSheet: onPasswordSheet)
    }

    @MainActor private func renderedAction(in screen: RenderedScreen, labels: Set<String>, landmarks: Set<String>,
                                           onPasswordSheet: ((XCUICoordinate) -> Void)? = nil) -> BrowserAction? {
        if screen.words.contains("Save Password?"), screen.words.contains("Save") {
            if let decline = screen.unique("Not Now"),
               let point = screen.point(at: CGPoint(x: decline.midX, y: decline.midY)) {
                onPasswordSheet?(point)
            }
            return nil
        }
        guard let titleBottom = screen.titleBottom, titleBottom.isFinite,
              (0...1).contains(titleBottom) else { renderObserved(.chromeMissing); return nil }
        guard landmarks.isSubset(of: screen.words) else { renderObserved(.landmarksMissing); return nil }
        let targets = screen.rows.filter { labels.contains($0.text) && $0.box.maxY < titleBottom }
        guard targets.count == 1, let box = targets.first?.box else { renderObserved(.ambiguousAction); return nil }
        if landmarks == ["Onesa Farmer"], !screen.rows.contains(where: {
            $0.text == "Onesa Farmer" && $0.box.minY > box.maxY
        }) { renderObserved(.landmarksMissing); return nil }
        guard let point = screen.point(at: CGPoint(x: box.midX, y: box.midY)) else { renderObserved(.outsideOwner); return nil }
        renderObserved(.actionReady)
        return .point(point)
    }

    // The hosted ASWebAuthenticationSession can render the real form without
    // exposing its HTML inputs to XCTest. Portal nests every input inside its
    // visible HTML label. Tapping the label focuses that real input or toggles
    // the real checkbox. The synthetic credentials only enter the native keyboard.
    @MainActor private func renderedFormAction(_ label: String) -> BrowserAction? {
        // Each step has another form landmark in addition to the browser origin.
        let landmarks: Set<String> = label == "Authenticator or recovery code"
            ? ["Password", "Remember this browser"] : ["Email address", "Password"]
        return renderedAction(labels: [label], landmarks: landmarks)
    }

    @MainActor private func tapRenderedForm(_ label: String) throws {
        var action: BrowserAction?
        let ready = waitFor({
            action = self.renderedFormAction(label)
            return action != nil
        }, seconds: 15)
        try XCTUnwrap(ready ? action : nil, "Unique visible control in the loopback issuer form").tap()
    }

    @MainActor private func enterRendered(_ value: String, into label: String) throws {
        try tapRenderedForm(label)
        var acceptedTutorial = false
        let ready = waitFor({ self.keyboardReady(&acceptedTutorial) }, seconds: 10)
        try XCTUnwrap(ready ? true : nil, "System keyboard opened for the selected issuer input")
        let owner = try XCTUnwrap(browserOwners.first(where: { $0.keyboards.firstMatch.exists })
            ?? browserOwners.first(where: { $0.state == .runningForeground }),
            "System keyboard has an issuer owner")
        for character in value { owner.typeText(String(character)) }
        try dismissNativeKeyboard()
        // Check the exact email within its own field before typing a password.
        // Password and recovery values stay private. The real issuer validates
        // both and the external receipt check requires the exact role sequence.
        if label == "Email address" {
            let correct = waitFor({
                guard let screen = self.renderedScreen(), screen.hasLoopbackChrome,
                      let email = screen.unique("Email address"), let password = screen.unique("Password")
                else { return false }
                return screen.rows.contains { row in
                    row.text == "fixtureEmail" && row.box.midY < email.minY && row.box.midY > password.maxY
                }
            }, seconds: 8)
            try XCTUnwrap(correct ? true : nil, "Issuer email input received the synthetic account")
        }
    }

    @MainActor private func signInWithRenderedForm(email: String, password: String,
                                                   adminFactor: String?) throws {
        checkpoint(.email)
        try enterRendered(email, into: "Email address")
        checkpoint(.password)
        try enterRendered(password, into: "Password")
        checkpoint(.remember)
        try tapRenderedForm("Remember this browser")
        checkpoint(.firstSubmit)
        try tapRenderedForm("Continue")
        if let code = adminFactor {
            checkpoint(.mfa)
            try enterRendered(code, into: "Authenticator or recovery code")
            checkpoint(.secondSubmit)
            try tapRenderedForm("Continue")
        }
    }

    @MainActor private func tapVisiblePasswordDecline(in owner: XCUIApplication) -> Bool {
        let notice = owner.staticTexts["Securely store your password so it’s filled automatically the next time you need it."].firstMatch
        let decline = owner.buttons["Not Now"].firstMatch
        guard app.state == .runningForeground, notice.exists, decline.exists, decline.isEnabled else { return false }
        let screen = app.frame
        let frame = decline.frame
        // Apple's remote AutoFill alert can report a hittable button with an
        // invalid activation point. Touch the exact control's live frame.
        guard !frame.isEmpty, frame.intersection(screen) == frame,
              notice.frame.intersects(screen) else { return false }
        let point = CGVector(dx: frame.midX - screen.minX, dy: frame.midY - screen.minY)
        app.coordinate(withNormalizedOffset: .zero).withOffset(point).tap()
        return true
    }

    @MainActor private func returnLink(checkPasswordSheet: Bool = true) -> XCUIElement? {
        let names = NSPredicate(format: "label IN %@", ["Dzokera muOnesa Farmer", "Buyela ku-Onesa Farmer", "Return to Onesa Farmer"])
        for owner in browserOwners + [springboard] {
            if checkPasswordSheet && tapVisiblePasswordDecline(in: owner) { return nil }
            // SafariViewService can expose the real callback link beneath a
            // secondary web view or directly in its embedded accessibility
            // hierarchy. Requiring the first web view to own it produced a
            // false-negative after the issuer had served the callback page.
            // Still require the exact localized link and an actual user tap.
            let link = owner.links.matching(names).firstMatch
            if link.exists && link.isHittable { return link }
        }
        return nil
    }

    @MainActor private func callbackAction(issuerOwner: XCUIApplication? = nil, checkPasswordSheet: Bool = true,
                                           onPasswordSheet: ((XCUICoordinate) -> Void)? = nil) -> BrowserAction? {
        if let link = returnLink(checkPasswordSheet: checkPasswordSheet) { return .element(link) }
        if let owner = issuerOwner {
            let names = NSPredicate(format: "label IN %@", ["Dzokera muOnesa Farmer", "Buyela ku-Onesa Farmer", "Return to Onesa Farmer"])
            let links = owner.links.matching(names)
            if links.count == 1, links.firstMatch.isHittable { return .element(links.firstMatch) }
        }
        return renderedAction(labels: ["Dzokera muOnesa Farmer", "Buyela ku-Onesa Farmer", "Return to Onesa Farmer"],
                              landmarks: ["Onesa Farmer"], onPasswordSheet: checkPasswordSheet ? onPasswordSheet : nil)
    }

    // Fixed facts only, recorded when no signed-in Farmer screen appeared after
    // the return link. Runs 49252418920 and 49537695329 reached the callback
    // page without a session exchange and left no screen evidence. The error
    // notice is compared in memory with Farmer's English catalogue; only its
    // category leaves the runner, never a label, URL, input or field value.
    @MainActor private func recordCallbackOutcome() {
        let notice = app.descendants(matching: .any)["auth-error"].firstMatch
        let signIn = app.descendants(matching: .any)["auth-onesa"].firstMatch
        var error = "auth-error-absent"
        if notice.exists {
            let text = notice.label.isEmpty ? notice.staticTexts.firstMatch.label : notice.label
            let known = [
                "Onesa sign-in was cancelled. You can try again.": "cancelled",
                "Sign-in is temporarily unavailable.": "unavailable",
                "Onesa did not grant access to Onesa Farmer.": "denied",
                "Sign in again to continue.": "unauthorized",
                "Could not connect to the server. Your saved records are still on this device.": "network",
                "The action could not be completed. Check your entries and connection.": "request",
            ]
            error = "auth-error-" + (known[text] ?? "other")
        }
        let facts = [
            app.state == .runningForeground ? "farmer-foreground" : "farmer-background",
            browserOwners.contains { $0.state == .runningForeground } ? "browser-foreground" : "browser-background",
            returnLink(checkPasswordSheet: false) != nil ? "return-link-visible" : "return-link-absent",
            signIn.exists ? (signIn.isEnabled ? "sign-in-enabled" : "sign-in-disabled") : "sign-in-absent",
            app.descendants(matching: .any)["workspace-language"].firstMatch.exists ? "workspace-present" : "workspace-absent",
            error,
        ]
        for fact in facts { print("FARMER_XCUI_CALLBACK " + fact) }
    }

    @MainActor private func returnToFarmer(issuerOwner: XCUIApplication? = nil, afterCancellation: Bool = false) throws {
        checkpoint(.returnLink)
        var action: BrowserAction?
        var declinedPasswordSheet = false
        // The OCR observer permits two 20-second segmentation passes per
        // compositor frame. A 40-second return-link deadline therefore allows
        // only one worst-case frame and can fail although the real callback
        // page has already loaded. Permit a second observation, without
        // resubmitting credentials or fabricating the browser return link.
        let found = waitFor({
            action = self.callbackAction(issuerOwner: issuerOwner, checkPasswordSheet: !afterCancellation) { point in
                if !declinedPasswordSheet { declinedPasswordSheet = true; point.tap() }
            }
            return action != nil
        }, seconds: afterCancellation ? 100 : 85)
        try XCTUnwrap(found ? action : nil, "Real browser return link").tap()
    }

    @MainActor private func rememberedSessionActions(_ email: String) -> (callback: BrowserAction?, account: BrowserAction?) {
        if let link = returnLink() { return (.element(link), nil) }
        for owner in browserOwners {
            let button = owner.buttons["Continue as " + email].firstMatch
            if button.exists && button.isEnabled && button.isHittable { return (nil, .element(button)) }
        }
        // The issuer can redirect between observations. Evaluate both permitted
        // outcomes against one fresh frame: a callback captured by a second
        // account-only observation must not be discarded as the wrong page.
        // Each OCR observation has its own bound; keep one observation per poll.
        guard let screen = renderedScreen() else { return (nil, nil) }
        let callbackLabels: Set<String> = ["Dzokera muOnesa Farmer", "Buyela ku-Onesa Farmer", "Return to Onesa Farmer"]
        if screen.hasLoopbackChrome, screen.words.contains("Onesa Farmer"),
           !screen.words.isDisjoint(with: callbackLabels) { renderObserved(.callbackPage) }
        if let callback = renderedAction(in: screen, labels: callbackLabels, landmarks: ["Onesa Farmer"]) {
            return (callback, nil)
        }
        // The observer emits this fixed label only for the full expected account button.
        if screen.hasLoopbackChrome, screen.words.contains("Sign in to Onesa"),
           screen.words.contains("rememberedAccount") { renderObserved(.rememberedAccountPage) }
        return (nil, renderedAction(in: screen, labels: ["rememberedAccount"], landmarks: ["Sign in to Onesa"]))
    }

    // A real iOS Safari browser-toolbar overlay can obscure the issuer's
    // genuine Cancel sign-in button at the bottom of the scrollable page.
    // One verified gesture may expose it, but never submits credentials,
    // fabricates a callback, or relaxes the denied-session assertions.
    // Run 48962011995 published the obscured control for two minutes with no
    // movement: the fixed start point at 73% of the display lay on the
    // Password field of the current form, and nothing recorded whether the
    // drag ran. Press the static page heading instead, record the drag, and
    // repeat it once only while the obscured control has not moved at all.
    @MainActor private func revealObscuredCancel(_ element: XCUIElement, owner: XCUIApplication) {
        guard currentCheckpoint == .consent,
              ProcessInfo.processInfo.environment["FARMER_ROLE"] == "cancel",
              element.exists, element.isEnabled,
              !element.isHittable else { return }
        let display = app.state == .runningForeground ? app : owner
        guard display.state == .runningForeground else { return }
        let frame = element.frame, bounds = display.frame
        guard !frame.isEmpty, !frame.isInfinite, bounds.contains(frame),
              frame.minY > bounds.minY + bounds.height * 0.75 else { return }
        let firstReveal = !cancelRevealAttempted
        let settled = cancelRevealAt.map { Date().timeIntervalSince($0) >= 5 } ?? false
        guard firstReveal || (!cancelRevealRetried && settled && cancelRevealFrame == frame) else { return }
        let title = owner.descendants(matching: .any)["Sign in to Onesa"].firstMatch
        let remember = owner.descendants(matching: .any)["Remember this browser"].firstMatch
        let page = owner.webViews.firstMatch
        guard title.exists, remember.exists, page.exists else { return }
        // The heading is static text, never a field, button or link. Drag it
        // to just under the browser's own title bar, by at least 8% of the
        // display, so the page moves further than the toolbar is tall.
        let heading = title.frame, web = page.frame
        guard !heading.isEmpty, !heading.isInfinite, bounds.contains(heading),
              !web.isEmpty, !web.isInfinite, web.minY >= bounds.minY,
              heading.midY - web.minY >= bounds.height * 0.08 else { return }
        cancelRevealAt = Date()
        if firstReveal {
            cancelRevealAttempted = true
            cancelRevealFrame = frame
            renderObserved(.cancelRevealed)
        } else {
            cancelRevealRetried = true
            renderObserved(.cancelRevealRetried)
        }
        let corner = display.coordinate(withNormalizedOffset: .zero)
        let start = corner.withOffset(CGVector(dx: heading.midX - bounds.minX, dy: heading.midY - bounds.minY))
        let finish = corner.withOffset(CGVector(dx: heading.midX - bounds.minX, dy: web.minY + 24 - bounds.minY))
        start.press(forDuration: 0.15, thenDragTo: finish)
    }

    @MainActor private func portalCancel() -> BrowserAction? {
        boundary(.cancelLookup, .begin)
        defer { boundary(.cancelLookup, .returned) }
        // The localized issuer is real WebKit UI, not a synthetic callback.
        // XCUITest may expose it under SafariViewService or the foreground app.
        // The embedded issuer's Cancel button is exposed by foreground Farmer.
        // Query it before a background Safari service whose snapshot can lag.
        let runningOwners = browserOwners
        let owners = runningOwners.filter { $0 === app } + runningOwners.filter { $0 !== app }
        for owner in owners {
            let ownerName: ControlOwner = owner === app ? .farmer : owner === safari ? .safari : .authSheet
            let name = "Cancel sign-in"
            let label = NSPredicate(format: "label == %@ OR identifier == %@", name, name)
            let candidates: [(XCUIElementQuery, FixtureControl)] = [
                (owner.buttons.matching(label), .cancelButton), (owner.links.matching(label), .cancelLink)
            ]
            for (query, kind) in candidates {
                let element = query.firstMatch
                let hittable = controlReady(element, phase: .cancel, owner: ownerName, control: kind)
                guard query.count == 1, element.exists, element.isEnabled else { continue }
                if !hittable {
                    revealObscuredCancel(element, owner: owner)
                    continue
                }
                // The remote WebKit button can be hittable while element.tap()
                // fails resolving its activation point. Tap its verified live
                // bounds through the foreground window, as for WebKit fields.
                let display = app.state == .runningForeground ? app : owner
                let frame = element.frame
                let bounds = display.frame
                guard display.state == .runningForeground, !frame.isEmpty,
                      !frame.isInfinite, bounds.contains(frame) else { continue }
                let offset = CGVector(dx: frame.midX - bounds.minX, dy: frame.midY - bounds.minY)
                renderObserved(.actionReady)
                return .point(display.coordinate(withNormalizedOffset: .zero).withOffset(offset))
            }
        }
        return nil
    }

    @MainActor private func renderedCancel() -> BrowserAction? {
        boundary(.renderedCancelLookup, .begin)
        defer { boundary(.renderedCancelLookup, .returned) }
        // Before the sole reveal, the verified blank form is enough to observe
        // the obstruction. After scrolling, demand a fresh ordinary controls
        // observation and the actual Cancel action; readiness never cancels.
        let purpose: RenderPurpose = cancelRevealAttempted ? .controls : .coldForm
        guard let screen = renderedScreen(purpose: purpose) else { return nil }
        if let action = renderedAction(in: screen, labels: ["Cancel sign-in"],
                                       landmarks: ["Sign in to Onesa", "Remember this browser"]) {
            return action
        }
        // WebKit can ignore that drag on a busy simulator. Repeat it once only
        // when a fresh frame shows the same unscrolled pre-input form, with the
        // title exactly where it was and still no Cancel; it never cancels.
        if cancelRevealAttempted, !cancelRevealRetried, let origin = cancelRevealTitle,
           currentCheckpoint == .consent, ProcessInfo.processInfo.environment["FARMER_ROLE"] == "cancel",
           screen.hasLoopbackChrome, screen.coldFormReady, !screen.words.contains("Cancel sign-in"),
           let title = screen.unique("Sign in to Onesa"), abs(title.minY - origin.minY) < 0.004,
           abs(title.minX - origin.minX) < 0.004,
           let password = screen.unique("Password"), let remember = screen.unique("Remember this browser"),
           password.minY > remember.maxY {
            let startY = (password.minY + remember.maxY) / 2
            let finishY = min(startY + 0.34, title.minY - 0.04)
            guard finishY - startY >= 0.2,
                  let start = screen.point(at: CGPoint(x: 0.52, y: startY)),
                  let finish = screen.point(at: CGPoint(x: 0.52, y: finishY)) else { return nil }
            cancelRevealRetried = true
            renderObserved(.cancelRevealRetried)
            start.press(forDuration: 0.15, thenDragTo: finish)
            return nil
        }
        // The retained public cold form puts Remember near the lower edge and
        // Cancel below the viewport. WebKit can render that exact form without
        // exposing any Cancel AX node, so the AX-only reveal cannot run. Scroll
        // once only from the verified pre-input form, then require a new frame
        // with the real unique Cancel action. A scroll is never a successful
        // cancellation and cannot replace the denied callback/session checks.
        guard currentCheckpoint == .consent,
              ProcessInfo.processInfo.environment["FARMER_ROLE"] == "cancel",
              !cancelRevealAttempted, screen.hasLoopbackChrome, screen.coldFormReady,
              !screen.words.contains("Cancel sign-in"),
              let title = screen.unique("Sign in to Onesa"),
              let email = screen.unique("Email address"),
              let password = screen.unique("Password"),
              let remember = screen.unique("Remember this browser"),
              remember.midY > 0.05, remember.midY < 0.25,
              title.minY > email.maxY, email.minY > password.maxY,
              password.minY > remember.maxY else { return nil }
        let startY = (password.minY + remember.maxY) / 2
        let finishY = min(startY + 0.34, title.minY - 0.04)
        guard finishY - startY >= 0.2,
              let start = screen.point(at: CGPoint(x: 0.52, y: startY)),
              let finish = screen.point(at: CGPoint(x: 0.52, y: finishY)) else { return nil }
        cancelRevealAttempted = true
        cancelRevealTitle = title
        start.press(forDuration: 0.15, thenDragTo: finish)
        return nil
    }

    @MainActor func testCancelPortal() throws {
        continueAfterFailure = false
        checkpoint(.fixture)
        checkpoint(.signedOut)
        try startOnesaSignIn()
        checkpoint(.consent)
        var cancel: BrowserAction?
        let visible = awaitBrowser(purpose: .coldForm) {
            cancel = self.portalCancel() ?? self.renderedCancel()
            return cancel != nil
        }
        try XCTUnwrap(visible ? cancel : nil, "Actual issuer offers cancel sign-in").tap()
        // A real denied issuer callback must return through the operating-system
        // browser link. Merely observing an HTTP 200 is not sufficient.
        try returnToFarmer(afterCancellation: true)
        let denied = NSPredicate(format: "label IN %@", [
            "Onesa did not grant access to Onesa Farmer.",
            "Onesa haina kupa mvumo yekupinda muOnesa Farmer.",
            "I-Onesa kayinikanga imvumo yokungena ku-Onesa Farmer."
        ])
        let error = app.staticTexts.matching(denied).firstMatch
        let signIn = app.descendants(matching: .any)["auth-onesa"].firstMatch
        XCTAssertTrue(waitFor({
            self.app.state == .runningForeground && error.exists && signIn.exists && signIn.isEnabled
        }, seconds: 45), "Denied issuer callback restores signed-out Farmer with a visible error")
        XCTAssertFalse(app.descendants(matching: .any)["tab-forum"].firstMatch.exists,
                       "Cancelled sign-in must not create an authenticated farm session")
        checkpoint(.completed)
    }

    @MainActor func testColdPortal() throws {
        continueAfterFailure = false
        checkpoint(.fixture)
        let env = ProcessInfo.processInfo.environment
        let role = try XCTUnwrap(env["FARMER_ROLE"], "Known synthetic role")
        XCTAssertTrue(["member", "admin"].contains(role), "Known synthetic role")
        // App setup is part of this one XCTest session, before the timed
        // authorization request. No second UI driver may remain attached.
        checkpoint(.signedOut)
        try startOnesaSignIn()
        checkpoint(.consent)
        var surface: XCUIElement?
        let visible = awaitBrowser(purpose: .coldForm) {
            surface = self.portalWeb() ?? self.embeddedIssuer()
            return surface != nil || self.renderedColdFormReady()
        }
        try XCTUnwrap(visible ? true : nil, "System browser owns the issuer form")
        let email = try XCTUnwrap(env["FARMER_EMAIL"], "Synthetic email exists")
        let password = try XCTUnwrap(env["FARMER_PASSWORD"], "Synthetic password exists")
        if let web = surface {
            checkpoint(.email)
            try enter(email, into: "Email address", in: web)
            try dismissNativeKeyboard()
            checkpoint(.password)
            try enter(password, into: "Password", in: web)
            try dismissNativeKeyboard()
            checkpoint(.remember)
            try remember(web)
            checkpoint(.firstSubmit)
            try submit(web, firstSubmit: true) { self.field("Authenticator or recovery code", in: web).exists }
            if role == "admin" {
                checkpoint(.mfa)
                let code = field("Authenticator or recovery code", in: web)
                try XCTUnwrap(code.waitForExistence(timeout: 20) ? true : nil, "Issuer requested an administrator factor")
                try enter(try XCTUnwrap(env["FARMER_MFA"], "Synthetic factor exists"),
                          into: "Authenticator or recovery code", in: web)
                try dismissNativeKeyboard()
                checkpoint(.secondSubmit)
                try submit(web)
            }
        } else {
            let code = role == "admin" ? try XCTUnwrap(env["FARMER_MFA"], "Synthetic factor exists") : nil
            try signInWithRenderedForm(email: email, password: password, adminFactor: code)
        }
        try returnToFarmer(issuerOwner: surface as? XCUIApplication)
        checkpoint(.nativeInvitation)
        let invitation = app.descendants(matching: .any)["first-farm-invitation"].firstMatch
        let workspace = app.descendants(matching: .any)["workspace-language"].firstMatch
        let invitationVisible = {
            self.observe(.invitationVisible, owner: .farmer) { self.app.state == .runningForeground && invitation.exists }
        }
        // After the return-link tap the auth sheet hands the callback to the app,
        // which then exchanges the code once in a request its client bounds at
        // 20 s (src/api.ts). The handoff itself has no app bound: a hosted Mac
        // finished the exchange 36 s after the tap (run 48796433651), after a
        // 25 s wait had already failed the journey. Wait up to 75 s for the
        // signed-in result. This only observes; nothing is replayed.
        _ = waitFor({
            invitationVisible() || self.observe(.unjoinedWorkspace, owner: .farmer) { workspace.exists }
        }, seconds: 75)
        if !waitFor(invitationVisible, seconds: 25) {
            recordCallbackOutcome()
            // Only retry membership discovery in the signed-in, unjoined workspace.
            // Never replay sign-in, token exchange, or farm invitation acceptance.
            XCTAssertEqual(app.state, .runningForeground, "Callback did not return to Farmer")
            XCTAssertTrue(observe(.unjoinedWorkspace, owner: .farmer) { workspace.exists }, "The signed-in workspace did not open")
            XCTAssertFalse(observe(.unjoinedForum, owner: .farmer) { app.descendants(matching: .any)["tab-forum"].firstMatch.exists },
                           "The fixture already belongs to a farm")
            let sync = app.buttons["workspace-sync"].firstMatch
            XCTAssertTrue(waitFor({
                invitationVisible() || self.observe(.membershipSyncReady, owner: .farmer) { sync.exists && sync.isEnabled && sync.isHittable }
            }, seconds: 10),
                          "Membership loading did not finish or offer Sync")
            if !invitationVisible() {
                boundary(.membershipSync, .begin, owner: .farmer)
                sync.tap()
                boundary(.membershipSync, .returned, owner: .farmer)
            }
            XCTAssertTrue(waitFor(invitationVisible, seconds: 25),
                          "The first-farm invitation did not appear after membership discovery")
        }
        // Keep the XCTest session that observed the native callback. Starting
        // a second runner here used to lose the visible invitation mid-handoff.
        checkpoint(.joinFarm)
        let forum = app.descendants(matching: .any)["tab-forum"].firstMatch
        XCTAssertFalse(observe(.unjoinedForum, owner: .farmer) { forum.exists }, "Uninvited account has no workspace")
        let expectedInvitation = try XCTUnwrap(env["FARMER_INVITE"])
        boundary(.invitationEntry, .begin, owner: .farmer)
        invitation.tap()
        invitation.typeText(expectedInvitation)
        boundary(.invitationEntry, .returned, owner: .farmer)
        // The secure native keyboard covers the Join control. Use Farmer's
        // visible dismissal action before scrolling; a full-screen swipe can
        // otherwise start over the keyboard and never reach the ScrollView.
        if observe(.keyboardPresent, owner: .farmer, { app.keyboards.firstMatch.exists }) {
            let dismiss = app.descendants(matching: .any)["keyboard-dismiss"].firstMatch
            let control = try XCTUnwrap(waitFor({
                self.observe(.keyboardDoneLookup, owner: .farmer) { dismiss.exists && dismiss.isHittable }
            }, seconds: 10) ? dismiss : nil, "Native invitation keyboard dismissal is available")
            boundary(.keyboardDoneTap, .begin, owner: .farmer)
            control.tap()
            boundary(.keyboardDoneTap, .returned, owner: .farmer)
            let keyboardAbsent = {
                self.observe(.keyboardAbsent, owner: .farmer) { !self.app.keyboards.firstMatch.exists }
            }
            // Dismissing the keyboard changes no input. If the system cancelled
            // that touch, press Farmer's same visible Done control once more.
            if !waitFor(keyboardAbsent, seconds: 10), dismiss.exists, dismiss.isHittable {
                renderObserved(.keyboardDismissRetried)
                dismiss.tap()
            }
            XCTAssertTrue(waitFor(keyboardAbsent, seconds: 10),
                          "Native invitation keyboard dismissed before joining")
        }
        // Secure fields normally expose bullets. This verifies masked length,
        // not token equality; the isolated server compares the submitted token.
        // Never put either private value in an XCTest assertion or attachment.
        boundary(.invitationReadback, .begin, owner: .farmer)
        let readback = InvitationReadback.classify(invitation.value as? String, expected: expectedInvitation)
        print("FARMER_XCUI_INPUT invitation " + readback.rawValue)
        let received = readback == .exact || readback == .maskedLength
        boundary(.invitationReadback, received ? .yes : .no, owner: .farmer)
        // Masking or missing accessibility values must not prevent observing
        // the actual request; all existing Join/workspace assertions still run.
        let join = app.descendants(matching: .any)["first-farm-join"].firstMatch
        if !observe(.joinHittable, owner: .farmer, { join.isHittable }) { app.scrollViews.firstMatch.swipeUp() }
        _ = try XCTUnwrap(waitFor({
            self.observe(.joinReady, owner: .farmer) { join.exists && join.isEnabled && join.isHittable }
        }) ? true : nil, "Invitation can be submitted")
        // The keyboard has just left and the padding view is still animating.
        // Let the Join frame stand still (read-only, bounded) before touching it.
        var joinFrame = join.frame
        _ = waitFor({
            let frame = join.frame
            defer { joinFrame = frame }
            return frame == joinFrame
        }, seconds: 5)
        boundary(.joinTap, .begin, owner: .farmer)
        join.tap()
        boundary(.joinTap, .returned, owner: .farmer)
        let farmName = try XCTUnwrap(env["FARMER_FARM"])
        let farm = app.staticTexts[farmName].firstMatch
        // Run 49080830078 (PR #126): the system cancelled the Join touch. The app
        // logged the press start and a touch cancellation, never a press, so no
        // request was started and the control stayed enabled and idle. A started
        // request disables the control while it runs, an accepted one clears the
        // invitation and disables it, and a failed one shows the workspace error.
        // Only when the control is still enabled, idle, without any error and
        // without the farm 15 s after the tap was nothing requested: press the
        // same visible control once more. This can never send a second accept.
        let workspaceError = app.descendants(matching: .any)["workspace-error"].firstMatch
        let joinIdle = { join.exists && join.isEnabled && join.isHittable && !farm.exists && !workspaceError.exists }
        if !waitFor({ !joinIdle() }, seconds: 15), joinIdle() {
            renderObserved(.joinTapRetried)
            boundary(.joinTap, .begin, owner: .farmer)
            join.tap()
            boundary(.joinTap, .returned, owner: .farmer)
        }
        checkpoint(.farmWorkspace)
        // A fresh administrator account joins while the initial encrypted
        // local farm workspace is still populating. Require the actual named
        // farm and actionable Forum control; do not replay invitation or grant.
        // Keep individual assertions so an absent farm is distinguishable from
        // a still-mounting tab on the slowest clean macOS simulator.
        // On a stalled hosted simulator the accepted join can take minutes to
        // reach the app. Wait longer, read-only; if the farm never appears,
        // record only whether the Join control is still shown.
        let farmVisible = waitFor({ self.observe(.namedFarm, owner: .farmer) { farm.exists } }, seconds: 180)
        if !farmVisible { _ = observe(.joinPending, owner: .farmer) { join.exists } }
        XCTAssertTrue(farmVisible, "Joined farm becomes visible")
        XCTAssertTrue(waitFor({ self.observe(.forumReady, owner: .farmer) { forum.exists && forum.isHittable } }, seconds: 45), "Forum becomes actionable")
        boundary(.englishWorkspace, .begin, owner: .farmer)
        assertEnglishWorkspace()
        boundary(.englishWorkspace, .returned, owner: .farmer)
        checkpoint(.forumTab)
        forum.tap()
        checkpoint(.forumScreen)
        let newDiscussion = app.descendants(matching: .any)["forum-new"].firstMatch
        // Run 51774218338: the tab bar had only just appeared after a 54 s join,
        // the tap was lost and the app never asked for the Forum. Opening a tab
        // only reads. Only when 15 s later the tab is still unselected and
        // tappable, without any error, press the same visible tab once more.
        let forumIdle = { !newDiscussion.exists && forum.exists && forum.isHittable && !forum.isSelected && !workspaceError.exists }
        if !waitFor({ !forumIdle() }, seconds: 15), forumIdle() {
            renderObserved(.forumTapRetried)
            forum.tap()
        }
        XCTAssertTrue(newDiscussion.waitForExistence(timeout: 30), "Forum opened")
        try assertSeededDiscussion()
        checkpoint(.completed)
    }

    @MainActor private func assertEnglishWorkspace() {
        for (identifier, title) in [("tab-today", "Today"), ("tab-farm", "Farm"), ("tab-record", "Record"), ("tab-forum", "Forum"), ("tab-more", "More")] {
            XCTAssertEqual(app.descendants(matching: .any)[identifier].firstMatch.label, title,
                           "English workspace labels survive sign-in and a persisted-session restart")
        }
    }

    @MainActor private func assertSeededDiscussion() throws {
        checkpoint(.forumFeed)
        let title = try XCTUnwrap(ProcessInfo.processInfo.environment["FARMER_DISCUSSION"])
        let discussion = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label == %@", "forum-open-", title)).firstMatch
        let scroll = app.scrollViews.firstMatch
        _ = controlReady(discussion, phase: .forum, owner: .farmer, control: .discussion)
        _ = controlReady(scroll, phase: .forum, owner: .farmer, control: .forumScroll)
        for _ in 0..<8 {
            if discussion.exists && discussion.isHittable { break }
            scroll.swipeUp()
        }
        _ = controlReady(discussion, phase: .forum, owner: .farmer, control: .discussion)
        _ = controlReady(app.descendants(matching: .any)["forum-new"].firstMatch,
                         phase: .forum, owner: .farmer, control: .forumComposer)
        XCTAssertTrue(discussion.exists && discussion.isHittable, "Seeded discussion is visible")
    }

    @MainActor func testActivePortal() throws {
        continueAfterFailure = false
        checkpoint(.fixture)
        let env = ProcessInfo.processInfo.environment
        let email = try XCTUnwrap(env["FARMER_EMAIL"])
        let farmName = try XCTUnwrap(env["FARMER_FARM"])
        try startOnesaSignIn(reauthenticate: true)
        checkpoint(.rememberedSession)
        var callback: BrowserAction?
        var account: BrowserAction?
        // A remembered browser may return immediately or ask which account to
        // continue as. Neither path enters credentials or joins a farm again.
        let ready = awaitBrowser(captureFailure: false) {
            let actions = self.rememberedSessionActions(email)
            callback = actions.callback
            account = actions.account
            return callback != nil || account != nil
        }
        try XCTUnwrap(ready ? true : nil, "Issuer restored the existing browser session")
        if let callback {
            checkpoint(.returnLink)
            callback.tap()
        } else {
            try XCTUnwrap(account, "Issuer offers the same remembered account").tap()
            try returnToFarmer()
        }
        checkpoint(.forumScreen)
        let forum = app.descendants(matching: .any)["tab-forum"].firstMatch
        let composer = app.descendants(matching: .any)["forum-new"].firstMatch
        let farm = app.staticTexts[farmName].firstMatch
        let restored = waitFor({
            self.app.state == .runningForeground && forum.exists && forum.isSelected &&
                composer.exists && farm.exists
        })
        if !restored { recordCallbackOutcome() }
        XCTAssertTrue(restored, "Same farm and previously selected Forum restored after reauthentication")
        assertEnglishWorkspace()
        try assertSeededDiscussion()
        checkpoint(.completed)
    }
    // The Maestro system status-bar query crashed after a moderation tap.
    // Query only Farmer-owned controls. Never replay an uncertain write.
    @MainActor private func submitPreparedForumModeration(expectedReason: String) {
        continueAfterFailure = false
        if app.state != .runningForeground { app.activate() }
        let reason = app.descendants(matching: .any)["forum-moderation-reason"].firstMatch
        let consent = app.switches["forum-action-consent"].firstMatch
        let submit = app.buttons["forum-action-submit"].firstMatch
        XCTAssertTrue(waitFor({
            self.app.state == .runningForeground && reason.exists &&
            (reason.value as? String) == expectedReason &&
            consent.exists && (consent.value as? String) == "1" &&
            submit.exists && submit.isEnabled && submit.isHittable
        }, seconds: 25), "Prepared moderation reason, explicit consent and enabled button must remain present")
        XCTAssertTrue(app.frame.contains(submit.frame), "Moderation button must be inside the app viewport")
        print("FARMER_FORUM_MODERATION prepared")
        submit.tap()
        print("FARMER_FORUM_MODERATION tapped")
        XCTAssertTrue(submit.waitForNonExistence(timeout: 20), "Moderation sheet must close after the single real tap")
        print("FARMER_FORUM_MODERATION closed")
    }

    @MainActor func testSubmitForumHide() {
        submitPreparedForumModeration(expectedReason: "Native owner review hides this synthetic fixture.")
    }

    @MainActor func testSubmitForumRestore() {
        submitPreparedForumModeration(expectedReason: "Native owner reviewed and restored the synthetic fixture.")
    }

    // Only used after the isolated iPad Maestro run captured and identified
    // Apple's exact Save Password? sheet. The system owns this overlay, so a
    // Maestro tap sent to Farmer cannot dismiss it. XCTest can target its owner.
    // Open Record in the same native session that dismisses the overlay.
    @MainActor func testDismissSystemPasswordSheet() throws {
        continueAfterFailure = false
        let record = app.descendants(matching: .any)["tab-record"].firstMatch
        for owner in [springboard, app] {
            let title = owner.staticTexts["Save Password?"].firstMatch
            guard title.exists else { continue }
            let decline = owner.buttons["Not Now"].firstMatch
            if !tapVisiblePasswordDecline(in: owner) {
                // The app can be behind a SpringBoard-owned alert. Use the
                // native control when there is no verified foreground frame.
                guard decline.exists, decline.isEnabled, decline.isHittable else { continue }
                decline.tap()
            }
            if !title.waitForNonExistence(timeout: 6), title.exists {
                _ = tapVisiblePasswordDecline(in: owner)
            }
            XCTAssertTrue(title.waitForNonExistence(timeout: 15),
                          "The observed Apple system password dialog must close")
            break
        }
        // Starting a separate XCTest runner can itself put Farmer in the
        // background or dismiss the transient OS sheet. Restore only the
        // existing installed application, retaining its encrypted session.
        if app.state != .runningForeground { app.activate() }
        XCTAssertTrue(waitFor({
            self.app.state == .runningForeground && record.exists && record.isHittable
        }, seconds: 45), "Previously authenticated Farmer workspace must be usable")
        if !record.isSelected { record.tap() }
        // Maestro verifies the Record form after this native session.
        XCTAssertTrue(waitFor({
            record.isSelected
        }, seconds: 20), "Record must be selected after the system password dialog closes")
    }

}
