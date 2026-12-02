#!/usr/bin/env python3
"""Set only Expo's single-key R/P/I preference before disposable farm input.

Expo dev-menu 58.0.12 exposes this Boolean in its developer settings. React
Native's separate double-R handler and MENU remain enabled. This is acceptance
isolation, not proof of the trigger of a previously observed debug reload.
"""

import os
import re
import shlex
import subprocess
import sys
import xml.etree.ElementTree as ET

PACKAGE = "eu.onesa.smartfarmer"
PREFERENCE = "keyCommandsEnabled"
PREF_FILE = "shared_prefs/expo.modules.devmenu.sharedpreferences.xml"
TEMP_FILE = PREF_FILE + ".farmer-acceptance.tmp"
MAX_BYTES = 65536

# No recovery of pending Android SharedPreferences writes: a .bak would take
# precedence over our .xml on startup. Never delete or choose that saved copy.
PATH_GUARD = f"""
set -eu
test ! -L shared_prefs
if test -e shared_prefs; then test -d shared_prefs; fi
test ! -L {PREF_FILE}
if test -e {PREF_FILE}; then test -f {PREF_FILE}; fi
test ! -e {PREF_FILE}.bak
test ! -L {PREF_FILE}.bak
test ! -e {TEMP_FILE}
test ! -L {TEMP_FILE}
"""
READ_PREFS = PATH_GUARD + f"""
if test -e {PREF_FILE}; then
  test -r {PREF_FILE}
  printf 'present\\n'
  head -c {MAX_BYTES + 1} {PREF_FILE}
else
  printf 'missing\\n'
fi
"""
WRITE_PREFS = PATH_GUARD + f"""
umask 077
mkdir -p shared_prefs
(set -C; cat > {TEMP_FILE})
chmod 600 {TEMP_FILE}
mv {TEMP_FILE} {PREF_FILE}
"""


class Refused(Exception):
    """Only fixed, nonprivate reason labels reach the caller."""


def valid_value(item):
    """Android's ordinary SharedPreferences value forms, without coercion."""
    if item.tag == "string":
        return set(item.attrib) == {"name"} and not len(item)
    if item.tag == "set":
        return (set(item.attrib) == {"name"} and not (item.text or "").strip()
                and all(child.tag == "string" and not child.attrib and not len(child)
                        and not (child.tail or "").strip() for child in item))
    if set(item.attrib) != {"name", "value"} or len(item) or (item.text or "").strip():
        return False
    value = item.get("value")
    if item.tag == "boolean":
        return value in {"true", "false"}
    if item.tag in {"int", "long"}:
        bits = 32 if item.tag == "int" else 64
        return bool(re.fullmatch(r"[+-]?[0-9]+", value)) and -(2 ** (bits - 1)) <= int(value) < 2 ** (bits - 1)
    if item.tag == "float":
        return bool(re.fullmatch(r"NaN|-?Infinity|[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", value))
    return False


class Adb:
    def __init__(self, serial=None):
        self.prefix = ["adb"] + (["-s", serial] if serial else [])

    def run(self, *args, input=None):
        try:
            result = subprocess.run(
                [*self.prefix, *args], input=input, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, timeout=15, check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            raise Refused("adb-unavailable") from None
        if result.returncode:
            raise Refused("adb-command-failed")
        return result.stdout

    def stopped(self):
        names = self.run("shell", "ps", "-A", "-o", "NAME").splitlines()
        if not names or names[0].strip() != b"NAME":
            raise Refused("process-check-unavailable")
        app = PACKAGE.encode()
        if any(name.strip() == app or name.strip().startswith(app + b":") for name in names[1:]):
            raise Refused("app-already-running")

    def prefs(self):
        # adb joins remote arguments. Quote the entire inner script so every
        # file operation executes inside run-as, never in the outer shell UID.
        data = self.run("exec-out", f"run-as {PACKAGE} sh -c {shlex.quote(READ_PREFS)}")
        state, separator, payload = data.partition(b"\n")
        if state == b"missing" and separator and not payload:
            return None
        if state != b"present" or not separator or len(payload) > MAX_BYTES:
            raise Refused("invalid-preferences")
        return payload


def patched_preferences(original):
    """Preserve other typed values; reject ambiguity instead of resetting prefs."""
    data = b"<map />" if original is None else original
    if not data or len(data) > MAX_BYTES or b"<!" in data or b"\x00" in data:
        raise Refused("invalid-preferences")
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        raise Refused("invalid-preferences") from None
    if root.tag != "map" or root.attrib or (root.text or "").strip():
        raise Refused("invalid-preferences")
    names = set()
    target = None
    for item in root:
        name = item.get("name")
        if not name or name in names or (item.tail or "").strip():
            raise Refused("invalid-preferences")
        names.add(name)
        if not valid_value(item):
            raise Refused("invalid-preferences")
        if name == PREFERENCE:
            if item.tag != "boolean":
                raise Refused("invalid-preferences")
            target = item
    if target is None:
        target = ET.SubElement(root, "boolean", {"name": PREFERENCE})
    target.set("value", "false")
    # XML reparsing normalizes literal CR to LF. Keep an original character
    # reference's CR value intact in unrelated strings and set members.
    result = ET.tostring(root, encoding="utf-8", xml_declaration=True).replace(b"\r", b"&#13;")
    if len(result) > MAX_BYTES:
        raise Refused("invalid-preferences")
    return result


def configure():
    # Existing native acceptance uses a disposable GitHub-hosted emulator.
    # Refuse a developer's attached phone or an already active application.
    if os.environ.get("CI") != "true" or os.environ.get("GITHUB_ACTIONS") != "true":
        raise Refused("disposable-runner-required")
    serial = Adb().run("get-serialno").strip()
    if not re.fullmatch(rb"emulator-[0-9]+", serial):
        raise Refused("emulator-required")
    device = Adb(serial.decode("ascii"))
    if device.run("shell", "getprop", "ro.kernel.qemu").strip() != b"1":
        raise Refused("emulator-required")
    uid = device.run("shell", "run-as", PACKAGE, "id", "-u").strip()
    if not re.fullmatch(rb"[0-9]+", uid) or int(uid) < 10000:
        raise Refused("debug-app-uid-required")
    device.stopped()
    original = device.prefs()
    updated = patched_preferences(original)
    device.stopped()
    if device.prefs() != original:
        raise Refused("preferences-changed")
    device.run("shell", "-T", f"run-as {PACKAGE} sh -c {shlex.quote(WRITE_PREFS)}", input=updated)
    device.stopped()
    if device.prefs() != updated:
        raise Refused("preference-readback-failed")


def main():
    try:
        configure()
    except Refused as error:
        print("Android farm developer-key setup refused: " + str(error), file=sys.stderr)
        return 1
    except Exception:
        # Never expose subprocess output, XML content or exception context.
        print("Android farm developer-key setup refused: unexpected-setup-error", file=sys.stderr)
        return 1
    print("Expo single-key R/P/I disabled for disposable Farmer acceptance; RN double-R and MENU unchanged.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
