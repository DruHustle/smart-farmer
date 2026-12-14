"""Locate the decline button on the observed English iOS AutoFill sheet."""
import csv
import json
import io
import subprocess
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime


def not_now_point(image, device):
    # The iPhone uses separate same-row buttons. Sparse-text mode reads both.
    mode = ["--psm", "11"] if device == "iphone" else []
    tsv = subprocess.check_output(["tesseract", image, "stdout", "-l", "eng", *mode, "tsv"],
                                  text=True, stderr=subprocess.DEVNULL)
    words_by_line = defaultdict(list)
    page_size = None
    for row in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] == "1":
            page_size = int(row["width"]), int(row["height"])
        if row["level"] == "5" and row["text"]:
            line = tuple(row[field] for field in ("page_num", "block_num", "par_num", "line_num"))
            words_by_line[line].append(row)
    if not page_size:
        return None
    matches = {}
    for words in words_by_line.values():
        label = " ".join(word["text"] for word in words).strip().lower()
        if label in ("save password?", "save", "not now"):
            if label in matches:
                return None
            left = min(int(w["left"]) for w in words)
            right = max(int(w["left"]) + int(w["width"]) for w in words)
            top = min(int(w["top"]) for w in words)
            bottom = max(int(w["top"]) + int(w["height"]) for w in words)
            matches[label] = (left + right) / 2, (top + bottom) / 2
    body = " ".join(w["text"].lower() for words in words_by_line.values() for w in words)
    if set(matches) != {"save password?", "save", "not now"} or "securely store your password" not in body:
        return None
    width, height = page_size
    title, save, decline = (matches[k] for k in ("save password?", "save", "not now"))
    if device == "iphone":
        if not (title[1] < min(save[1], decline[1]) and decline[0] < save[0]
                and abs(save[1] - decline[1]) <= height * 0.02):
            return None
    elif not (title[1] < save[1] < decline[1] and abs(save[0] - decline[0]) <= width * 0.1):
        return None
    return f"{round(100 * decline[0] / width)}%,{round(100 * decline[1] / height)}%"


RECORD_CHECKPOINTS = {
    "Assertion is false: id: tab-record is visible",
    "Assertion is false: id: tab-record, selected is visible",
}
# The selector Maestro 2.12 records for the first tap in dismiss-password-save.yaml.
# Keep it identical to that flow: a mismatch makes every real driver loss unrecognized.
DECLINE = {"textRegex": "^Not Now$", "optional": True}
DEVICE_LOSS = "maestro.DeviceUnreachableException: Device became unreachable during deviceInfo"
# The header scroll select-record-tab.yaml records after its read-only Record taps.
NAVIGATION_FAILURE = "No visible element found: id: workspace-language"
STATIC_LOSS = "maestro.DeviceUnreachableException: Device became unreachable during isScreenStatic"


def lost_after_submit(trace):
    # Match the contiguous Maestro 2.12 stack, including the scope of each tap.
    # Accept no other interrupted command and never replay credential submission.
    expected = [
        ("tapOnElement", "COMPLETED"), ("runFlowCommand", "RUNNING"),
        ("assertConditionCommand", "COMPLETED"), ("runFlowCommand", "RUNNING"),
        ("applyConfigurationCommand", "COMPLETED"), ("tapOnElement", "RUNNING"),
    ]
    tail = trace[-len(expected):]
    if len(tail) != len(expected):
        return False
    for entry, (kind, status) in zip(tail, expected):
        if list(entry["command"]) != [kind] or entry["metadata"]["status"] != status:
            return False
    submit, platform, hidden, sheet, config, decline = [
        next(iter(entry["command"].values())) for entry in tail
    ]
    control = {"idRegex": "auth-submit", "optional": False}
    return (submit["selector"] == control and submit["optional"] is False
            and platform["condition"] == {"platform": "IOS"}
            and hidden["condition"] == {"notVisible": control} and hidden["optional"] is False
            and sheet["sourceDescription"] == "dismiss-password-save.yaml"
            and config["config"] == {"appId": "onesa.smartfarmer"}
            and decline["optional"] is True and decline["selector"] == DECLINE)


def covered_after_record_navigation(trace):
    # Run 49106641811: the AutoFill sheet arrived after the two read-only Record
    # tab taps. The trace ends with the completed taps, the warned decline lookup
    # (the sheet is outside Farmer's tree), the completed absence check and the
    # failed scroll to the workspace header. Sign-in had already shown the tab.
    record = {"idRegex": "tab-record", "optional": False}
    if not any(step["metadata"]["status"] == "COMPLETED"
               and step["command"].get("assertConditionCommand", {}).get("condition") == {"visible": record}
               for step in trace):
        return False
    repeats = [i for i, step in enumerate(trace) if "repeatCommand" in step["command"]]
    if not repeats:
        return False
    start = repeats[-1]
    loop = trace[start]["command"]["repeatCommand"]
    if (trace[start]["metadata"]["status"] != "COMPLETED" or loop.get("times") != "2"
            or loop.get("condition") != {"notVisible": {"idRegex": "record-project", "optional": False}}):
        return False
    tap = {"idRegex": "tab-record", "enabled": True, "optional": False}
    i = start + 1
    taps = 0
    while i < len(trace) and "tapOnElement" in trace[i]["command"] and trace[i]["command"]["tapOnElement"].get("selector") == tap:
        if trace[i]["metadata"]["status"] != "COMPLETED":
            return False
        taps += 1
        i += 1
    if taps not in (1, 2):
        return False
    tail = trace[i:]
    expected = [("runFlowCommand", "COMPLETED"), ("applyConfigurationCommand", "COMPLETED"),
                ("tapOnElement", "WARNED"), ("assertConditionCommand", "COMPLETED"), ("scrollUntilVisible", "FAILED")]
    if len(tail) != len(expected) or any(list(step["command"]) != [kind] or step["metadata"]["status"] != status
                                         for step, (kind, status) in zip(tail, expected)):
        return False
    sheet, config, decline, hidden, scroll = [next(iter(step["command"].values())) for step in tail]
    target = {"textRegex": r"^Save Password\?$", "optional": False}
    return (sheet.get("sourceDescription") == "dismiss-password-save.yaml"
            and config.get("config") == {"appId": "onesa.smartfarmer"}
            and decline.get("selector") == DECLINE and decline.get("optional") is True
            and hidden.get("condition") == {"notVisible": target}
            and scroll.get("selector") == {"idRegex": "workspace-language", "optional": False}
            and scroll.get("direction") == "UP" and scroll.get("optional") is False)


def submitted_session_response(trace, proxy):
    target = {"idRegex": "auth-submit", "optional": False}
    tail = trace[-3:]
    expected = [("tapOnElement", "COMPLETED"), ("runFlowCommand", "RUNNING"),
                ("assertConditionCommand", "RUNNING")]
    if len(tail) != 3 or any(list(row["command"]) != [kind] or row["metadata"]["status"] != status
                             for row, (kind, status) in zip(tail, expected)):
        return False
    tap, platform, hidden = [next(iter(row["command"].values())) for row in tail]
    if (tap.get("selector") != target or tap.get("optional") is not False
            or platform.get("condition") != {"platform": "IOS"}
            or hidden.get("condition") != {"notVisible": target} or hidden.get("optional") is not False):
        return False
    with open(proxy, encoding="utf-8") as stream:
        rows = [json.loads(line.removeprefix("[native-proxy] ")) for line in stream if line.startswith("[native-proxy] ")]
    posts = [row for row in rows if row.get("method") == "POST"]
    if ([row.get("route") for row in posts] != ["/v1/sessions", "/v1/sessions"]
            or [row.get("status") for row in posts] != ["pending", 200]):
        return False
    start = tail[0]["metadata"]["timestamp"]
    times = [datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp() * 1000 for row in posts]
    return start <= times[0] <= times[1] <= start + 45000


def restored_invoice_login(trace):
    # Confirm the intact original preview, explicit upload, actual restart and
    # reauthentication. The continuation can then read only this restored draft.
    def control(entry, command, key):
        value = entry["command"].get(command, {})
        target = value.get("condition", {}).get("visible") if command == "assertConditionCommand" else value.get("selector")
        expected = {"idRegex": key, "optional": False}
        # Newer traces require an enabled reauthentication button for both
        # the visibility check and tap. Preserve the older exact selector too.
        if key == "device-reauthenticate" and target == {**expected, "enabled": True}:
            return entry["metadata"]["status"] == "COMPLETED"
        return entry["metadata"]["status"] == "COMPLETED" and target == expected

    i = 0
    for command, key in [
        ("assertConditionCommand", "invoice-local-source-image"),
        ("assertConditionCommand", "^invoice-upload-[0-9a-f-]+$"),
        ("stopAppCommand", None), ("launchAppCommand", None),
        ("assertConditionCommand", "device-reauthenticate"),
        ("tapOnElement", "device-reauthenticate"),
        ("assertConditionCommand", "auth-username"),
    ]:
        while i < len(trace):
            current = trace[i]
            i += 1
            if key is None:
                matched = command in current["command"] and current["metadata"]["status"] == "COMPLETED"
            else:
                matched = control(current, command, key)
            if matched:
                break
        else:
            return False
    return lost_after_submit(trace[i:])


def checkpoint(report, commands, proxy=None):
    tests = ET.parse(report).findall(".//testcase")
    invoice = "smart-farmer-frontend/mobile/acceptance/accounting-intake-check-local.yaml"
    tablet = "smart-farmer-frontend/mobile/acceptance/tablet.yaml"
    if len(tests) != 1 or tests[0].get("file") not in {
        invoice, tablet,
        "smart-farmer-frontend/mobile/acceptance/login.yaml",
        "smart-farmer-frontend/mobile/acceptance/reconcile-signin.yaml",
    }:
        return None
    failures = tests[0].findall("failure")
    if len(failures) != 1 or not failures[0].text:
        return None
    failure = failures[0].text
    if tests[0].get("file") == tablet:
        if failure != "Element not found: Id matching regex: tab-farm, Enabled":
            return None
        with open(commands, encoding="utf-8") as stream:
            trace = json.load(stream)
        # This was the first navigation tap. A later failure must never replay
        # the project, finance, language or forum interactions.
        expected = [("defineVariablesCommand", "COMPLETED"), ("applyConfigurationCommand", "COMPLETED"),
                    ("repeatCommand", "FAILED"), ("tapOnElement", "FAILED")]
        if len(trace) == len(expected) and all(list(row["command"]) == [cmd] and
                row["metadata"]["status"] == status for row, (cmd, status) in zip(trace, expected)):
            target = {"idRegex": "tab-farm", "enabled": True, "optional": False}
            if trace[-1]["command"]["tapOnElement"].get("selector") == target:
                return "tablet-first-farm-tap"
        return None
    if tests[0].get("file") == invoice:
        if failure.splitlines()[0] not in {DEVICE_LOSS, STATIC_LOSS}:
            return None
        with open(commands, encoding="utf-8") as stream:
            return "invoice-restored-postlogin" if restored_invoice_login(json.load(stream)) else None
    if failure == r'Assertion is false: "^Save Password\?$" is not visible':
        with open(commands, encoding="utf-8") as stream:
            trace = json.load(stream)
        # A late AutoFill sheet can appear between two dismiss checks, after
        # Maestro has already warned that the first decline lookup missed.
        target = {"textRegex": r"^Save Password\?$", "optional": False}
        if (len(trace) >= 4
                and trace[-4]["command"].get("runFlowCommand", {}).get("sourceDescription") == "dismiss-password-save.yaml"
                and trace[-2]["metadata"]["status"] == "WARNED"
                and trace[-2]["command"].get("tapOnElement", {}).get("selector", {}).get("textRegex") == "^Not Now$"
                and trace[-1]["metadata"]["status"] == "FAILED"
                and trace[-1]["command"].get("assertConditionCommand", {}).get("condition") == {"notVisible": target}):
            return "password-sheet-visible"
    if failure == "Element not found: Id matching regex: tab-record, Enabled":
        with open(commands, encoding="utf-8") as stream:
            trace = json.load(stream)
        target = {"idRegex": "tab-record", "enabled": True, "optional": False}
        shown = {"visible": {"idRegex": "tab-record", "optional": False}}
        if (trace and trace[-1]["metadata"]["status"] == "FAILED"
                and trace[-1]["command"].get("tapOnElement", {}).get("selector") == target
                and any(step["metadata"]["status"] == "COMPLETED"
                        and step["command"].get("assertConditionCommand", {}).get("condition") == shown
                        for step in trace)):
            return "record-tap"
    if failure in RECORD_CHECKPOINTS:
        return "record-assertion"
    if failure == NAVIGATION_FAILURE and tests[0].get("file", "").endswith("/login.yaml"):
        with open(commands, encoding="utf-8") as stream:
            if covered_after_record_navigation(json.load(stream)):
                return "record-navigation-covered"
    # Reconciliation can lose XCTest during the static-screen check on
    # the password prompt. Require the same completed submit and decline trace.
    if failure.splitlines()[0] == DEVICE_LOSS or (
            failure.splitlines()[0] == STATIC_LOSS and tests[0].get("file", "").endswith("/reconcile-signin.yaml")):
        with open(commands, encoding="utf-8") as stream:
            trace = json.load(stream)
        if lost_after_submit(trace):
            return "submitted-driver-lost"
        if proxy and tests[0].get("file", "").endswith("/login.yaml") and submitted_session_response(trace, proxy):
            return "submitted-session-confirmed"
    return None


if __name__ == "__main__":
    if len(sys.argv) in (4, 5) and sys.argv[1] == "checkpoint":
        try:
            phase = checkpoint(*sys.argv[2:])
        except (OSError, ET.ParseError, KeyError, TypeError, ValueError):
            phase = None
        if not phase:
            sys.exit("The device did not stop at a recognized post-login checkpoint.")
        print(phase)
    elif len(sys.argv) == 4 and sys.argv[1] == "locate" and sys.argv[3] in ("iphone", "ipad"):
        point = not_now_point(sys.argv[2], sys.argv[3])
        if not point:
            sys.exit("The current screenshot does not identify the system password sheet.")
        print(point)
    else:
        sys.exit("Specify checkpoint REPORT COMMANDS or locate SCREENSHOT iphone|ipad.")
