"""Identify an XCTest startup failure before the first login command."""
from pathlib import Path
import json
import re
import sys
import xml.etree.ElementTree as ET


def failed_before_test(evidence, label, device=None):
    if label not in ("ios-login", "ipad-large-font"):
        return False
    folder = evidence / label
    report = evidence / (label + ".xml")
    if report.exists():
        return initial_launch_disconnected(report, folder, device) and only_startup_reads(evidence / "proxy.log")
    excluded = ("commands.json", "manifest.json")
    if any(path.name in excluded or path.suffix == ".png" for path in folder.rglob("*")):
        return False
    runners = list(folder.glob("xctest_runner_*.log"))
    if len(runners) != 1:
        return False
    runner = runners[0].read_text()
    driver = (folder / "maestro.log").read_text().splitlines()
    # A refused transport is distinct from an Accessibility initialization
    # error, but both precede UI work. Require every status probe to be either
    # a start or this exact refusal, bound to the selected simulator.
    if device and re.fullmatch(r"[0-9a-fA-F-]{36}", device):
        probes = [line for line in driver if "xcTestDriverStatusCheck:" in line]
        failure = f"[Failed] Perform XCUITest driver status check on {device}, exception: java.net.ConnectException: Failed to connect to /127.0.0.1:"
        refused_only = bool(probes) and failure in probes[-1] and all(
            f"[Start] Perform XCUITest driver status check on {device}" in line or failure in line
            for line in probes
        )
        if f"id:{device}," in runner and refused_only:
            return (evidence / "proxy.log").read_text().strip() == "Native acceptance network proxy ready."
        # Xcode 26.6 can fail iPad accessibility initialization before the
        # driver answers. Its runner log omits the destination UUID, so bind
        # this exact failure to Maestro's one initial login plan and actual
        # xcodebuild command instead. A later flow, answered probe or any UI
        # or API activity must never authorize a reset.
        plans = [line for line in driver if "Selected device " in line]
        commands = [line for line in driver if "Running command line operation: [xcodebuild, test-without-building," in line]
        plan = re.search(
            r"Selected device " + re.escape(device)
            + r" using port ([0-9]+) with execution plan ExecutionPlan\(flowsToRun=\[([^\]\r\n,]+)\]",
            plans[0],
        ) if len(plans) == 1 else None
        ax_timeout = ("The test runner failed to initialize for UI testing. "
                      "(Underlying Error: Timed out waiting for AX loaded notification)")
        if (label == "ipad-large-font" and ax_timeout in runner
                and 'Error Domain=XCTDaemonErrorDomain Code=18 ' in runner
                and "** TEST EXECUTE FAILED **" in runner
                and plan and plan.group(2).endswith("/smart-farmer-frontend/mobile/acceptance/login.yaml")
                and len(commands) == 1 and f"-destination, id={device}, -derivedDataPath," in commands[0]
                and refused_only and all(
                    line.endswith(f"[Start] Perform XCUITest driver status check on {device}")
                    or line.endswith(failure + plan.group(1)) for line in probes
                )):
            return (evidence / "proxy.log").read_text().strip() == "Native acceptance network proxy ready."
    if label == "ipad-large-font":
        # The driver cannot send even its first UI command when Xcode does not
        # enumerate the exact simulator that simctl just booted.
        if not device or not re.fullmatch(r"[0-9a-fA-F-]{36}", device):
            return False
        missing = "Unable to find a device matching the provided destination specifier:"
        if missing not in runner or not re.search(r"\{\s*id:\s*" + re.escape(device) + r"\s*\}", runner):
            return False
        if "name:Any iOS Simulator Device" not in runner:
            return False
    elif ("The test runner failed to initialize for UI testing. "
          "(Underlying Error: Timed out while loading Accessibility.)") not in runner:
        return False
    refused = "xcTestDriverStatusCheck: [Failed] Perform XCUITest driver status check"
    if not driver or refused not in driver[-1]:
        return False
    # The proxy is created after fixture seeding. Any UI submission or other
    # proxy activity makes initial-driver-only recovery inappropriate.
    return (evidence / "proxy.log").read_text().strip() == "Native acceptance network proxy ready."


def initial_launch_disconnected(report, folder, device):
    # The startup subflow ends at the signed-out screen. Once Maestro returns
    # from it, resetting the app could replay credential or product actions.
    if not device or not re.fullmatch(r"[0-9a-fA-F-]{36}", device):
        return False
    commands = folder / "login" / "commands.json"
    if not commands.is_file():
        return False
    root = ET.parse(report)
    suites = root.findall(".//testsuite")
    cases = root.findall(".//testcase")
    if len(suites) != 1 or not suites[0].get("device", "").endswith(" - " + device):
        return False
    if len(cases) != 1 or cases[0].get("file") != "smart-farmer-frontend/mobile/acceptance/login.yaml":
        return False
    failure = cases[0].findtext("failure") or ""
    if (not failure.startswith("maestro.DeviceUnreachableException: Device became unreachable during ")
            or "Failed to connect to /127.0.0.1:" not in failure
            or "Caused by: java.net.ConnectException: Connection refused" not in failure):
        return False
    trace = json.loads(commands.read_text())
    # Commands inside a nested flow have depth >= 1. A later top-level step
    # (including credentials.yaml) excludes recovery, even on driver loss.
    top = [row for row in trace if row["metadata"]["depth"] == 0]
    return (len(top) == 3
            and "defineVariablesCommand" in top[0]["command"]
            and "applyConfigurationCommand" in top[1]["command"]
            and top[2]["command"].get("runFlowCommand", {}).get("sourceDescription") == "open-fixture-app.yaml"
            and top[2]["metadata"]["status"] in ("RUNNING", "FAILED"))


def only_startup_reads(proxy):
    ready, *requests = proxy.read_text().splitlines()
    if ready != "Native acceptance network proxy ready.":
        return False
    for line in requests:
        if not line.startswith("[native-proxy] "):
            return False
        event = json.loads(line.removeprefix("[native-proxy] "))
        if event.get("method") not in ("GET", "HEAD") or event.get("route") != "other":
            return False
    return True


if __name__ == "__main__":
    try:
        eligible = len(sys.argv) in (3, 4) and failed_before_test(Path(sys.argv[1]), *sys.argv[2:])
    except (OSError, ValueError, TypeError, KeyError, ET.ParseError):
        eligible = False
    sys.exit(0 if eligible else 1)
