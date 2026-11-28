import contextlib
import importlib.util
import io
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("expo_key_setup", HERE / "android-expo-key-commands.py")
SETUP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SETUP)
HOST_RUN = subprocess.run
PRIVATE = "private-fixture-must-never-appear-in-output"


class DisposableAdb:
    """Emulate adb's remote argument joining; execute its file scripts in isolation."""
    def __init__(self, directory):
        self.directory = Path(directory)
        self.file = self.directory / SETUP.PREF_FILE
        self.calls = []
        self.serial = b"emulator-5554\n"
        self.qemu = b"1\n"
        self.uid = b"10123\n"
        self.process = None
        self.process_at = 1
        self.process_checks = 0
        self.reads = 0
        self.writes = 0
        self.fail = None
        self.change_before_write = False
        self.corrupt_readback = False

    def seed(self, data):
        self.file.parent.mkdir(exist_ok=True)
        self.file.write_bytes(data)

    def run(self, command, **kwargs):
        self.calls.append(command)
        if command == ["adb", "get-serialno"]:
            return subprocess.CompletedProcess(command, 0, self.serial, b"")
        if command[:3] != ["adb", "-s", "emulator-5554"]:
            raise AssertionError("device selection changed")
        args = command[3:]
        kind = "other"
        data = b""
        if args == ["shell", "getprop", "ro.kernel.qemu"]:
            kind, data = "qemu", self.qemu
        elif args == ["shell", "run-as", SETUP.PACKAGE, "id", "-u"]:
            kind, data = "uid", self.uid
        elif args == ["shell", "ps", "-A", "-o", "NAME"]:
            self.process_checks += 1
            kind, data = "ps", b"NAME\ninit\ncom.android.systemui\n"
            if self.process and self.process_checks >= self.process_at:
                data += self.process.encode() + b"\n"
        else:
            kind = "read" if args[0] == "exec-out" else "write"
            if kind == "read":
                self.reads += 1
                if self.change_before_write and self.reads == 2:
                    self.seed(b'<map><string name="different">preserve</string></map>')
            else:
                self.writes += 1
            if self.fail == kind:
                return subprocess.CompletedProcess(command, 1, PRIVATE.encode(), PRIVATE.encode())
            # adb concatenates remote arguments; the complete inner script must
            # remain one sh -c argument, inside the exact app's run-as boundary.
            remote = shlex.split(" ".join(args[1:] if kind == "read" else args[2:]))
            if len(remote) != 5 or remote[:4] != ["run-as", SETUP.PACKAGE, "sh", "-c"]:
                raise AssertionError("file command escaped app UID boundary")
            result = HOST_RUN(remote[2:], cwd=self.directory, **kwargs)
            if kind == "write" and self.corrupt_readback and result.returncode == 0:
                self.seed(b'<map><boolean name="keyCommandsEnabled" value="true" /></map>')
            return result
        if self.fail == kind:
            return subprocess.CompletedProcess(command, 1, PRIVATE.encode(), PRIVATE.encode())
        return subprocess.CompletedProcess(command, 0, data, b"")


class ExpoKeySetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.adb = DisposableAdb(self.temp.name)

    def invoke(self, environment=None):
        output, errors = io.StringIO(), io.StringIO()
        env = {"CI": "true", "GITHUB_ACTIONS": "true"}
        if environment:
            env.update(environment)
        with patch.dict(os.environ, env), patch.object(SETUP.subprocess, "run", self.adb.run), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            result = SETUP.main()
        text = output.getvalue() + errors.getvalue()
        self.assertNotIn(PRIVATE, text)
        return result, text

    def test_fresh_store_is_bound_to_debug_emulator_and_app_uid(self):
        result, text = self.invoke()
        self.assertEqual(result, 0, text)
        self.assertEqual(self.adb.file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(ET.parse(self.adb.file).getroot()[0].attrib,
                         {"name": "keyCommandsEnabled", "value": "false"})
        self.assertIn("RN double-R and MENU unchanged", text)

    def test_other_types_and_private_values_survive_and_second_setup_is_idempotent(self):
        self.adb.seed(('''<map><boolean name="keyCommandsEnabled" value="true" />
          <boolean name="showFab" value="true" /><int name="count" value="3" />
          <long name="long" value="12345678901" /><float name="scale" value="1.25" />
          <string name="private">''' + PRIVATE + ''' &amp; preserved</string>
          <set name="choices"><string>one</string><string>two</string></set></map>''').encode())
        before = {e.get("name"): ET.tostring(e) for e in ET.parse(self.adb.file).getroot()
                  if e.get("name") != SETUP.PREFERENCE}
        self.assertEqual(self.invoke()[0], 0)
        first = self.adb.file.read_bytes()
        after = {e.get("name"): ET.tostring(e) for e in ET.parse(self.adb.file).getroot()
                 if e.get("name") != SETUP.PREFERENCE}
        self.assertEqual(before, after)
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(first, self.adb.file.read_bytes())

    def test_non_disposable_context_never_calls_adb(self):
        self.assertEqual(self.invoke({"GITHUB_ACTIONS": "false"})[0], 1)
        self.assertEqual(self.adb.calls, [])

    def test_actual_xml_round_trip_preserves_character_values(self):
        original = '''<map>
          <string name="unrelated">CR:&#13; LF:&#10; tab:&#9; entities:&amp;&lt;&gt;&quot;&apos; Unicode:é🌱</string>
          <string name="empty"></string>
          <set name="choices"><string>CR&#13;LF&#10;tab&#9;é🌱</string><string>&amp;&lt;&gt;</string></set>
          <string name="key&#13;&#10;&#9;é">value</string>
        </map>'''.encode()
        def values(data):
            return {item.get("name"): (item.tag, item.text, [child.text for child in item])
                    for item in ET.fromstring(data) if item.get("name") != SETUP.PREFERENCE}
        before = values(original)
        self.adb.seed(original)
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(values(self.adb.file.read_bytes()), before)
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(values(self.adb.file.read_bytes()), before)

    def test_physical_or_non_qemu_target_is_refused_without_write(self):
        self.adb.serial = b"physical-device\n"
        self.assertEqual(self.invoke()[0], 1)
        self.adb.serial = b"emulator-5554\n"
        self.adb.qemu = b"0\n"
        self.assertEqual(self.invoke()[0], 1)
        self.assertEqual(self.adb.writes, 0)

    def test_non_debuggable_or_root_identity_is_refused(self):
        self.adb.fail = "uid"
        self.assertEqual(self.invoke()[0], 1)
        self.adb.fail, self.adb.uid = None, b"0\n"
        self.assertEqual(self.invoke()[0], 1)
        self.assertEqual(self.adb.writes, 0)

    def test_main_or_child_process_prevents_any_preference_mutation(self):
        for process in [SETUP.PACKAGE, SETUP.PACKAGE + ":worker"]:
            with self.subTest(process=process):
                self.adb.process = process
                self.assertEqual(self.invoke()[0], 1)
                self.assertEqual(self.adb.writes, 0)

    def test_process_starting_during_preflight_is_refused(self):
        self.adb.process, self.adb.process_at = SETUP.PACKAGE, 2
        self.assertEqual(self.invoke()[0], 1)
        self.assertEqual(self.adb.writes, 0)

    def test_invalid_ambiguous_or_wrong_type_preferences_are_not_overwritten(self):
        cases = [b"", b"<map>", b"<other />", b"x" * 65537,
                 b'<!DOCTYPE map [<!ENTITY secret "private">]><map/>',
                 b'<map><boolean name="keyCommandsEnabled" value="true" />'
                 b'<boolean name="keyCommandsEnabled" value="false" /></map>',
                 b'<map><string name="keyCommandsEnabled">false</string></map>',
                 b'<map><boolean name="keyCommandsEnabled" value="FALSE" /></map>',
                 b'<map><int name="other" value="not-an-integer" /></map>',
                 b'<map><int name="other" value="2147483648" /></map>',
                 b'<map><set name="other"><int value="1" /></set></map>',
                 b'<map><string name="same">one</string><int name="same" value="1" /></map>']
        for original in cases:
            with self.subTest(case=cases.index(original)):
                self.adb.seed(original)
                self.assertEqual(self.invoke()[0], 1)
                self.assertEqual(self.adb.file.read_bytes(), original)
                self.assertEqual(self.adb.writes, 0)

    def test_backup_or_partial_write_is_preserved_and_refused(self):
        for suffix in [".bak", ".farmer-acceptance.tmp"]:
            with self.subTest(suffix=suffix):
                self.adb.seed(b"<map />")
                extra = Path(str(self.adb.file) + suffix)
                extra.write_text(PRIVATE)
                self.assertEqual(self.invoke()[0], 1)
                self.assertEqual(extra.read_text(), PRIVATE)
                self.assertEqual(self.adb.writes, 0)
                extra.unlink()

    def test_preference_file_directory_or_backup_symlink_is_refused(self):
        for target in [SETUP.PREF_FILE, "shared_prefs", SETUP.PREF_FILE + ".bak"]:
            with self.subTest(target=target), tempfile.TemporaryDirectory() as directory:
                self.adb = DisposableAdb(directory)
                destination = Path(directory) / target
                destination.parent.mkdir(exist_ok=True)
                destination.symlink_to(Path(directory) / "missing-private-target")
                self.assertEqual(self.invoke()[0], 1)
                self.assertTrue(destination.is_symlink())
                self.assertEqual(self.adb.writes, 0)

    def test_failed_read_is_not_treated_as_missing_preferences(self):
        self.adb.fail = "read"
        self.assertEqual(self.invoke()[0], 1)
        self.assertFalse(self.adb.file.exists())
        self.assertEqual(self.adb.writes, 0)

    def test_changed_preferences_are_preserved_without_overwrite(self):
        self.adb.change_before_write = True
        self.assertEqual(self.invoke()[0], 1)
        self.assertIn(b"different", self.adb.file.read_bytes())
        self.assertEqual(self.adb.writes, 0)

    def test_failed_write_never_reports_success_or_retries(self):
        self.adb.fail = "write"
        result, text = self.invoke()
        self.assertEqual(result, 1)
        self.assertNotIn("disabled", text)
        self.assertEqual(self.adb.writes, 1)

    def test_readback_mismatch_fails_without_rewriting_or_relaunching(self):
        self.adb.corrupt_readback = True
        result, text = self.invoke()
        self.assertEqual(result, 1)
        self.assertIn("preference-readback-failed", text)
        self.assertEqual(self.adb.writes, 1)
        self.assertFalse(any("am" in command for command in self.adb.calls))

    def test_unexpected_exception_never_prints_private_context(self):
        with patch.object(SETUP, "configure", side_effect=ValueError(PRIVATE)):
            result, text = self.invoke()
        self.assertEqual(result, 1)
        self.assertIn("unexpected-setup-error", text)

    def test_only_farm_calls_setup_after_install_before_first_launch(self):
        source = (HERE / "android.sh").read_text()
        setup = source.index('python3 -B "$NATIVE_DIR/acceptance/android-expo-key-commands.py"')
        self.assertLess(source.index("adb install -r"), setup)
        self.assertLess(setup, source.index("adb shell am start"))
        self.assertLess(setup, source.index("maestro test"))
        self.assertNotIn("android-expo-key-commands", (HERE / "onesa/device.sh").read_text())


if __name__ == "__main__":
    unittest.main()
