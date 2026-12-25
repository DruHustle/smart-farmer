"""Retain bounded, secret-free XCTest failure metadata and pre-input screenshots."""
import json
import re
import subprocess
import sys
from pathlib import Path


CHECKPOINTS = set("fixture reauthenticate rememberedSession signedOut configRetry localLauncher introduction developerMenu signInControl consent email password remember firstSubmit mfa secondSubmit returnLink nativeInvitation joinFarm farmWorkspace forumTab forumScreen forumFeed completed test-launch".split())
PATTERNS = {
    "execution-timeout": r"exceeded (?:its |the )?execution time allowance|test (?:case )?.{0,180}timed out|test execution time allowance",
    "snapshot-failure": r"failed to (?:get|take|fetch).{0,100}(?:snapshot|screenshot)|unable to (?:get|take|fetch).{0,100}(?:snapshot|screenshot)",
    "hit-point-failure": r"failed to compute hit point|activation point invalid",
    "element-query-failure": r"failed to no matches found|no matches found for",
    "application-not-running": r"application.{0,160}(?:is not running|isn't running|not running)",
    "runner-connection": r"failed to establish communication with the test runner|test runner never began|lost connection to the test runner|failed to get automation session",
    "assertion-failure": r"XCTUnwrap failed|XCTAssert\w* failed|assertion failure",
    "runner-exit": r"early unexpected exit|test runner exited|test runner.{0,80}crashed",
}
CONTROL_FACT = re.compile(
    r"^FARMER_XCUI_CONTROL (startup|retry|cancel|forum|issuer) (farmer|safari|authSheet) "
    r"(signIn|configRetry|introduction|developerMenu|localChooser|savedBundle|cancelButton|cancelLink|discussion|forumComposer|forumScroll|browserReload) "
    r"(absent|present|enabled|disabled|visible-frame|not-visible-frame|hittable-query|hittable|not-hittable)$",
    re.MULTILINE,
)
INPUT_MISMATCH = re.compile(
    r"^FARMER_XCUI_INPUT mfa (missing-or-empty|masked|length-mismatch|case-only|other)$",
    re.MULTILINE,
)
CALLBACK_FACT = re.compile(
    r"^FARMER_XCUI_CALLBACK (farmer-(?:foreground|background)|browser-(?:foreground|background)|"
    r"return-link-(?:visible|absent)|sign-in-(?:enabled|disabled|absent)|workspace-(?:present|absent)|"
    r"auth-error-(?:absent|cancelled|unavailable|denied|unauthorized|network|request|other))$",
    re.MULTILINE,
)
INVITATION_READBACK = re.compile(
    r"^FARMER_XCUI_INPUT invitation (exact|masked-length|mismatch|unavailable)$",
    re.MULTILINE,
)
TIMED_CHECKPOINTS = set("fixture signedOut reauthenticate rememberedSession configRetry signInControl consent email password remember firstSubmit mfa secondSubmit returnLink nativeInvitation joinFarm farmWorkspace forumTab forumScreen forumFeed completed".split())
TIMING_MARKER = re.compile(r"FARMER_XCUI_TIMING ([A-Za-z]+) (0|[1-9][0-9]{0,6})")
CHECKPOINT_MARKER = re.compile(r"FARMER_XCUI_CHECKPOINT ([A-Za-z]+)")
BOUNDARY_MARKER = re.compile(
    r"FARMER_XCUI_BOUNDARY (" + "|".join(sorted(TIMED_CHECKPOINTS)) + r") "
    r"(consentLookup|consentTap|browserReadiness|issuerLookup|cancelLookup|renderedCancelLookup|configRetryTap|"
    r"keyboardDoneOwners|keyboardDoneLookup|keyboardDoneTap|keyboardPresent|keyboardAbsentOwners|keyboardAbsent|"
    r"invitationVisible|unjoinedWorkspace|unjoinedForum|membershipSyncReady|membershipSync|"
    r"invitationEntry|invitationReadback|joinHittable|joinReady|joinTap|namedFarm|joinPending|forumReady|englishWorkspace) "
    r"(none|farmer|safari|authSheet|springboard) (begin|returned|true|false)"
)


def boundary_facts(log):
    # Bounded first-seen progress, not a claim that a later repeated poll returned.
    facts = []
    seen = set()
    for line in log.splitlines():
        match = BOUNDARY_MARKER.fullmatch(line)
        if not match or match.groups() in seen:
            continue
        seen.add(match.groups())
        facts.append(dict(zip(("checkpoint", "operation", "owner", "event"), match.groups())))
        if len(facts) == 128:
            break
    return facts


def checkpoint_timings(log, checkpoint):
    # Never recover numbers or names from arbitrary XCTest messages. Require
    # one complete, bounded timeline matching the original phase markers.
    lines = log.splitlines()
    markers = [line for line in lines if "FARMER_XCUI_TIMING" in line]
    if not 1 <= len(markers) <= len(TIMED_CHECKPOINTS):
        return None
    timeline = []
    seen = set()
    previous = -1
    for line in markers:
        match = TIMING_MARKER.fullmatch(line)
        if not match:
            return None
        name, number = match.groups()
        elapsed = int(number)
        if (name not in TIMED_CHECKPOINTS or name in seen
                or not previous <= elapsed <= 3_600_000):
            return None
        if not timeline and (name != "fixture" or elapsed != 0):
            return None
        timeline.append({"checkpoint": name, "elapsedMs": elapsed})
        seen.add(name)
        previous = elapsed
    phases = [match.group(1) for line in lines
              if (match := CHECKPOINT_MARKER.fullmatch(line))]
    if phases != [entry["checkpoint"] for entry in timeline]:
        return None
    if timeline[-1]["checkpoint"] != checkpoint or "completed" in phases[:-1]:
        return None
    return timeline


def classify(log, role, checkpoint):
    if role not in {"cancel", "member", "admin"} or checkpoint not in CHECKPOINTS:
        raise ValueError("Invalid diagnostic identity")
    receipt = {
        "version": 1,
        "role": role,
        "checkpoint": checkpoint,
        "signals": [name for name, pattern in PATTERNS.items() if re.search(pattern, log, re.IGNORECASE)],
        "renderObservations": sorted(set(re.findall(
            r"^FARMER_RENDER (systemConsent|consentTapped|browserVisible|frameRequested|frameWritten|requestWriteFailed|responseTimedOut|screenshotUnavailable|displayMismatch|noForegroundOwner|recognitionUnavailable|chromeMissing|landmarksMissing|callbackPage|rememberedAccountPage|ambiguousAction|outsideOwner|actionReady|frameCaptureFailed|consentLookupFailed|consentTapFailed|ownerSnapshotFailed|issuerUnavailable|issuerReloaded|issuerReloadFailed|browserLoadFailed|cancelRevealed|cancelRevealRetried|keyboardDismissRetried|joinTapRetried|forumTapRetried|issuerSubmitRetried|configRetried|keyTypingFailed|fieldReadbackFailed)$",
            log, re.MULTILINE))),
        "sourceLines": sorted({int(line) for line in re.findall(r"PortalColdTests\.swift:(\d{1,5})(?::\d+)?:", log) if 0 < int(line) < 10000})[:20],
        "controls": [dict(zip(("phase", "owner", "control", "fact"), fact))
                     for fact in list(dict.fromkeys(CONTROL_FACT.findall(log)))[:64]],
        "boundaries": boundary_facts(log),
    }
    callback = list(dict.fromkeys(CALLBACK_FACT.findall(log)))[:6]
    if callback:
        receipt["callbackOutcome"] = callback
    if role == "admin" and checkpoint == "mfa":
        categories = set(INPUT_MISMATCH.findall(log))
        # Only an unambiguous, fixed category belongs to this failed field.
        # Private values, lengths and arbitrary log descriptions are excluded.
        if len(categories) == 1:
            receipt["inputMismatch"] = categories.pop()
    if role in {"member", "admin"} and checkpoint in {"joinFarm", "farmWorkspace", "forumTab", "forumScreen", "forumFeed", "completed"}:
        readbacks = set(INVITATION_READBACK.findall(log))
        if len(readbacks) == 1:
            receipt["invitationReadback"] = readbacks.pop()
    timing = checkpoint_timings(log, checkpoint)
    if timing is not None:
        receipt["checkpointTimings"] = timing
    return receipt


def capture(device, evidence, role, checkpoint):
    # Consent is before any input in both tests. Later checkpoints can contain
    # credentials or private fixture records and must never produce a screenshot.
    if checkpoint != "consent":
        return "not-requested"
    if not re.fullmatch(r"[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}", device):
        return "invalid-device"
    try:
        result = subprocess.run(
            ["xcrun", "simctl", "io", device, "screenshot", str(evidence / f"ios-{role}-consent.png")],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=False,
        )
        return "captured" if result.returncode == 0 else "unavailable"
    except subprocess.TimeoutExpired:
        return "timeout"
    except OSError:
        return "unavailable"


def read_tail(log_path):
    with Path(log_path).open("rb") as stream:
        stream.seek(0, 2)
        stream.seek(max(0, stream.tell() - 1024 * 1024))
        return stream.read().decode("utf-8", errors="replace")


def launch_retry_reason(log, summary, fixture_lines, initial_lines):
    # Never repeat a journey which started, sent an issuer request, or has a
    # test outcome. Use the entire private log here, not its diagnostics tail.
    if initial_lines < 0 or len(fixture_lines) < initial_lines or any(
        line.startswith(("ONESA_DEVICE_HTTP ", "ONESA_DEVICE_PORTAL ")) for line in fixture_lines[initial_lines:]
    ):
        return None
    if re.search(r"FARMER_XCUI_|FARMER_RENDER |Test Case[^\n]*testCancelPortal[^\n]*started", log, re.I):
        return None
    counts = [summary.get(key) for key in ("passedTests", "failedTests", "skippedTests", "totalTestCount")]
    if any(value is not None and (type(value) is not int or value != 0) for value in counts):
        return None
    if all(value == 0 for value in counts):
        return "zero-tests"
    if re.search(r"failed to (?:install or launch|install|launch) (?:the )?test runner|test runner never began", log, re.I):
        return "runner-launch"
    return None


def main(args):
    if len(args) != 5:
        raise ValueError("Invalid diagnostic arguments")
    log_path, role, checkpoint, device, directory = args
    log = read_tail(log_path)
    receipt = classify(log, role, checkpoint)
    evidence = Path(directory)
    evidence.mkdir(parents=True, exist_ok=True)
    receipt["screenshot"] = capture(device, evidence, role, checkpoint)
    (evidence / f"ios-{role}-failure.json").write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    if len(sys.argv) == 6 and sys.argv[1] == "launch-retry":
        log_file, summary_file, fixture_file, initial = sys.argv[2:]
        try:
            summary = json.loads(Path(summary_file).read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            summary = {}
        reason = launch_retry_reason(Path(log_file).read_text(errors="replace"), summary,
                                     Path(fixture_file).read_text(errors="replace").splitlines(), int(initial))
        if reason is None:
            sys.exit(1)
        print(reason)
    else:
        main(sys.argv[1:])
