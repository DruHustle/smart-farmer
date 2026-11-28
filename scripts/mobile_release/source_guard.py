"""Bind packaging to tracked source and narrowly scoped native preparation edits."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess


# Farmer's reviewed package-lock pins React Native0.88.1. Its CocoaPods helper
# always merges these core privacy inputs into the tracked app manifest. A
# dependency update or a new Pod reason needs a reviewed contract update; do not
# accept arbitrary plist edits just because pod install touched the file.
REACT_NATIVE_PRIVACY_VERSION = "0.88.1"
REACT_NATIVE_PRIVACY_INTEGRITY = "sha512-wajWcLZ93GCN7k4Uwh4CS4L2Ah8ohcvkOXnvIYmh4Yvuqho5j3APZ9qozK+nQrHWSgauq4h8D3HN5DKK84SrHA=="
REACT_NATIVE_PRIVACY_FILES = {
    "scripts/cocoapods/privacy_manifest_utils.rb": "907d7427b2bf2f27774ef09739f3241bec2458e89c2d8aa95f0d1277743df823",
    "React/Resources/PrivacyInfo.xcprivacy": "7c08969e459621a6ecec043ccdb9012651f185811945f75517c623dae2e11627",
    "ReactCommon/react/timing/PrivacyInfo.xcprivacy": "23ddfa062a6d4392e65882d151fdececbd29904a227ad8918c0144ebc777ee61",
}
PRIVACY_APIS = "NSPrivacyAccessedAPITypes"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(root, *args):
    result = subprocess.run(["git", *args], cwd=root, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=180)
    require(result.returncode == 0, "Source verification could not read Git state")
    return result.stdout


def generated_path(config, path):
    mobile = config["mobilePath"] + "/"
    if config.get("generatedNative") and any(path.startswith(mobile + platform + "/") for platform in ("android", "ios")):
        return True
    # CocoaPods creates these inputs in repositories that do not commit them.
    return path == mobile + "ios/Podfile.lock" or path.startswith(mobile + "ios/" + config["scheme"] + ".xcworkspace/")


def privacy_path(config):
    if config["framework"] == "expo":
        return config["mobilePath"] + "/ios/" + config["scheme"] + "/PrivacyInfo.xcprivacy"
    return None


def privacy_plist(data):
    require(0 < len(data) <= 256 * 1024, "Privacy manifest exceeds review bounds")
    try:
        value = plistlib.loads(data)
    except (ValueError, TypeError, OverflowError, plistlib.InvalidFileException):
        raise ValueError("Privacy manifest is not a valid plist") from None
    require(isinstance(value, dict), "Privacy manifest must be a dictionary")
    return value


def privacy_apis(value):
    entries = value.get(PRIVACY_APIS, [])
    require(isinstance(entries, list) and len(entries) <= 50, "Invalid privacy API declarations")
    result = {}
    for entry in entries:
        require(isinstance(entry, dict)
                and set(entry) == {"NSPrivacyAccessedAPIType", "NSPrivacyAccessedAPITypeReasons"},
                "Unexpected privacy API record fields")
        kind, reasons = entry["NSPrivacyAccessedAPIType"], entry["NSPrivacyAccessedAPITypeReasons"]
        require(isinstance(kind, str) and re.fullmatch(r"NSPrivacyAccessedAPICategory[A-Za-z0-9]+", kind)
                and kind not in result, "Invalid or duplicate privacy API type")
        require(isinstance(reasons, list) and 0 < len(reasons) <= 100
                and all(isinstance(reason, str) and re.fullmatch(r"[A-Z0-9]{4}\.[1-9][0-9]*", reason) for reason in reasons)
                and len(set(reasons)) == len(reasons), "Invalid or duplicate privacy API reason")
        result[kind] = set(reasons)
    return result


def validate_privacy_aggregation(config, root, expected, actual, path):
    before, after = expected["files"].get(path), actual["files"].get(path)
    require(before and after and before["mode"] == after["mode"] == "100644",
            "Privacy preparation may not delete, replace or change the manifest mode")
    original = privacy_plist(git(root, "show", expected["sourceSha"] + ":" + path))
    prepared = privacy_plist((root / path).read_bytes())
    # Binary plist normalization preserves value types, including bool versus
    # integer; Python dictionary equality alone would wrongly treat True as1.
    unchanged = lambda value: plistlib.dumps({key: item for key, item in value.items() if key != PRIVACY_APIS},
                                             fmt=plistlib.FMT_BINARY, sort_keys=True)
    require(unchanged(original) == unchanged(prepared),
            "CocoaPods may not change app privacy collection, tracking or other declarations")
    required = privacy_apis(original)
    mobile = root / config["mobilePath"]
    locked = json.loads((mobile / "package-lock.json").read_text()).get("packages", {}).get("node_modules/react-native", {})
    dependency = mobile / "node_modules/react-native"
    installed = json.loads((dependency / "package.json").read_text())
    require(locked.get("version") == installed.get("version") == REACT_NATIVE_PRIVACY_VERSION
            and locked.get("integrity") == REACT_NATIVE_PRIVACY_INTEGRITY,
            "React Native privacy aggregation inputs need renewed source review")
    inputs = []
    for name, expected_hash in REACT_NATIVE_PRIVACY_FILES.items():
        target = dependency / name
        require(target.is_file() and not target.is_symlink() and target.resolve().is_relative_to(mobile.resolve()),
                "Privacy aggregation input must be a regular local dependency file")
        data = target.read_bytes()
        require(hashlib.sha256(data).hexdigest() == expected_hash,
                "React Native privacy aggregation input differs from the reviewed dependency")
        inputs.append({"path": name, "sha256": expected_hash})
        if name.endswith(".xcprivacy"):
            for kind, reasons in privacy_apis(privacy_plist(data)).items():
                required.setdefault(kind, set()).update(reasons)
    require(privacy_apis(prepared) == required,
            "Prepared privacy API reasons must preserve existing declarations and equal the reviewed aggregation")
    return {"version": REACT_NATIVE_PRIVACY_VERSION, "inputs": inputs,
            "apiTypes": sorted(required)}


def snapshot(config, root):
    source = git(root, "rev-parse", "HEAD").decode().strip()
    require(not git(root, "diff", "--cached", "--name-only", "-z").strip(), "Git index changed during packaging")
    untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z").decode().split("\0")
    require(all(not path or generated_path(config, path) for path in untracked),
            "Unexpected untracked source appeared during packaging")
    files = {}
    for entry in git(root, "ls-tree", "-r", "-z", "HEAD").split(b"\0"):
        if not entry:
            continue
        metadata, encoded_path = entry.split(b"\t", 1)
        mode, kind, _ = metadata.decode().split()
        path = encoded_path.decode()
        require(kind == "blob" and mode in {"100644", "100755", "120000"}, "Unsupported source tree entry")
        target = root / path
        if not target.exists() and not target.is_symlink():
            files[path] = None
        elif target.is_symlink():
            files[path] = {"mode": "120000", "sha256": hashlib.sha256(os.fsencode(os.readlink(target))).hexdigest()}
        else:
            require(target.is_file(), "Tracked source changed file type")
            actual_mode = "100755" if target.stat().st_mode & stat.S_IXUSR else "100644"
            with target.open("rb") as stream:
                files[path] = {"mode": actual_mode, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}
    return {"schema": 1, "sourceSha": source, "files": files}


def initialize(config, work, root):
    require(not git(root, "diff", "HEAD", "--name-only", "-z").strip(), "Tracked source is not clean")
    value = snapshot(config, root)
    value["transforms"] = []
    (work / "source-state.json").write_text(json.dumps(value, sort_keys=True) + "\n")


def verify(config, work, root, *, stage=None, allowed=()):
    path = work / "source-state.json"
    expected = json.loads(path.read_text())
    actual = snapshot(config, root)
    require(expected.get("schema") == 1 and expected.get("sourceSha") == actual["sourceSha"]
            and set(expected.get("files", {})) == set(actual["files"]), "Prepared source identity changed")
    changed = {name for name, value in actual["files"].items() if value != expected["files"][name]}
    privacy = privacy_path(config)
    privacy_evidence = None
    if privacy in changed:
        require(stage == "pods" and privacy in allowed, "Privacy aggregation is permitted only at the CocoaPods checkpoint")
        privacy_evidence = validate_privacy_aggregation(config, root, expected, actual, privacy)
    require(changed <= set(allowed), "Source changed outside the authorized native preparation: " + ", ".join(sorted(changed - set(allowed))[:8]))
    if changed:
        require(stage, "Source mutation requires a named native preparation step")
        expected["files"] = actual["files"]
        transform = {"stage": stage, "paths": sorted(changed)}
        if privacy_evidence is not None:
            transform["privacyAggregation"] = privacy_evidence
        expected["transforms"].append(transform)
        path.write_text(json.dumps(expected, sort_keys=True) + "\n")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def project_path(config):
    target = "App/App.xcodeproj" if config["framework"] == "capacitor" else config["scheme"] + ".xcodeproj"
    return config["mobilePath"] + "/ios/" + target + "/project.pbxproj"


def preparation_paths(config, platform, stage):
    mobile = config["mobilePath"] + "/"
    if stage == "native-sync":
        if config["framework"] == "capacitor":
            return ([mobile + "android/app/capacitor.build.gradle", mobile + "android/capacitor.settings.gradle"]
                    if platform == "android" else [mobile + "ios/App/CapApp-SPM/Package.swift"])
        # Drone's existing generator replaces exactly its tracked placeholder.
        return [mobile + platform + "/README.md"] if config.get("generatedNative") else []
    if stage == "pods":
        require(platform == "ios", "CocoaPods preparation applies only to iOS")
        paths = [project_path(config), mobile + "ios/Podfile.lock",
                 mobile + "ios/" + config["scheme"] + ".xcworkspace/contents.xcworkspacedata"]
        if privacy_path(config):
            paths.append(privacy_path(config))
        return paths
    require(stage == "verify", "Unknown native preparation checkpoint")
    return []
