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
        # AX18 can stop Xcode before its final wrapper is captured. Bind either
        # exact form to one initial login/device/port and failed read-only
        # status probes. A socket timeout is not a connection refusal.
        ax_timeout = ("The test runner failed to initialize for UI testing. "
                      "(Underlying Error: Timed out waiting for AX loaded notification)")
        ax_initialization = re.search(
            r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+[+-]\d{4} '
            r'maestro-driver-iosUITests-Runner\[\d+:\d+\] \[Default\] '
            r'Failed to initialize for UI testing: Error Domain=XCTDaemonErrorDomain Code=18 '
            r'"Timed out waiting for AX loaded notification" '
            r'UserInfo=\{NSLocalizedDescription=Timed out waiting for AX loaded notification\}$',
            runner, re.MULTILINE,
        )
        ax_failed = (ax_timeout in runner
                     and 'Error Domain=XCTDaemonErrorDomain Code=18 ' in runner
                     and "** TEST EXECUTE FAILED **" in runner) or ax_initialization
        if (label == "ipad-large-font" and ax_failed
                and all(path in (folder / "maestro.log", runners[0])
                        for path in folder.rglob("*") if path.is_file())
                and failed_initial_read_only_status_probes(driver, device)):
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


def failed_initial_read_only_status_probes(driver, device):
    """Prove the AX18 startup never released Maestro's flow callback.

    In pinned cli-2.12.0, LocalXCTestInstaller.start waits for GET /status to
    succeed before newSession invokes the flow. Every HTTP response logs Done;
    IOException returns false. The status handler performs no UI operation.
    These exact failures prove pre-UI startup, not that TCP never connected.
    """
    plans = [(index, line) for index, line in enumerate(driver) if "Selected device " in line]
    commands = [(index, line) for index, line in enumerate(driver)
                if "Running command line operation: [xcodebuild," in line]
    if len(plans) != 1 or len(commands) != 1:
        return False
    stamp = r"\d{2}:\d{2}:\d{2}\.\d+ \[ INFO\] "
    plan = re.fullmatch(
        stamp + r"maestro\.cli\.command\.TestCommand\.runShardSuite: \[shard 1\] Selected device "
        + re.escape(device) + r" using port ([0-9]{1,5}) with execution plan "
        r"ExecutionPlan\(flowsToRun=\[([^\]\r\n,]+)\], sequence=FlowSequence\(flows=\[\](?:,|\)).*",
        plans[0][1],
    )
    if (not plan or not 1 <= int(plan.group(1)) <= 65535
            or not plan.group(2).endswith("/smart-farmer-frontend/mobile/acceptance/login.yaml")):
        return False
    port = plan.group(1)
    if not re.fullmatch(
        stamp + r"util\.CommandLineUtils\.runCommand: Running command line operation: "
        r"\[xcodebuild, test-without-building, -xctestrun, [^,\r\n]+, -destination, id="
        + re.escape(device) + r", -derivedDataPath, [^\]\r\n]+\] with \{TEST_RUNNER_PORT=" + port + r"\}",
        commands[0][1],
    ):
        return False
    probes = [(index, line) for index, line in enumerate(driver) if "xcTestDriverStatusCheck" in line]
    if not probes or len(probes) % 2 or not plans[0][0] < commands[0][0] < probes[-2][0]:
        return False
    status_prefix = stamp + r"xcuitest\.installer\.LocalXCTestInstaller\.xcTestDriverStatusCheck: (.+)"
    start = f"[Start] Perform XCUITest driver status check on {device}"
    failed = f"[Failed] Perform XCUITest driver status check on {device}, exception: "
    outcomes = {
        failed + f"java.net.ConnectException: Failed to connect to /127.0.0.1:{port}",
        failed + "java.net.SocketTimeoutException: Connect timed out",
        failed + "java.net.SocketTimeoutException",
    }
    for first, last in zip(probes[::2], probes[1::2]):
        opened = re.fullmatch(status_prefix, first[1])
        closed = re.fullmatch(status_prefix, last[1])
        if (not opened or opened.group(1) != start or not closed or closed.group(1) not in outcomes
                or first[0] <= plans[0][0] or first[0] < commands[0][0] < last[0]):
            return False
    return True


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
