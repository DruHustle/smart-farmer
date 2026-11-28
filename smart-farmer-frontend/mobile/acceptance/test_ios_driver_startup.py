"""Only failures before UI/API activity may repeat initial driver setup."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
import xml.etree.ElementTree as ET

spec = importlib.util.spec_from_file_location("startup", Path(__file__).with_name("ios-driver-startup.py"))
startup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(startup)


class DriverStartup(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.device = "11111111-2222-3333-4444-555555555555"
        self.trace = self.root / "ios-login"
        self.trace.mkdir()
        (self.root / "proxy.log").write_text("Native acceptance network proxy ready.\n")
        (self.trace / "xctest_runner_1.log").write_text(f"-destination platform=iOS Simulator,id:{self.device},\n")
        self.start = f"xcTestDriverStatusCheck: [Start] Perform XCUITest driver status check on {self.device}"
        self.failure = f"xcTestDriverStatusCheck: [Failed] Perform XCUITest driver status check on {self.device}, exception: java.net.ConnectException: Failed to connect to /127.0.0.1:7001"
        (self.trace / "maestro.log").write_text(self.start + "\n" + self.failure + "\n")

    def eligible(self):
        return startup.failed_before_test(self.root, "ios-login", self.device)

    def tablet_ax_startup(self):
        folder = self.root / "ipad-large-font"
        folder.mkdir(exist_ok=True)
        runner = (
            "maestro-driver-iosUITests-Runner encountered an error "
            "(The test runner failed to initialize for UI testing. "
            "(Underlying Error: Timed out waiting for AX loaded notification))\n"
            '** TEST EXECUTE FAILED **\n'
            'Failed to initialize for UI testing: Error Domain=XCTDaemonErrorDomain Code=18 '
            '"Timed out waiting for AX loaded notification"\n'
        )
        driver = (
            f"INFO Selected device {self.device} using port 7001 with execution plan "
            "ExecutionPlan(flowsToRun=[/fixture/smart-farmer-frontend/mobile/acceptance/login.yaml], "
            "sequence=FlowSequence(flows=[]))\n"
            "INFO Running command line operation: [xcodebuild, test-without-building, "
            f"-xctestrun, /fixture/driver.xctestrun, -destination, id={self.device}, "
            "-derivedDataPath, /fixture/build]\n"
            + self.start + "\n" + self.failure + "\n"
        )
        (folder / "xctest_runner_1.log").write_text(runner)
        (folder / "maestro.log").write_text(driver)
        return folder, runner, driver

    def tablet_eligible(self):
        return startup.failed_before_test(self.root, "ipad-large-font", self.device)

    def test_tablet_ax_loaded_timeout_is_recoverable_before_the_first_command(self):
        folder, _, _ = self.tablet_ax_startup()
        self.assertTrue(self.tablet_eligible())
        self.assertFalse(startup.failed_before_test(self.root, "ipad-large-font"))
        self.assertFalse(startup.failed_before_test(self.root, "ios-reconcile-login", self.device))
        (self.trace / "xctest_runner_1.log").unlink()
        (self.trace / "maestro.log").unlink()
        self.trace.rmdir()
        folder.rename(self.trace)
        self.assertFalse(self.eligible())

    def test_tablet_ax_loaded_timeout_requires_the_same_initial_plan_and_transport(self):
        folder, _, driver = self.tablet_ax_startup()
        other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        alternatives = [
            driver.replace(f"Selected device {self.device}", f"Selected device {other}"),
            driver.replace(f"id={self.device}", f"id={other}"),
            driver.replace("/acceptance/login.yaml", "/acceptance/credentials.yaml"),
            driver.replace("login.yaml]", "login.yaml,/fixture/credentials.yaml]"),
            driver.replace("Selected device", "Another device"),
            driver.replace("-destination,", "-other-option,"),
            driver.replace("using port 7001", "using port 7002"),
            driver.replace(self.failure, self.failure.replace("7001", "7002")),
            driver + driver.splitlines()[0] + "\n",
            driver + driver.splitlines()[1] + "\n",
            driver + "xcTestDriverStatusCheck: [Success] driver answered\n" + self.failure + "\n",
        ]
        for value in alternatives:
            with self.subTest(driver=value):
                (folder / "maestro.log").write_text(value)
                self.assertFalse(self.tablet_eligible())

    def test_tablet_ax_loaded_timeout_requires_the_exact_xctest_failure(self):
        folder, runner, _ = self.tablet_ax_startup()
        for value in [runner.replace("Code=18", "Code=19"),
                      runner.replace("AX loaded notification", "an app response"),
                      runner.replace("The test runner failed to initialize for UI testing.", "App launch failed."),
                      runner.replace("** TEST EXECUTE FAILED **", "** TEST SUCCEEDED **")]:
            with self.subTest(runner=value):
                (folder / "xctest_runner_1.log").write_text(value)
                self.assertFalse(self.tablet_eligible())

    def test_tablet_ax_loaded_timeout_never_replays_ui_or_api_activity(self):
        folder, _, _ = self.tablet_ax_startup()
        for path in [folder / "commands.json", folder / "manifest.json", folder / "screen.png",
                     self.root / "ipad-large-font.xml"]:
            with self.subTest(path=path.name):
                path.write_text("observed")
                self.assertFalse(self.tablet_eligible())
                path.unlink()
        for request in ['{"method":"GET","route":"other"}',
                        '{"method":"POST","route":"/v1/sessions"}']:
            (self.root / "proxy.log").write_text("Native acceptance network proxy ready.\n[native-proxy] " + request + "\n")
            self.assertFalse(self.tablet_eligible())

    def test_connection_refused_before_any_ui_is_eligible(self):
        self.assertTrue(self.eligible())
        self.trace.rename(self.root / "ipad-large-font")
        self.assertTrue(startup.failed_before_test(self.root, "ipad-large-font", self.device))

    def test_active_startup_flow_transport_failure_restarts_only_before_input(self):
        label = "ipad-large-font"
        suite = ET.Element("testsuite", device="iPad - iOS 26.4 - " + self.device)
        report = ET.Element("testsuites")
        report.append(suite)
        case = ET.SubElement(suite, "testcase", file="smart-farmer-frontend/mobile/acceptance/login.yaml")
        failure = ET.SubElement(case, "failure")
        failure.text = ("maestro.DeviceUnreachableException: Device became unreachable during setPermissions\n"
                        "Caused by: java.net.ConnectException: Failed to connect to /127.0.0.1:50560\n"
                        "Caused by: java.net.ConnectException: Connection refused")
        ET.ElementTree(report).write(self.root / (label + ".xml"))
        events = [
            (0, "defineVariablesCommand", "COMPLETED", {}),
            (0, "applyConfigurationCommand", "COMPLETED", {}),
            (0, "runFlowCommand", "RUNNING", {"sourceDescription": "open-fixture-app.yaml"}),
            (1, "tapOnElement", "RUNNING", {"selector": {"textRegex": "Continue"}}),
        ]
        trace = [{"command": {kind: data}, "metadata": {"depth": depth, "status": status}}
                 for depth, kind, status, data in events]
        path = self.root / label / "login" / "commands.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(trace))
        self.assertTrue(startup.failed_before_test(self.root, label, self.device))
        self.assertFalse(startup.failed_before_test(self.root, label, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"))
        ready = "Native acceptance network proxy ready.\n"
        for method, route, allowed in [("GET", "other", True), ("POST", "/v1/sessions", False),
                                       ("GET", "/v1/farms", False), ("POST", "other", False)]:
            event = json.dumps({"method": method, "route": route})
            (self.root / "proxy.log").write_text(ready + "[native-proxy] " + event + "\n")
            self.assertEqual(startup.failed_before_test(self.root, label, self.device), allowed)
        (self.root / "proxy.log").write_text(ready)
        trace[2]["metadata"]["status"] = "COMPLETED"
        path.write_text(json.dumps(trace))
        self.assertFalse(startup.failed_before_test(self.root, label, self.device))
        trace[2]["metadata"]["status"] = "RUNNING"
        path.write_text(json.dumps(trace + [{"command": {"runFlowCommand": {"sourceDescription": "credentials.yaml"}},
                                             "metadata": {"depth": 0, "status": "RUNNING"}}]))
        self.assertFalse(startup.failed_before_test(self.root, label, self.device))

    def test_commands_reports_or_screenshots_forbid_replay(self):
        for path in [self.trace / "commands.json", self.trace / "manifest.json", self.trace / "screen.png", self.root / "ios-login.xml"]:
            with self.subTest(path=path.name):
                path.write_text("observed")
                self.assertFalse(self.eligible())
                path.unlink()

    def test_any_api_activity_forbids_replay(self):
        (self.root / "proxy.log").write_text('Native acceptance network proxy ready.\n[native-proxy] {"method":"GET"}\n')
        self.assertFalse(self.eligible())

    def test_answered_driver_then_transport_loss_forbids_replay(self):
        (self.trace / "maestro.log").write_text(self.start + "\nxcTestDriverStatusCheck: [Success] driver answered\n" + self.failure)
        self.assertFalse(self.eligible())

    def test_different_simulator_cannot_authorize_replay(self):
        self.assertFalse(startup.failed_before_test(self.root, "ios-login", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"))

    def test_later_login_is_never_an_initial_startup(self):
        self.assertFalse(startup.failed_before_test(self.root, "ios-reconcile-login", self.device))


if __name__ == "__main__":
    unittest.main()
