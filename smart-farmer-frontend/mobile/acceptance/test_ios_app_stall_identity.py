"""Actual Darwin libproc identity reads against a disposable owned process."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(sys.platform == "darwin", "requires the actual Darwin SDK and libproc")
class AppStallIdentityTest(unittest.TestCase):
    def test_identity_binds_the_owned_pid_and_executable_without_private_output(self):
        source = Path(__file__).with_name("darwin-thread-probe.c")
        with tempfile.TemporaryDirectory(prefix="farmer-app-identity-") as temporary:
            root = Path(temporary).resolve()
            reader, fixture_source, fixture = root / "reader", root / "fixture.c", root / "fixture"
            fixture_source.write_text("#include <unistd.h>\nint main(void) { char value; return read(0, &value, 1) < 0; }\n")
            for args in [
                [str(source), "-lproc", "-o", str(reader)],
                [str(fixture_source), "-o", str(fixture)],
            ]:
                subprocess.run(["/usr/bin/xcrun", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", *args],
                               check=True, timeout=30, capture_output=True)
            with subprocess.Popen([str(fixture)], stdin=subprocess.PIPE,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as child:
                try:
                    def identify(pid, executable):
                        result = subprocess.run([str(reader), "app-identity", str(pid), executable],
                                                check=True, timeout=2, capture_output=True, text=True)
                        self.assertEqual(result.stderr, "")
                        self.assertNotIn(str(root), result.stdout)
                        return json.loads(result.stdout)

                    value = identify(child.pid, str(fixture))
                    self.assertEqual(set(value), {"reason", "pid", "uid", "startSeconds", "startMicros"})
                    self.assertEqual(value["reason"], "ready")
                    self.assertEqual(value["pid"], str(child.pid))
                    self.assertEqual(value["uid"], str(os.getuid()))
                    self.assertGreater(int(value["startSeconds"]), 0)
                    self.assertGreaterEqual(int(value["startMicros"]), 0)
                    self.assertLess(int(value["startMicros"]), 1000000)
                    self.assertEqual(identify(child.pid, str(root / "different")), {"reason": "identity_mismatch"})
                    self.assertEqual(identify(child.pid, "relative"), {"reason": "invalid_input"})
                    self.assertEqual(identify(1, str(fixture)), {"reason": "invalid_input"})
                    self.assertEqual(identify("01", str(fixture)), {"reason": "invalid_input"})
                    child.stdin.close()
                    child.wait(timeout=2)
                    self.assertNotEqual(identify(child.pid, str(fixture))["reason"], "ready")
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=2)


if __name__ == "__main__":
    unittest.main()
