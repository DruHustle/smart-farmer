"""Bind packaging to tracked source and narrowly scoped native preparation edits."""
import argparse
import hashlib
import json
import os
import plistlib
import re
import stat
import subprocess
from pathlib import Path

# Bind CocoaPods privacy aggregation to every reviewed contributing dependency.
# The manifest/podspec/helper hashes and npm identities are in privacy-inputs.json.
PRIVACY_APIS = "NSPrivacyAccessedAPITypes"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(root, *args):
    result = subprocess.run(["git", *args], cwd=root, capture_output=True,
                            check=False, timeout=180)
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
    class UniqueKeys(dict):
        def __setitem__(self, key, value):
            require(key not in self, "Privacy manifest contains duplicate dictionary keys")
            super().__setitem__(key, value)
    try:
        value = plistlib.loads(data, dict_type=UniqueKeys)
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


def regular_privacy_file(root, name):
    """Do not follow dependency or manifest links, including parent directories."""
    relative = Path(name)
    require(not relative.is_absolute() and ".." not in relative.parts, "Invalid privacy input path")
    target = root
    for part in relative.parts:
        target = target / part
        require(not target.is_symlink(), "Privacy input must not contain symlinks")
    require(target.is_file() and not target.stat().st_mode & 0o111,
            "Privacy input must be a regular non-executable file")
    return target


def load_privacy_inputs():
    return json.loads(Path(__file__).with_name("privacy-inputs.json").read_text())


def reviewed_privacy_inputs(config, root):
    contract = load_privacy_inputs()
    require(contract.get("schema") == 1
            and all(config.get(key) == value for key, value in contract["target"].items()),
            "Privacy aggregation contract does not match this native product")
    lockfile = regular_privacy_file(root, config["mobilePath"] + "/package-lock.json")
    locked = json.loads(lockfile.read_text()).get("packages", {})
    required, evidence = {}, []
    for package, pin in contract["packages"].items():
        metadata = regular_privacy_file(root, config["mobilePath"] + "/" + package + "/package.json")
        installed = json.loads(metadata.read_text())
        require(locked.get(package, {}).get("version") == installed.get("version") == pin["version"]
                and installed.get("name") == pin["name"]
                and locked.get(package, {}).get("integrity") == pin["integrity"],
                "Privacy aggregation inputs need renewed source review: " + package)
        inputs = []
        for name, expected_hash in pin["files"].items():
            target = regular_privacy_file(root, config["mobilePath"] + "/" + package + "/" + name)
            data = target.read_bytes()
            require(hashlib.sha256(data).hexdigest() == expected_hash,
                    "Privacy aggregation input differs from the reviewed dependency: " + package + "/" + name)
            inputs.append({"path": name, "sha256": expected_hash})
            if name.endswith(".xcprivacy"):
                for kind, reasons in privacy_apis(privacy_plist(data)).items():
                    required.setdefault(kind, set()).update(reasons)
        evidence.append({"package": package, "version": pin["version"], "integrity": pin["integrity"], "inputs": inputs})
    return required, evidence


def reviewed_privacy_profile(config, root, *, selected=False):
    """Qualify the locked precompiled profile, never infer it from available files."""
    profile = load_privacy_inputs()["profile"]
    require(profile["id"] == "expo-filesystem-precompiled-58.0.13",
            "Unsupported privacy aggregation profile needs source review")
    for name in ("EXPO_USE_PRECOMPILED_MODULES", "RCT_USE_PREBUILT_RNCORE", "RCT_USE_RN_DEP"):
        require(os.environ.get(name) in (None, "1"),
                "Source or fallback privacy profile is not qualified: " + name)
    for name in ("EXPO_PRECOMPILED_MODULES_PATH", "EXPO_PRECOMPILED_MODULES_BASE_URL", "EXPO_USE_SOURCE_MODULES"):
        require(name not in os.environ, "Custom privacy build profile is not qualified: " + name)
    require(os.environ.get("EXPO_PRECOMPILED_FLAVOR") in (None, "debug"),
            "Custom initial precompiled flavor needs source review")

    mobile = config["mobilePath"] + "/"

    def pinned(name, expected):
        path = regular_privacy_file(root, mobile + name)
        require(hashlib.sha256(path.read_bytes()).hexdigest() == expected,
                "Precompiled privacy profile input differs from source review: " + name)

    for name, expected in profile["configurationFiles"].items():
        pinned(name, expected)
    autolinking = profile["autolinking"]
    package = autolinking["package"]
    metadata = json.loads(regular_privacy_file(root, mobile + package + "/package.json").read_text())
    locked = json.loads(regular_privacy_file(root, mobile + "package-lock.json").read_text())["packages"]
    require(metadata.get("name") == autolinking["name"]
            and metadata.get("version") == locked.get(package, {}).get("version") == autolinking["version"]
            and locked.get(package, {}).get("integrity") == autolinking["integrity"],
            "Precompiled autolinker identity needs renewed source review")
    for name, expected in autolinking["files"].items():
        pinned(package + "/" + name, expected)
    for name, expected in profile["framework"]["archives"].items():
        pinned(name, expected)
    evidence = {"id": profile["id"], "configurationFiles": profile["configurationFiles"],
                "autolinking": autolinking, "archives": profile["framework"]["archives"]}
    if selected:
        evidence["selectedPods"] = selected_privacy_profile(config, root, profile)
    return profile, evidence


def cocoa_lock_section(lines, heading, indentation):
    """Read one exact ordinary CocoaPods lock section; reject ambiguous metadata."""
    starts = [index for index, line in enumerate(lines) if line == heading]
    require(len(starts) == 1, "Ambiguous or missing selected CocoaPods privacy profile")
    result = []
    for line in lines[starts[0] + 1:]:
        if not line.strip():
            continue
        if len(line) - len(line.lstrip(" ")) <= indentation:
            break
        result.append(line)
    return result


def selected_privacy_profile(config, root, profile):
    """Bind actual resolved pod selection and extracted resources to the profile."""
    mobile = config["mobilePath"] + "/"
    lock = regular_privacy_file(root, mobile + "ios/Podfile.lock").read_bytes()
    installed = regular_privacy_file(root, mobile + "ios/Pods/Manifest.lock").read_bytes()
    require(lock == installed and 0 < len(lock) <= 2 * 1024 * 1024,
            "Installed CocoaPods metadata does not match the selected lock")
    lines = lock.decode("utf-8").splitlines()
    require(all("\t" not in line and (not line or line.startswith(" ")
                or re.fullmatch(r"[A-Z][A-Z ]*:(?: .*)?", line)) for line in lines),
            "Unsupported CocoaPods lock serialization needs source review")
    podfile = regular_privacy_file(root, mobile + "ios/Podfile").read_bytes()
    checksums = [line for line in lines if line.startswith("PODFILE CHECKSUM:")]
    require(checksums == ["PODFILE CHECKSUM: " + hashlib.sha1(podfile).hexdigest()],
            "Selected CocoaPods profile does not match the reviewed Podfile")
    framework = profile["framework"]
    sources = cocoa_lock_section(lines, "EXTERNAL SOURCES:", 0)
    source_headers = [line for line in sources if line.startswith("  ") and not line.startswith("   ")]
    require(len(source_headers) == len(set(source_headers))
            and all(re.fullmatch(r"  [A-Za-z0-9_.+-]+:", line) for line in source_headers),
            "Ambiguous selected CocoaPods external sources")
    selected = cocoa_lock_section(sources, "  " + framework["pod"] + ":", 2)
    value = framework["podspec"]
    require(len(selected) == 1 and selected[0] in ["    :podspec: " + quoting + value + quoting
                                                  for quoting in ("", "'", '"')],
            "FileSystem source or fallback pod is not qualified; require the selected precompiled podspec")
    pods = cocoa_lock_section(lines, "PODS:", 0)
    require(all(re.fullmatch(r"  - [A-Za-z0-9_./+-]+ \([^)]+\):?", line)
                for line in pods if line.startswith("  - ")),
            "Unsupported CocoaPods pod serialization needs source review")
    versions = [line for line in pods if re.match(r"  - ExpoFileSystem(?: |/)", line)]
    require(versions in (["  - ExpoFileSystem (58.0.13):"], ["  - ExpoFileSystem (58.0.13)"]),
            "Selected FileSystem pod version is not qualified")
    base = mobile + "ios/Pods/" + framework["pod"] + "/"
    root_manifest = root / (base + "PrivacyInfo.xcprivacy")
    require(not root_manifest.exists() and not root_manifest.is_symlink(),
            "Unexpected source privacy resource in the precompiled pod")
    for name, expected in framework["members"].items():
        data = regular_privacy_file(root, base + name).read_bytes()
        require(hashlib.sha256(data).hexdigest() == expected,
                "Selected precompiled framework privacy metadata differs from source review: " + name)
    return {"lockSha256": hashlib.sha256(lock).hexdigest(), "pod": framework["pod"],
            "podspec": framework["podspec"], "frameworkMembers": framework["members"]}


def validate_privacy_contents(original, prepared, required):
    """Preserve app declarations while checking the already-proven profile's APIs."""
    def unchanged(value):
        return plistlib.dumps({key: item for key, item in value.items() if key != PRIVACY_APIS},
                              fmt=plistlib.FMT_BINARY, sort_keys=True)
    require(unchanged(original) == unchanged(prepared),
            "CocoaPods may not change app privacy collection, tracking or other declarations")
    expected = {kind: set(reasons) for kind, reasons in required.items()}
    for kind, reasons in privacy_apis(original).items():
        expected.setdefault(kind, set()).update(reasons)
    require(privacy_apis(prepared) == expected,
            "Prepared privacy API reasons must preserve existing declarations and equal the reviewed aggregation")
    return sorted(expected)


def validate_privacy_aggregation(config, root, expected, actual, path):
    before, after = expected["files"].get(path), actual["files"].get(path)
    require(before and after and before["mode"] == after["mode"] == "100644",
            "Privacy preparation may not delete, replace or change the manifest mode")
    original = privacy_plist(git(root, "show", expected["sourceSha"] + ":" + path))
    prepared = privacy_plist(regular_privacy_file(root, path).read_bytes())
    _, inputs = reviewed_privacy_inputs(config, root)
    profile, proof = reviewed_privacy_profile(config, root, selected=True)
    api_types = validate_privacy_contents(original, prepared, profile["appAPIs"])
    return {"packages": inputs, "profile": proof, "apiTypes": api_types}


def inspect_prepared_privacy(config, root):
    """Validate the real post-pods manifest in the existing unsigned archive job."""
    path = privacy_path(config)
    require(path is not None, "A reviewed native privacy manifest is required")
    source = git(root, "rev-parse", "HEAD").decode().strip()
    entry = git(root, "ls-tree", source, "--", path).decode().split("\t", 1)
    require(len(entry) == 2 and entry[0].split()[:2] == ["100644", "blob"],
            "The unsigned archive requires the tracked regular app privacy manifest")
    original = git(root, "show", source + ":" + path)
    prepared = regular_privacy_file(root, path).read_bytes()
    before = {"mode": "100644", "sha256": hashlib.sha256(original).hexdigest()}
    after = {"mode": "100644", "sha256": hashlib.sha256(prepared).hexdigest()}
    proof = validate_privacy_aggregation(config, root, {"sourceSha": source, "files": {path: before}},
                                       {"files": {path: after}}, path)
    return {"sourceSha": source, "manifestPath": path, "manifestSha256": after["sha256"],
            "privacyAggregation": proof}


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
        if path == privacy_path(config) and (target.exists() or target.is_symlink()):
            regular_privacy_file(root, path)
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
    # Pod privacy files remain build inputs in dependency resource bundles.
    # Keep their pinned content, identities, modes and paths in custody through
    # archive/sign/upload, even though node_modules itself is Git-ignored.
    privacy_recorded = any("privacyAggregation" in transform for transform in expected.get("transforms", []))
    if privacy_recorded:
        reviewed_privacy_inputs(config, root)
        _, profile = reviewed_privacy_profile(config, root, selected=True)
        require(all(transform["privacyAggregation"].get("profile") == profile
                    for transform in expected["transforms"] if "privacyAggregation" in transform),
                "Selected CocoaPods privacy profile changed after preparation")
    actual = snapshot(config, root)
    require(expected.get("schema") == 1 and expected.get("sourceSha") == actual["sourceSha"]
            and set(expected.get("files", {})) == set(actual["files"]), "Prepared source identity changed")
    changed = {name for name, value in actual["files"].items() if value != expected["files"][name]}
    privacy = privacy_path(config)
    privacy_evidence = None
    if privacy in changed or (privacy is not None and stage == "pods"):
        require(stage == "pods" and privacy in allowed, "Privacy aggregation is permitted only at the CocoaPods checkpoint")
        privacy_evidence = validate_privacy_aggregation(config, root, expected, actual, privacy)
    require(changed <= set(allowed), "Source changed outside the authorized native preparation: " + ", ".join(sorted(changed - set(allowed))[:8]))
    if changed or (privacy_evidence is not None and not privacy_recorded):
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Validate pinned iOS privacy inputs and optional CocoaPods output")
    parser.add_argument("--prepared-manifest", action="store_true")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    config = json.loads((root / ".github/mobile-release.json").read_text())
    if args.prepared_manifest:
        print(json.dumps(inspect_prepared_privacy(config, root), sort_keys=True))
    else:
        required, packages = reviewed_privacy_inputs(config, root)
        profile, _ = reviewed_privacy_profile(config, root)
        print(json.dumps({"privacyPackages": len(packages),
                          "pinnedFiles": sum(len(package["inputs"]) for package in packages),
                          "profile": profile["id"], "requiredAppAPIs": profile["appAPIs"],
                          "sourceDependencyAPIs": {kind: sorted(reasons) for kind, reasons in sorted(required.items())}}, sort_keys=True))
