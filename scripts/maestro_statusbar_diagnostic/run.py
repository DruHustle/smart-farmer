#!/usr/bin/env python3
"""One synthetic, same-toolchain comparison; never a native acceptance gate."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import time
import zipfile

HERE = Path(__file__).resolve().parent
LOCK = json.loads((HERE / "source-lock.json").read_text())
BUNDLE_ID = "org.example.maestro.statusbarfixture"
# simctl's visual clock override does not replace the live accessibility label.
CLOCK_SELECTOR = r"^(?:(?:[01]?[0-9]|2[0-3]):[0-5][0-9]|(?:0?[1-9]|1[0-2]):[0-5][0-9][ \u00A0\u202F][AP]M)$"
VISIBLE_CYCLE = [
    ("textRegex", "Synthetic record"),
    ("idRegex", "fixture-title"),
    ("idRegex", "fixture-body"),
    ("textRegex", "Keyboard hidden"), ("textRegex", CLOCK_SELECTOR),
    ("textRegex", "Synthetic title"),
    ("textRegex", "Keyboard shown"), ("textRegex", CLOCK_SELECTOR),
    ("textRegex", "Keyboard hidden"), ("textRegex", CLOCK_SELECTOR),
    ("textRegex", "Synthetic body"),
    ("textRegex", "Keyboard shown"), ("textRegex", CLOCK_SELECTOR),
    ("textRegex", "Keyboard hidden"), ("textRegex", CLOCK_SELECTOR),
]
VISIBLE_ASSERTIONS = [("textRegex", "Keyboard transition fixture")] + VISIBLE_CYCLE * 12 + [("textRegex", "Completed: 12")]
REGRESSION_TESTS = {
    "testPreservesStatusBarSubtreesOrderAndMetadata",
    "testNestedStatusBarIsRetainedInsideItsParentWithoutDuplication",
    "testSuccessfulSnapshotWithNoStatusBarReturnsEmpty",
    "testStaleSnapshotFailsWithOriginalMessageAndIsNotRetried",
    "testUIQueryTimeoutKeepsTimeoutStatusAndOriginalMessage",
    "testMainThreadBusyKeepsTimeoutStatusAndOriginalMessage",
    "testUnrelatedErrorWithTimeoutWordsRemainsInternal",
    "testExistingAppErrorIsPreserved",
}
OBSERVATION_SECONDS = 45
OBSERVATION_BYTES = 512 * 1024
OBSERVATION_METADATA_BYTES = 16 * 1024


def utc_stamp():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S%z")


def select_runtime(runtimes):
    # simctl create accepts an identifier, so even a second build with that ID
    # would make the requested destination ambiguous.
    matches = [runtime for runtime in runtimes if runtime.get("identifier") == LOCK["runtime"]["identifier"]]
    architectures = matches[0].get("supportedArchitectures") if len(matches) == 1 else None
    if len(matches) != 1 or any(matches[0].get(key) != value for key, value in LOCK["runtime"].items()) or matches[0].get("isAvailable") is not True or not isinstance(architectures, list) or "arm64" not in architectures:
        raise RuntimeError("The original iOS 26.4.1 runtime build 23E254a must be available for ARM64; no fallback")
    return matches[0]


def version(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d+(?:\.\d+){0,2}", value):
        raise RuntimeError("Invalid fixture OS/SDK version")
    parts = tuple(map(int, value.split(".")))
    return parts + (0,) * (3 - len(parts))


def fixture_manifest(bundle):
    result = {}
    for path in sorted(bundle.rglob("*")):
        info = path.lstat()
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            raise RuntimeError("Unexpected non-regular fixture member")
        item = {"type": "directory" if path.is_dir() else "file", "mode": oct(stat.S_IMODE(info.st_mode))}
        if path.is_file():
            item.update({"size": info.st_size, "sha256": sha(path.read_bytes())})
        result[str(path.relative_to(bundle))] = item
    return result


def fixture_identity(bundle, architecture, build, sdk, runtime):
    info = plistlib.loads((bundle / "Info.plist").read_bytes())
    executable = bundle / "StatusBarFixture"
    if info.get("CFBundleIdentifier") != BUNDLE_ID or info.get("CFBundlePackageType") != "APPL" or info.get("CFBundleExecutable") != executable.name:
        raise RuntimeError("Unexpected fixture bundle/executable identity")
    if executable.is_symlink() or not executable.is_file() or not executable.stat().st_mode & 0o111:
        raise RuntimeError("Fixture executable must be a regular executable file")
    fields = {key: re.findall(r"^\s*" + key + r"\s+(\S+)\s*$", build, re.M) for key in ("platform", "minos", "sdk")}
    if architecture.strip() != "arm64" or any(len(values) != 1 for values in fields.values()) or fields["platform"][0] not in ("IOSSIMULATOR", "7"):
        raise RuntimeError("Fixture must contain one ARM64 iOS Simulator build")
    values = {key: values[0] for key, values in fields.items()}
    minimum = version(info.get("MinimumOSVersion"))
    if minimum != version(values["minos"]) or minimum > version(runtime) or version(values["sdk"]) != version(sdk):
        raise RuntimeError("Fixture minimum OS or build SDK does not match the selected environment")
    return {"infoPlist": info, "architecture": "arm64", "build": values}


def installer_processes(data):
    names = {"installd", "lsd", "simctl", "launchd_sim", "simdiskimaged", "SimulatorTrampoline", "com.apple.CoreSimulator.CoreSimulatorService"}
    rows = []
    for line in data.decode("utf-8", errors="replace").splitlines():
        fields = line.split(None, 7)
        if len(fields) == 8 and Path(fields[-1]).name in names:
            rows.append(line)
    return ("\n".join(rows) + ("\n" if rows else "")).encode()


def observe_command(args, env, timeout, deadline, limit):
    """Read one owned query with byte/time limits; never signal a system service."""
    started = time.monotonic()
    allowed = min(timeout, max(0, deadline - started - 1))  # Reserve query-child cleanup.
    record = {"command": list(map(str, args)), "startedAt": utc_stamp(), "timeoutSeconds": allowed, "byteLimit": limit}
    if allowed <= 0 or limit <= 0:
        return {**record, "skipped": "observation_budget_exhausted"}, b""
    process = None
    output = bytearray()
    timed_out = truncated = False
    try:
        process = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        os.set_blocking(process.stdout.fileno(), False)
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while process.poll() is None or selector.get_map():
                remaining = started + allowed - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    break
                for key, _ in selector.select(min(0.1, remaining)):
                    chunk = os.read(key.fd, min(65536, limit + 1 - len(output)))
                    if not chunk:
                        selector.unregister(key.fileobj)
                    output.extend(chunk)
                if len(output) > limit:
                    truncated = True
                    break
    except Exception as error:
        record["error"] = str(error)[:512]
    finally:
        if process is not None:
            if timed_out or truncated or process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)  # Only this query's new session.
                except ProcessLookupError:
                    pass
            try:
                process.wait(timeout=max(0.001, min(1, deadline - time.monotonic())))
            except subprocess.TimeoutExpired:
                record["cleanupError"] = "query child did not exit within observation cleanup budget"
            process.stdout.close()
            record["exitCode"] = 124 if timed_out else process.returncode
    record.update({"timedOut": timed_out, "truncated": truncated, "seconds": round(time.monotonic() - started, 3)})
    return record, bytes(output[:limit])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")


def source_identity(source, *, patched=False, tests=False):
    for index, item in enumerate(LOCK["files"]):
        expected = item["candidateSha256"] if (patched if index == 0 else tests) else item["baseSha256"]
        if sha((source / item["path"]).read_bytes()) != expected:
            raise RuntimeError("Unexpected upstream source bytes: " + item["path"])
        if sha((HERE / item["patch"]).read_bytes()) != item["patchSha256"]:
            raise RuntimeError("Patch does not match source-lock.json")


def test_targets(value):
    if isinstance(value, dict):
        if "maestro-driver-iosUITests.xctest" in str(value.get("TestBundlePath", "")):
            yield value
        for child in value.values():
            yield from test_targets(child)
    elif isinstance(value, list):
        for child in value:
            yield from test_targets(child)


def select_regressions(config):
    value = plistlib.loads(config.read_bytes())
    targets = list(test_targets(value))
    if len(targets) != 1:
        raise RuntimeError("Expected exactly one driver UI test target")
    targets[0]["OnlyTestIdentifiers"] = ["StatusBarSnapshotTests"]
    if "StatusBarSnapshotTests" in targets[0].get("SkipTestIdentifiers", []):
        raise RuntimeError("Regression class is skipped by the build configuration")
    selected = config.with_name("statusbar-regressions.xctestrun")
    selected.write_bytes(plistlib.dumps(value))
    return selected


def passed_regressions(log):
    return set(re.findall(r"Test Case '.+StatusBarSnapshotTests (test\w+)\]' passed", log))


def assertion_evidence(directory):
    files = list(directory.rglob("commands.json"))
    observed = []
    invalid = []
    if len(files) == 1:
        for row in json.loads(files[0].read_text()):
            command = row.get("command", {}).get("assertConditionCommand")
            if command is None:
                continue
            visible = command.get("condition", {}).get("visible", {})
            selector = [(key, visible[key]) for key in ("textRegex", "idRegex") if key in visible]
            mandatory = command.get("optional") is False and visible.get("optional") is False
            if len(selector) != 1 or not mandatory or row.get("metadata", {}).get("status") != "COMPLETED":
                invalid.append(row.get("metadata", {}).get("sequenceNumber"))
            else:
                observed.append(selector[0])
    return {
        "commandFiles": len(files),
        "completedMandatoryVisibleAssertions": len(observed),
        "clockChecks": observed.count(("textRegex", CLOCK_SELECTOR)),
        "keyboardShownChecks": observed.count(("textRegex", "Keyboard shown")),
        "keyboardHiddenChecks": observed.count(("textRegex", "Keyboard hidden")),
        "invalidAssertionSequences": invalid,
        "passed": len(files) == 1 and not invalid and observed == VISIBLE_ASSERTIONS,
    }


def failure_signature(text):
    lines = text.splitlines()
    status_error = False
    server_failed = False
    query = re.compile(r"^\s*t =\s+[\d.]+s (?:Checking existence of `StatusBar \(First Match\)`|Get all elements bound by index for: Descendants matching type StatusBar)$")
    for index, line in enumerate(lines):
        if not all(marker in line for marker in (": error:", "testHttpServer", "Failed to resolve query", "kAXErrorInvalidUIElement")):
            continue
        # Require the actual failing query directly before the XCTest error.
        # A successful status-bar query elsewhere cannot explain an app error.
        before = lines[max(0, index - 8):index]
        started = any("[ViewHierarchyHandler] Fetch status bar hierarchy - start" in item for item in before)
        if not before or not query.fullmatch(before[-1]) or not started:
            continue
        status_error = True
        server_failed |= any(re.search(r"Test Case .*testHttpServer.* failed", item) for item in lines[index + 1:index + 14])
    return {
        "invalidAXElement": "kAXErrorInvalidUIElement" in text,
        "statusBarQuery": status_error,
        "serverTestFailed": server_failed,
        "connectionRefused": "connection refused" in text.lower(),
    }


def conclusion(control, candidate):
    server_failed = all(candidate["signature"][key] for key in ("invalidAXElement", "statusBarQuery", "serverTestFailed"))
    if candidate["exitCode"] != 0 or candidate["timedOut"] or server_failed or not candidate["assertions"]["passed"]:
        return "candidate_failed", 1
    if control["timedOut"]:
        return "inconclusive_control_timed_out", 2
    if control["exitCode"] == 0:
        return "inconclusive_control_did_not_reproduce", 2
    signature = control["signature"]
    if not all(signature[key] for key in ("invalidAXElement", "statusBarQuery", "serverTestFailed", "connectionRefused")):
        return "inconclusive_control_failed_elsewhere", 2
    return "controlled_reproduction_candidate_survived", 0


class Diagnostic:
    def __init__(self, source, work, output):
        self.source, self.work, self.output = source, work, output
        self.env = dict(os.environ)
        self.env.update({"ARCHS": "arm64", "MAESTRO_CLI_NO_ANALYTICS": "1", "GRADLE_USER_HOME": str(work / "gradle")})
        self.env.pop("DEVELOPMENT_TEAM", None)
        self.env.pop("DESTINATION", None)
        self.env.pop("DERIVED_DATA_DIR", None)
        for name in ("USE_XCODE_TEST_RUNNER", "MAESTRO_DRIVER_STARTUP_TIMEOUT"):
            if self.env.get(name):
                raise RuntimeError("Diagnostic requires the normal driver lifecycle: unset " + name)
        self.simulators = []
        self.report = {"upstreamCommit": LOCK["upstreamCommit"], "nativeAcceptance": "not run", "outcome": "incomplete"}

    def capture(self, args, timeout=30):
        result = subprocess.run(args, env=self.env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=True, timeout=timeout)
        return result.stdout.strip()

    def command(self, name, args, timeout, *, cwd=None, required=True):
        log = self.output / (name + ".log")
        log.parent.mkdir(parents=True, exist_ok=True)
        start = time.monotonic()
        print("Starting " + name, flush=True)
        with log.open("wb") as stream:
            process = subprocess.Popen(args, cwd=cwd, env=self.env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            timed_out = False
            try:
                code = process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                self.stop(process)
                code = 124
            except BaseException:
                self.stop(process)
                raise
        result = {"command": list(map(str, args)), "exitCode": code, "timedOut": timed_out, "timeoutSeconds": timeout, "seconds": round(time.monotonic() - start, 3)}
        save(log.with_suffix(".command.json"), result)
        print(name + ": exit " + str(code), flush=True)
        if required and code != 0:
            raise RuntimeError(name + " failed; see retained log (exit " + str(code) + ")")
        return result

    @staticmethod
    def stop(process):
        try:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        except ProcessLookupError:
            process.wait(timeout=5)

    def prepare(self):
        if sys.platform != "darwin" or platform.machine() != "arm64":
            raise RuntimeError("This comparison requires the standard macos-26 ARM runner")
        if self.source.name != "Maestro" or self.capture(["git", "-C", str(self.source), "rev-parse", "HEAD"]) != LOCK["upstreamCommit"]:
            raise RuntimeError("Wrong upstream checkout or directory name")
        if self.capture(["git", "-C", str(self.source), "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"]):
            raise RuntimeError("Upstream checkout must have no staged, unstaged, untracked or ignored build inputs")
        source_identity(self.source)
        self.env["DEVELOPER_DIR"] = self.capture(["xcode-select", "-p"])
        self.toolchain = {
            "developerDir": self.env["DEVELOPER_DIR"],
            "xcode": self.capture(["xcodebuild", "-version"]),
            "sdk": self.capture(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"]),
            "sdkBuild": self.capture(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-build-version"]),
            "sdkPath": self.capture(["xcrun", "--sdk", "iphonesimulator", "--show-sdk-path"]),
            "swift": self.capture(["xcrun", "swiftc", "--version"]),
            "java": self.capture(["java", "-version"]),
            "node": self.capture(["node", "--version"]),
            "architecture": platform.machine(),
        }
        self.report["repositorySource"] = os.environ.get("GITHUB_SHA", "local")
        self.report["runId"] = os.environ.get("GITHUB_RUN_ID", "local")
        self.report["syntheticStatusBarTime"] = "09:41"
        self.report["requiredRuntime"] = LOCK["runtime"]
        self.report["inputHashes"] = {p.name: sha(p.read_bytes()) for p in sorted(HERE.iterdir()) if p.is_file()}
        runtimes = self.discover_runtimes()
        self.runtime = select_runtime(runtimes)
        types = json.loads(self.capture(["xcrun", "simctl", "list", "devicetypes", "--json"]))["devicetypes"]
        self.device_type = next((d for d in types if d["identifier"] == "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"), None)
        if not self.device_type:
            raise RuntimeError("Expected iPhone 17 Pro simulator device type is unavailable")
        save(self.output / "toolchain.json", {**self.toolchain, "runtime": self.runtime, "deviceType": self.device_type})
        self.build_fixture()

    def discover_runtimes(self):
        # Keep the actual toolchain even if the first CoreSimulator inventory stalls.
        save(self.output / "toolchain.json", self.toolchain)
        self.command("runtime-discovery", ["xcrun", "simctl", "list", "runtimes", "--json"], 180)
        return json.loads((self.output / "runtime-discovery.log").read_text())["runtimes"]

    def build_fixture(self):
        self.fixture = self.work / "StatusBarFixture.app"
        self.fixture.mkdir()
        info = {
            "CFBundleIdentifier": BUNDLE_ID, "CFBundleName": "StatusBarFixture",
            "CFBundleDisplayName": "StatusBarFixture", "CFBundleExecutable": "StatusBarFixture",
            "CFBundlePackageType": "APPL", "CFBundleVersion": "1", "CFBundleShortVersionString": "1.0",
            "CFBundleDevelopmentRegion": "en", "MinimumOSVersion": "18.0", "LSRequiresIPhoneOS": True,
            "UIDeviceFamily": [1], "UILaunchScreen": {},
            "UISupportedInterfaceOrientations": ["UIInterfaceOrientationPortrait"],
        }
        (self.fixture / "Info.plist").write_bytes(plistlib.dumps(info))
        self.command("fixture-build", ["xcrun", "--sdk", "iphonesimulator", "swiftc", "-parse-as-library", "-swift-version", "5", "-target", "arm64-apple-ios18.0-simulator", "-sdk", self.toolchain["sdkPath"], str(HERE / "Fixture.swift"), "-o", str(self.fixture / "StatusBarFixture")], 120)
        self.command("fixture-sign", ["codesign", "--force", "--sign", "-", str(self.fixture)], 30)
        self.verify_fixture()

    def verify_fixture(self):
        # Preserve the signed bytes before read-only checks, including failed checks.
        self.fixture_files = fixture_manifest(self.fixture)
        archive = self.output / "fixture.app.zip"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zipped:
            for name in self.fixture_files:
                zipped.write(self.fixture / name, self.fixture.name + "/" + name)
        identity = {"bundleId": BUNDLE_ID, "executableSha256": sha((self.fixture / "StatusBarFixture").read_bytes()), "sourceSha256": sha((HERE / "Fixture.swift").read_bytes()), "archiveSha256": sha(archive.read_bytes()), "files": self.fixture_files, "verified": False}
        save(self.output / "fixture.json", identity)
        self.command("fixture/architecture", ["lipo", "-archs", str(self.fixture / "StatusBarFixture")], 30)
        self.command("fixture/build-metadata", ["xcrun", "vtool", "-show-build", str(self.fixture / "StatusBarFixture")], 30)
        identity.update(fixture_identity(self.fixture, (self.output / "fixture/architecture.log").read_text(), (self.output / "fixture/build-metadata.log").read_text(), self.toolchain["sdk"], self.runtime["version"]))
        save(self.output / "fixture.json", identity)
        self.command("fixture/linkage", ["xcrun", "otool", "-L", str(self.fixture / "StatusBarFixture")], 30)
        self.command("fixture/signature", ["codesign", "--display", "--verbose=4", str(self.fixture)], 30)
        self.command("fixture/verify-signature", ["codesign", "--verify", "--strict", "--verbose=4", str(self.fixture)], 30)
        if fixture_manifest(self.fixture) != self.fixture_files:
            raise RuntimeError("Fixture bytes or modes changed during package verification")
        identity["verified"] = True
        save(self.output / "fixture.json", identity)
        self.report["fixture"] = identity

    def observe_install_timeout(self, name, device, started, ended):
        directory = self.output / name / "install-observations"
        directory.mkdir(parents=True)
        began = time.monotonic()
        deadline = began + OBSERVATION_SECONDS - 2  # Reserve final metadata writes.
        remaining = OBSERVATION_BYTES - OBSERVATION_METADATA_BYTES
        report = {"windowStartUTC": started, "windowEndUTC": ended, "secondsLimit": OBSERVATION_SECONDS, "bytesLimit": OBSERVATION_BYTES, "loadAverage": os.getloadavg(), "commands": []}
        queries = [
            ("processes", ["/bin/ps", "-axo", "pid=,ppid=,uid=,state=,etime=,pcpu=,pmem=,comm="], 5, 64 * 1024),
            ("memory", ["/usr/bin/vm_stat"], 5, 16 * 1024),
            ("disk", ["/bin/df", "-Pk", str(self.work)], 5, 4 * 1024),
            ("installer", ["xcrun", "simctl", "spawn", device, "log", "show", "--style", "compact", "--start", started, "--end", ended, "--info", "--predicate", 'process == "installd" OR process == "lsd"'], 10, 384 * 1024),
            ("container", ["xcrun", "simctl", "get_app_container", device, BUNDLE_ID, "app"], 5, 4 * 1024),
        ]
        for label, args, timeout, byte_limit in queries:
            try:
                record, output = observe_command(args, self.env, timeout, deadline, min(byte_limit, remaining))
                if label == "processes":
                    output = installer_processes(output)
                output = output[:min(byte_limit, remaining)]
                (directory / (label + ".log")).write_bytes(output)
                remaining -= len(output)
                record.update({"name": label, "retainedBytes": len(output)})
                report["commands"].append(record)
            except Exception as error:
                report["commands"].append({"name": label, "error": str(error)[:512]})
        report["seconds"] = round(time.monotonic() - began, 3)
        report["retainedLogBytes"] = OBSERVATION_BYTES - OBSERVATION_METADATA_BYTES - remaining
        # Reserve a separate fixed part of the total byte cap for valid metadata.
        metadata = (json.dumps(report, indent=2, sort_keys=True) + "\n").encode()
        if len(metadata) > OBSERVATION_METADATA_BYTES:
            raise RuntimeError("Installation observation metadata exceeded its reserved byte budget")
        (directory / "observations.json").write_bytes(metadata)
        self.report["installationObservations"] = {"seconds": report["seconds"], "retainedBytes": report["retainedLogBytes"] + len(metadata), "directory": str(directory.relative_to(self.output))}

    def install_fixture(self, name, device):
        if fixture_manifest(self.fixture) != self.fixture_files:
            raise RuntimeError("Fixture bytes or modes changed before installation")
        started = utc_stamp()
        result = self.command(name + "/install-fixture", ["xcrun", "simctl", "install", device, str(self.fixture)], 180, required=False)
        ended = utc_stamp()
        if result["exitCode"] != 0:
            error = name + "/install-fixture failed; see retained log (exit " + str(result["exitCode"]) + ")"
            self.report["installationFailure"] = {"error": error, "result": result, "startedAtUTC": started, "endedAtUTC": ended}
            if result["timedOut"]:
                try:
                    self.observe_install_timeout(name, device, started, ended)
                except Exception as observation_error:
                    self.report["installationObservationError"] = str(observation_error)[:512]
            raise RuntimeError(error)

    def new_simulator(self, name):
        device = self.capture(["xcrun", "simctl", "create", "StatusBar-" + name, self.device_type["identifier"], self.runtime["identifier"]])
        if not re.fullmatch(r"[A-Fa-f0-9-]{36}", device):
            raise RuntimeError("Unexpected simulator identifier")
        self.simulators.append(device)
        save(self.output / "created-simulators.json", self.simulators)
        self.command(name + "/boot", ["xcrun", "simctl", "boot", device], 30)
        self.command(name + "/boot-status", ["xcrun", "simctl", "bootstatus", device, "-b"], 180)
        return device

    def dispose_simulator(self, device):
        self.command("cleanup/" + device + "-shutdown", ["xcrun", "simctl", "shutdown", device], 30, required=False)
        self.command("cleanup/" + device + "-delete", ["xcrun", "simctl", "delete", device], 30)
        self.simulators.remove(device)

    def build_distribution(self, name, patched):
        source_identity(self.source, patched=patched)
        self.command(name + "/build", ["./gradlew", "--no-daemon", "--no-build-cache", ":maestro-cli:installDist"], 1500, cwd=self.source)
        if self.capture(["xcodebuild", "-version"]) != self.toolchain["xcode"]:
            raise RuntimeError("Xcode changed during the comparison")
        source_identity(self.source, patched=patched)
        distribution = self.work / name / "maestro"
        distribution.parent.mkdir()
        shutil.copytree(self.source / "maestro-cli/build/install/maestro", distribution)
        extracted = self.work / name / "extracted"
        self.command(name + "/extract", ["java", "--class-path", str(distribution / "lib/*"), str(HERE / "VerifyDriverExtraction.java"), str(extracted)], 60)
        self.verify_package(name, distribution, extracted, patched)
        return distribution

    def verify_package(self, name, distribution, extracted, patched):
        jars = list((distribution / "lib").glob("*.jar"))
        owners = []
        for jar in jars:
            with zipfile.ZipFile(jar) as archive:
                if "driver-iPhoneSimulator/maestro-driver-ios-config.xctestrun" in archive.namelist():
                    owners.append(jar)
        if len(owners) != 1:
            raise RuntimeError("Expected exactly one classpath owner of simulator resources")
        identities = {}
        with zipfile.ZipFile(owners[0]) as archive:
            for resource in ["maestro-driver-ios-config.xctestrun", "Debug-iphonesimulator/maestro-driver-iosUITests-Runner.zip", "Debug-iphonesimulator/maestro-driver-ios.zip"]:
                data = archive.read("driver-iPhoneSimulator/" + resource)
                built = self.source / "maestro-ios-driver/src/main/resources/driver-iPhoneSimulator" / resource
                if data != built.read_bytes():
                    raise RuntimeError("Classpath resources do not match the current source build")
                target = self.output / name / "driver-resources" / resource
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                identities[resource] = sha(data)
                if resource.endswith(".zip"):
                    with zipfile.ZipFile(target) as products:
                        for member in products.infolist():
                            if not member.is_dir():
                                actual = extracted / "Debug-iphonesimulator" / member.filename
                                actual_bytes = os.readlink(actual).encode() if stat.S_ISLNK(member.external_attr >> 16) else actual.read_bytes()
                                if products.read(member) != actual_bytes:
                                    raise RuntimeError("Actual extractor output differs from packaged build products")
                elif data != (extracted / resource).read_bytes():
                    raise RuntimeError("Extracted xctestrun differs from packaged configuration")
        cli = next(jar for jar in jars if jar.name == "maestro-cli-2.12.0.jar")
        with zipfile.ZipFile(cli) as archive:
            for index, item in enumerate(LOCK["files"]):
                embedded = "driver/ios/" + item["path"].removeprefix("maestro-ios-xctest-runner/")
                expected = item["candidateSha256"] if patched and index == 0 else item["baseSha256"]
                if sha(archive.read(embedded)) != expected:
                    raise RuntimeError("Embedded source does not match runtime build, or test scaffolding leaked")
        config = plistlib.loads((extracted / "maestro-driver-ios-config.xctestrun").read_bytes())
        targets = list(test_targets(config))
        if len(targets) != 1 or targets[0].get("OnlyTestIdentifiers"):
            raise RuntimeError("Unexpected runtime test selection")
        selection = targets[0].get("SkipTestIdentifiers", [])
        runner = extracted / "Debug-iphonesimulator/maestro-driver-iosUITests-Runner.app"
        test_bundle = runner / "PlugIns/maestro-driver-iosUITests.xctest"
        info = plistlib.loads((test_bundle / "Info.plist").read_bytes())
        if info.get("DTXcodeBuild") != self.toolchain["xcode"].split("Build version ")[-1].strip():
            raise RuntimeError("Packaged test bundle was not built by the selected Xcode")
        if info.get("DTSDKName") != "iphonesimulator" + self.toolchain["sdk"]:
            raise RuntimeError("Packaged test bundle has another simulator SDK")
        executable = test_bundle / info["CFBundleExecutable"]
        if self.capture(["lipo", "-archs", str(executable)]) != "arm64":
            raise RuntimeError("Packaged test bundle is not the requested ARM64 build")
        result = {"kind": "patched-unreleased" if patched else "unmodified-source-rebuild", "driverJarSha256": sha(owners[0].read_bytes()), "resources": identities, "testExecutableSha256": sha(executable.read_bytes()), "testSelection": selection, "testBuildMetadata": {key: info.get(key) for key in ("DTXcode", "DTXcodeBuild", "DTSDKName", "DTSDKBuild", "MinimumOSVersion")}, "jars": {jar.name: sha(jar.read_bytes()) for jar in sorted(jars)}}
        self.report[name + "Package"] = result
        save(self.output / name / "package-identity.json", result)

    def regressions(self):
        production, tests = LOCK["files"]
        self.command("apply-production", ["git", "apply", "--check", str(HERE / production["patch"])], 30, cwd=self.source)
        self.command("apply-production-patch", ["git", "apply", str(HERE / production["patch"])], 30, cwd=self.source)
        self.command("apply-test-patch", ["git", "apply", str(HERE / tests["patch"])], 30, cwd=self.source)
        try:
            source_identity(self.source, patched=True, tests=True)
            derived = self.work / "regression-build"
            self.command("regressions/build", ["xcodebuild", "build-for-testing", "-project", str(self.source / "maestro-ios-xctest-runner/maestro-driver-ios.xcodeproj"), "-scheme", "maestro-driver-ios", "-configuration", "Debug", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", str(derived), "ARCHS=arm64"], 480)
            configs = list((derived / "Build/Products").glob("*.xctestrun"))
            if len(configs) != 1:
                raise RuntimeError("Expected one regression build configuration")
            selected = select_regressions(configs[0])
            device = self.new_simulator("regressions")
            try:
                self.command("regressions/tests", ["xcodebuild", "test-without-building", "-xctestrun", str(selected), "-destination", "id=" + device, "-only-testing:maestro-driver-iosUITests/StatusBarSnapshotTests", "-parallel-testing-enabled", "NO", "-resultBundlePath", str(self.output / "regressions/results.xcresult")], 300)
            finally:
                self.dispose_simulator(device)
            observed = passed_regressions((self.output / "regressions/tests.log").read_text())
            if observed != REGRESSION_TESTS:
                raise RuntimeError("Did not observe all eight XCTest regression methods pass")
            self.report["regressions"] = {"passed": sorted(observed), "count": len(observed)}
        finally:
            self.command("remove-test-patch", ["git", "apply", "--reverse", str(HERE / tests["patch"])], 30, cwd=self.source)
            source_identity(self.source, patched=True)

    def journey(self, name, distribution):
        device = self.new_simulator(name)
        directory = self.output / name
        started = time.time()
        try:
            self.install_fixture(name, device)
            self.command(name + "/status-bar", ["xcrun", "simctl", "status_bar", device, "override", "--time", "09:41"], 30)
            result = self.command(name + "/journey", [str(distribution / "bin/maestro"), "--device", device, "test", "--format", "JUNIT", "--output", str(directory / "report.xml"), "--test-output-dir", str(directory / "flow"), str(HERE / "keyboard-transition.yaml")], 480, required=False)
        finally:
            # Only logs written by this synthetic run on the disposable host.
            log_root = Path.home() / "Library/Logs/maestro/xctest_runner_logs"
            for path in sorted(log_root.glob("*.log")):
                if path.stat().st_mtime >= started:
                    (directory / "xctest").mkdir(exist_ok=True)
                    shutil.copy2(path, directory / "xctest" / path.name)
            self.dispose_simulator(device)
        text = "\n".join(path.read_text(errors="replace") for path in directory.rglob("*.log"))
        result["signature"] = failure_signature(text)
        result["assertions"] = assertion_evidence(directory / "flow")
        save(directory / "result.json", result)
        return result

    def run(self):
        try:
            self.prepare()
            control_distribution = self.build_distribution("control", False)
            self.report["control"] = self.journey("control", control_distribution)
            self.regressions()
            patched_distribution = self.build_distribution("patched", True)
            if self.report["controlPackage"]["testSelection"] != self.report["patchedPackage"]["testSelection"]:
                raise RuntimeError("Packaged runtime test discovery changed")
            if self.report["controlPackage"]["testExecutableSha256"] == self.report["patchedPackage"]["testExecutableSha256"]:
                raise RuntimeError("Control and patched test executables are unexpectedly identical")
            self.report["candidate"] = self.journey("patched", patched_distribution)
            self.report["outcome"], code = conclusion(self.report["control"], self.report["candidate"])
        except Exception as error:
            self.report["outcome"] = "diagnostic_failed"
            primary = self.report.get("installationFailure", {}).get("error", str(error))
            self.report["error"] = primary
            if primary != str(error):
                self.report.setdefault("postInstallErrors", []).append(str(error))
            code = 1
        finally:
            for device in list(self.simulators):
                try:
                    self.dispose_simulator(device)
                except Exception as error:
                    self.report.setdefault("cleanupErrors", []).append(str(error))
            if self.report.get("cleanupErrors"):
                self.report["comparisonOutcome"] = self.report["outcome"]
                self.report["outcome"] = "diagnostic_failed"
                self.report["error"] = self.report.get("installationFailure", {}).get("error", "Simulator cleanup failed; see cleanupErrors")
                code = 1
            save(self.output / "summary.json", self.report)
        print(json.dumps({key: self.report.get(key) for key in ("outcome", "error", "nativeAcceptance")}, indent=2), flush=True)
        return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    work, output = args.work.resolve(), args.output.resolve()
    work.mkdir(parents=True, exist_ok=False)
    output.mkdir(parents=True, exist_ok=False)
    def interrupt(_signal, _frame):
        raise InterruptedError("Diagnostic interrupted")
    signal.signal(signal.SIGTERM, interrupt)
    return Diagnostic(args.source.resolve(), work, output).run()


if __name__ == "__main__":
    sys.exit(main())
