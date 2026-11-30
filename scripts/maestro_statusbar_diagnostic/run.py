#!/usr/bin/env python3
"""One synthetic, same-toolchain comparison; never a native acceptance gate."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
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
CLOCK_SELECTOR = "^0?9:41.*$"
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
        self.report["inputHashes"] = {p.name: sha(p.read_bytes()) for p in sorted(HERE.iterdir()) if p.is_file()}
        runtimes = self.discover_runtimes()
        available = [r for r in runtimes if r.get("isAvailable") and r["identifier"].startswith("com.apple.CoreSimulator.SimRuntime.iOS-")]
        if not available:
            raise RuntimeError("No available iOS simulator runtime")
        self.runtime = max(available, key=lambda r: tuple(map(int, r["version"].split("."))))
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
        save(self.output / "fixture.json", {"bundleId": BUNDLE_ID, "executableSha256": sha((self.fixture / "StatusBarFixture").read_bytes()), "sourceSha256": sha((HERE / "Fixture.swift").read_bytes())})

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
            self.command(name + "/install-fixture", ["xcrun", "simctl", "install", device, str(self.fixture)], 60)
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
            self.report["error"] = str(error)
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
                self.report["error"] = "Simulator cleanup failed; see cleanupErrors"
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
