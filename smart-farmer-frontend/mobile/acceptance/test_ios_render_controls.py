import copy
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
import struct
import subprocess
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch


path = Path(__file__).parent / "onesa/ios-xctest/render-controls.py"
spec = importlib.util.spec_from_file_location("render_controls", path)
controls = importlib.util.module_from_spec(spec)
spec.loader.exec_module(controls)


def tsv(lines):
    header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext"
    rows = [header]
    for block, line, top, left, words in lines:
        for index, word in enumerate(words.split()):
            width = len(word) * 7
            rows.append(f"5\t1\t{block}\t1\t{line}\t{index + 1}\t{left}\t{top}\t{width}\t14\t95\t{word}")
            left += width + 5
    return "\n".join(rows)


def screen(lines, email=""):
    return controls.recognize_controls(tsv(lines), 400, 850, email)


# Public words and pixel boxes from the retained empty pre-input form. No
# screenshot, field value, credential or private observation ID is included.
SAFE_COLD_FORM_TSV = """level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
5\t1\t1\t1\t1\t2\t498\t304\t212\t39\t96.318497\tlocalhost
5\t1\t1\t1\t3\t1\t154\t780\t140\t75\t96.255341\tSign
5\t1\t1\t1\t3\t2\t313\t780\t61\t57\t96.046021\tin
5\t1\t1\t1\t3\t3\t392\t785\t62\t53\t93.073540\tto
5\t1\t1\t1\t3\t4\t473\t781\t204\t57\t92.244057\tOnesa
5\t1\t4\t1\t1\t1\t409\t1249\t99\t32\t96.108871\tEmail
5\t1\t4\t1\t1\t2\t525\t1249\t69\t32\t96.396759\tand
5\t1\t4\t1\t1\t3\t612\t1249\t184\t40\t96.396759\tpassword
5\t1\t6\t1\t1\t1\t151\t1593\t101\t30\t96.135612\tEmail
5\t1\t6\t1\t1\t2\t266\t1593\t125\t31\t96.803596\taddress
5\t1\t7\t1\t1\t1\t151\t1908\t164\t31\t96.295387\tPassword
5\t1\t8\t1\t1\t1\t271\t2257\t189\t31\t95.719284\tRemember
5\t1\t8\t1\t1\t2\t471\t2257\t60\t31\t96.582764\tthis
5\t1\t8\t1\t1\t3\t543\t2257\t140\t31\t96.534103\tbrowser
"""


def safe_cold_form():
    return controls.recognize_controls(SAFE_COLD_FORM_TSV, 1206, 2622, "")


class SimulatorControls(unittest.TestCase):
    def test_finds_actual_runner_cache_even_when_xctest_output_is_buffered(self):
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            log = root / "private.log"
            name = "farmer-ocr-session"
            folder = root / "Containers/Data/Application/runner/Library/Caches" / name
            folder.mkdir(parents=True)
            self.assertEqual(controls.request_directory(root, "session", log), folder)
            alternate = root / "Library/Caches" / name
            alternate.mkdir(parents=True)
            self.assertIsNone(controls.request_directory(root, "session", log))

    def test_private_runner_location_must_resolve_inside_this_device_and_match_the_session(self):
        with tempfile.TemporaryDirectory() as private:
            parent = Path(private).resolve()
            root = parent / "device-data"
            root.mkdir()
            log = parent / "private.log"
            outside = parent / "outside/Library/Caches/farmer-ocr-session"
            outside.mkdir(parents=True)
            linked = root / "Library/Caches/farmer-ocr-session"
            linked.parent.mkdir(parents=True)
            linked.symlink_to(outside)
            actual = root / "alternate-runner/Library/Caches/farmer-ocr-session"
            actual.mkdir(parents=True)
            log.write_text("FARMER_PRIVATE_OCR_DIRECTORY " + str(outside) + "\n")
            self.assertIsNone(controls.request_directory(root, "session", log))
            log.write_text("FARMER_PRIVATE_OCR_DIRECTORY " + str(actual) + "\n")
            self.assertEqual(controls.request_directory(root, "session", log), actual)
            self.assertIsNone(controls.request_directory(root, "another-session", log))

    def test_xctest_frame_is_consumed_before_ocr_without_another_capture(self):
        header = b"\x89PNG\r\n\x1a\n" + bytes(8) + struct.pack(">II", 400, 850)
        with tempfile.TemporaryDirectory() as private:
            frame = Path(private) / "current.png"
            frame.write_bytes(header)
            def tool(args, **kwargs):
                self.assertEqual(args[0], "tesseract")
                self.assertEqual(kwargs["input"], header)
                self.assertFalse(frame.exists())
                return subprocess.CompletedProcess(args, 0, stdout=tsv([]).encode())
            with patch.object(controls.subprocess, "run", side_effect=tool):
                self.assertEqual(controls.recognize_frame(frame, "")["rows"], [])
            self.assertEqual(list(Path(private).iterdir()), [])

    def test_each_ocr_pass_uses_one_worker_without_mutating_parent_environment(self):
        with tempfile.TemporaryDirectory() as private:
            frame = Path(private) / "current.png"
            frame.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(8) + struct.pack(">II", 400, 850))
            with patch.dict(os.environ, {"OMP_THREAD_LIMIT": "4", "TESSDATA_PREFIX": private}), \
                    patch.object(controls.subprocess, "run", return_value=subprocess.CompletedProcess(
                        [], 0, stdout=tsv([]).encode())) as tool:
                controls.recognize_frame(frame, "")
                self.assertEqual(os.environ["OMP_THREAD_LIMIT"], "4")
                self.assertEqual(tool.call_count, 2)
                for call in tool.call_args_list:
                    self.assertEqual(call.kwargs["env"]["OMP_THREAD_LIMIT"], "1")
                    self.assertEqual(call.kwargs["env"]["TESSDATA_PREFIX"], private)
                    self.assertEqual(call.kwargs["timeout"], controls.OCR_PASS_SECONDS)
                    self.assertEqual(controls.OCR_PASS_SECONDS, 30)

    def test_rejects_partial_and_symlink_frames_without_reading_the_target(self):
        with tempfile.TemporaryDirectory() as private:
            directory = Path(private)
            source = directory / "outside"
            source.write_bytes(b"private")
            frame = directory / "frame.png"
            frame.symlink_to(source)
            with self.assertRaises(OSError):
                controls.recognize_frame(frame, "")
            self.assertFalse(frame.is_symlink())
            self.assertEqual(source.read_bytes(), b"private")
            frame.write_bytes(b"partial")
            with self.assertRaises(ValueError):
                controls.recognize_frame(frame, "")
            self.assertFalse(frame.exists())

    def test_observer_teardown_removes_only_private_frames_in_its_session(self):
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            folder = root / "Library/Caches/farmer-ocr-session"
            folder.mkdir(parents=True)
            frame = folder / "11111111-2222-3333-4444-555555555555.png"
            unrelated = folder / "unrelated.png"
            frame.touch()
            unrelated.touch()
            controls.remove_private_frames(root, "session", root / "xcode.log")
            self.assertFalse(frame.exists())
            self.assertTrue(unrelated.exists())

    def test_browser_title_and_complete_controls_have_normalized_in_control_positions(self):
        result = screen([(1, 1, 80, 160, "X localhost"), (2, 1, 150, 35, "Sign in to Onesa"),
                         (3, 1, 300, 40, "Cancel sign-in"), (4, 1, 500, 70, "Cancel")])
        self.assertTrue(result["chrome"])
        self.assertEqual([x["text"] for x in result["rows"]], ["Sign in to Onesa", "Cancel sign-in"])
        x, y, w, h = result["rows"][1]["box"]
        self.assertAlmostEqual((x+w/2)*400, 61)
        self.assertAlmostEqual((1-y-h/2)*850, 307)

    def test_chrome_is_confined_to_device_browser_and_exact_loopback_names(self):
        for host, top, left in (("localhost.example", 60, 160), ("localhost", 250, 160),
                                ("127.0.0.1", 60, 6), ("127.0.0.1:9999", 60, 150)):
            self.assertFalse(screen([(1, 1, top, left, host)])["chrome"])
        self.assertTrue(screen([(1, 1, 80, 162, "127.0.0.1")])["chrome"])
        self.assertTrue(screen([(1, 1, 80, 145, "127.0.0.1:46502")])["chrome"])

    def test_system_consent_requires_the_farmer_loopback_title(self):
        buttons = [(2, 1, 450, 95, "Cancel"), (2, 1, 450, 235, "Continue")]
        title = '“SmartFarmer” Wants to Use “localhost” to Sign In'
        def names(heading):
            result = screen([(1, 1, 350, 30, heading), *buttons])
            return {row["text"] for row in result["rows"]}

        self.assertEqual(names(title), {"systemConsentTitle", "Cancel", "Continue"})
        self.assertNotIn("Cancel", names(title.replace("localhost", "example.com")))

    def test_system_consent_accepts_only_the_two_exact_farmer_display_names(self):
        buttons = [(2, 1, 450, 95, "Cancel"), (2, 1, 450, 235, "Continue")]
        for name, expected in (("SmartFarmer", True), ("OnesaFarmer", True), ("OtherFarmer", False),
                               ("Onesa", False)):
            result = screen([(1, 1, 350, 30, f'“{name}” Wants to Use “localhost” to Sign In'), *buttons])
            self.assertEqual("systemConsentTitle" in {row["text"] for row in result["rows"]}, expected, name)

    def test_store_display_name_is_onesa_farmer_on_both_platforms(self):
        # The store listing, launcher and consent prompt read Onesa Farmer. The
        # Expo name stays Smart Farmer: prebuild derives the native project name
        # from it (ios/SmartFarmer.xcworkspace, scheme and product SmartFarmer),
        # and PR #126's first run lost every iOS job to an OnesaFarmer project.
        acceptance = Path(__file__).resolve().parent
        mobile = acceptance.parent
        app = json.loads((mobile / "app.json").read_text())["expo"]
        self.assertEqual(app["name"], "Smart Farmer")
        self.assertEqual(app["ios"]["infoPlist"]["CFBundleDisplayName"], "Onesa Farmer")
        self.assertEqual(app["ios"]["bundleIdentifier"], "onesa.smartfarmer")
        self.assertEqual(app["android"]["package"], "onesa.farmer")
        self.assertEqual(app["scheme"], "smartfarmer")
        package = app["android"]["package"]
        gradle = (mobile / "android/app/build.gradle").read_text()
        self.assertIn(f"namespace '{package}'", gradle)
        self.assertIn(f"applicationId '{package}'", gradle)
        for source in ("MainActivity.kt", "MainApplication.kt"):
            kotlin = mobile / "android/app/src/main/java" / package.replace(".", "/") / source
            self.assertEqual(kotlin.read_text().splitlines()[0], f"package {package}")
        project = (mobile / "ios/SmartFarmer.xcodeproj/project.pbxproj").read_text()
        self.assertEqual(project.count(f'PRODUCT_BUNDLE_IDENTIFIER = "{app["ios"]["bundleIdentifier"]}";'), 2)
        self.assertIn("./plugins/with-store-display-name.js", app["plugins"])
        plugin = (mobile / "plugins" / "with-store-display-name.js").read_text()
        self.assertIn("const STORE_DISPLAY_NAME = 'Onesa Farmer';", plugin)
        self.assertIn("withStringsXml(config", plugin)
        self.assertIn("buildResourceItem({ name: 'app_name', value: STORE_DISPLAY_NAME })", plugin)
        self.assertIn("<key>CFBundleDisplayName</key>\n    <string>Onesa Farmer</string>",
                      (mobile / "ios" / "SmartFarmer" / "Info.plist").read_text())
        self.assertIn('<string name="app_name">Onesa Farmer</string>',
                      (mobile / "android" / "app" / "src" / "main" / "res" / "values" / "strings.xml").read_text())
        self.assertTrue((mobile / "ios" / "SmartFarmer.xcodeproj").is_dir())
        self.assertFalse((mobile / "ios" / "OnesaFarmer.xcodeproj").exists())
        self.assertIn("“(Smart|Onesa) ?Farmer” Wants to Use “localhost” to Sign In", (acceptance / "onesa" / "open.yaml").read_text())

    def test_portal_unavailable_page_is_recognized_without_its_free_text(self):
        # OCR places the two heading lines in separate blocks, as on the real frame.
        result = screen([(1, 1, 80, 160, "localhost"), (2, 1, 230, 35, "Onesa Account is"),
                         (3, 1, 260, 35, "temporarily unavailable"),
                         (4, 1, 300, 35, "Onesa sign-in is temporarily unavailable. Please retry."),
                         (5, 1, 420, 60, "Try again")])
        self.assertTrue(result["chrome"])
        self.assertFalse(result["coldFormReady"])
        rows = {row["text"]: row["box"] for row in result["rows"]}
        self.assertEqual(set(rows), {"Onesa Account is", "temporarily unavailable", "Try again"})
        # The heading's second line, not the body sentence, supplies the reason.
        self.assertAlmostEqual(rows["temporarily unavailable"][1], 1 - (260 + 14) / 850)
        self.assertGreater(rows["Onesa Account is"][1], rows["temporarily unavailable"][1])
        self.assertGreater(rows["temporarily unavailable"][1], rows["Try again"][1])

    def test_callback_below_compact_browser_title_can_occupy_top_twelfth(self):
        result = screen([(1, 1, 12, 160, "127.0.0.1"), (2, 1, 36, 35, "Onesa Farmer"),
                         (3, 1, 65, 100, "Dzokera muOnesa Farmer")])
        heading, link = (row["box"] for row in result["rows"])
        self.assertGreater(link[1] + link[3]/2, .88)
        self.assertLess(link[1] + link[3], heading[1])
        self.assertLess(heading[1] + heading[3], result["titleBottom"])

    def test_both_languages_and_wrapped_return_link_stay_distinct_from_heading(self):
        for first, last, label in (("Dzokera", "muOnesa Farmer", "Dzokera muOnesa Farmer"),
                                   ("Buyela", "ku-Onesa Farmer", "Buyela ku-Onesa Farmer")):
            result = screen([(1, 1, 80, 165, "127.0.0.1"), (2, 1, 220, 80, "Onesa Farmer"),
                             (3, 1, 310, 95, first), (3, 2, 330, 95, last)])
            self.assertEqual([row["text"] for row in result["rows"]], ["Onesa Farmer", label])
            self.assertGreater(result["rows"][0]["box"][1], sum(result["rows"][1]["box"][1::2]))

    def test_ambiguous_actions_are_preserved_for_the_driver_to_reject(self):
        result = screen([(1, 1, 280, 40, "Continue"), (2, 1, 500, 60, "Continue")])
        self.assertEqual([row["text"] for row in result["rows"]], ["Continue", "Continue"])

    def test_credentials_and_free_text_never_leave_the_observer(self):
        email = "test@example.invalid"
        text = [(1, 1, 180, 60, "Password"), (2, 1, 200, 60, "private-password"), (3, 1, 250, 60, email)]
        result = screen(text, email)
        self.assertCountEqual([row["text"] for row in result["rows"]], ["Password", "fixtureEmail"])
        self.assertNotIn(email, json.dumps(result))
        self.assertNotIn("private-password", json.dumps(result))
        self.assertNotIn("fixtureEmail", json.dumps(screen(text, email.upper())))

    def test_real_public_form_is_ready_without_its_offscreen_cancel(self):
        result = safe_cold_form()
        self.assertTrue(result["coldFormReady"])
        self.assertNotIn("Cancel sign-in", {row["text"] for row in result["rows"]})
        passwords = [row["box"] for row in result["rows"] if row["text"] == "Password"]
        self.assertEqual(passwords, [[151 / 1206, 1 - 1939 / 2622, 164 / 1206, 31 / 2622]])
        method = next(row["box"] for row in result["rows"] if row["text"] == "Email and password")
        self.assertEqual(method[0], 409 / 1206)
        self.assertAlmostEqual(method[0] + method[2], 796 / 1206)
        # Only the new method marker uses its whole phrase. Existing action
        # targets keep the original first-word box used by native taps.
        email = next(row["box"] for row in result["rows"] if row["text"] == "Email address")
        self.assertEqual(email, [151 / 1206, 1 - 1623 / 2622, 101 / 1206, 30 / 2622])

    def test_one_actual_password_needs_no_method_marker(self):
        result = safe_cold_form()
        result["rows"] = [row for row in result["rows"] if row["text"] != "Email and password" and
                          not (row["text"] == "Password" and row["box"][1] > .4)]
        self.assertTrue(controls.cold_form_ready(result))

    def test_remaining_password_ambiguity_is_never_hidden_by_method_geometry(self):
        original = safe_cold_form()
        cases = {}
        missing = copy.deepcopy(original)
        missing["rows"] = [row for row in missing["rows"] if row["text"] != "Email and password"]
        missing["rows"].append({"text": "Password", "box": [612 / 1206, 1 - 1289 / 2622, 184 / 1206, 40 / 2622]})
        cases["unmarked extra"] = missing
        for label in ("Email and password", "Password"):
            duplicate = copy.deepcopy(original)
            row = next(row for row in duplicate["rows"] if row["text"] == label)
            duplicate["rows"].append(copy.deepcopy(row))
            cases["duplicate " + label] = duplicate
        misplaced = copy.deepcopy(original)
        next(row for row in misplaced["rows"] if row["text"] == "Email and password")["box"][1] = .2
        cases["method below email"] = misplaced
        for x in (612 / 1206, .8):
            unrelated = copy.deepcopy(original)
            unrelated["rows"].append({"text": "Password", "box": [x, 1 - 1289 / 2622, 184 / 1206, 40 / 2622]})
            cases["unknown extra at " + str(x)] = unrelated
        method_only = copy.deepcopy(original)
        method_only["rows"] = [row for row in method_only["rows"] if row["text"] != "Password" or row["box"][1] > .4]
        cases["no actual password field"] = method_only
        duplicate_field = copy.deepcopy(original)
        field = next(row for row in duplicate_field["rows"] if row["text"] == "Password" and row["box"][1] < .4)
        duplicate_field["rows"].append(copy.deepcopy(field))
        cases["two field passwords"] = duplicate_field
        wrapped = SAFE_COLD_FORM_TSV.replace("5\t1\t4\t1\t1\t3\t612", "5\t1\t4\t1\t2\t3\t612")
        cases["method phrase crosses lines"] = controls.recognize_controls(wrapped, 1206, 2622, "")
        middle_line = SAFE_COLD_FORM_TSV.replace("5\t1\t4\t1\t1\t2\t525", "5\t1\t4\t1\t2\t2\t525")
        cases["middle method token crosses lines"] = controls.recognize_controls(middle_line, 1206, 2622, "")
        for name, result in cases.items():
            with self.subTest(name=name):
                self.assertFalse(controls.cold_form_ready(result))

    def test_only_the_unique_methods_original_password_token_is_classified(self):
        duplicate_method = """5\t1\t9\t1\t1\t1\t409\t1249\t99\t32\t95\tEmail
5\t1\t9\t1\t1\t2\t525\t1249\t69\t32\t95\tand
5\t1\t9\t1\t1\t3\t612\t1249\t184\t40\t95\tpassword
"""
        cases = {
            "malformed phrase": SAFE_COLD_FORM_TSV.replace("96.396759\tand", "96.396759\tor"),
            "duplicate phrase": SAFE_COLD_FORM_TSV + duplicate_method,
            "different paragraph": SAFE_COLD_FORM_TSV.replace("5\t1\t4\t1\t1\t3\t612", "5\t1\t4\t2\t1\t3\t612"),
            "different line": SAFE_COLD_FORM_TSV.replace("5\t1\t4\t1\t1\t3\t612", "5\t1\t4\t1\t2\t3\t612"),
            "middle token different line": SAFE_COLD_FORM_TSV.replace("5\t1\t4\t1\t1\t2\t525", "5\t1\t4\t1\t2\t2\t525"),
            "field geometry with a reused line number": SAFE_COLD_FORM_TSV.replace("612\t1249\t184\t40", "612\t1908\t184\t40"),
            "method words out of horizontal order": SAFE_COLD_FORM_TSV.replace("612\t1249\t184\t40", "100\t1249\t184\t40"),
            "other token same paragraph and box": SAFE_COLD_FORM_TSV + "5\t1\t4\t1\t1\t4\t612\t1249\t184\t40\t95\tPassword\n",
            "other token other paragraph same box": SAFE_COLD_FORM_TSV + "5\t1\t9\t1\t1\t1\t612\t1249\t184\t40\t95\tPassword\n",
        }
        actual_field = [151 / 1206, 1 - 1939 / 2622, 164 / 1206, 31 / 2622]
        for name, source in cases.items():
            with self.subTest(name=name):
                result = controls.recognize_controls(source, 1206, 2622, "")
                passwords = [row["box"] for row in result["rows"] if row["text"] == "Password"]
                self.assertGreaterEqual(len(passwords), 2)
                self.assertIn(actual_field, passwords)
                self.assertFalse(result["coldFormReady"])

    def test_cold_readiness_rejects_missing_duplicate_or_misordered_landmarks(self):
        for label in ("Sign in to Onesa", "Email address", "Remember this browser"):
            for change in ("remove", "duplicate"):
                result = safe_cold_form()
                row = next(row for row in result["rows"] if row["text"] == label)
                if change == "remove":
                    result["rows"].remove(row)
                else:
                    result["rows"].append(copy.deepcopy(row))
                with self.subTest(label=label, change=change):
                    self.assertFalse(controls.cold_form_ready(result))
        for label, y in (("Sign in to Onesa", .3), ("Email address", .7),
                         ("Remember this browser", .6)):
            result = safe_cold_form()
            next(row for row in result["rows"] if row["text"] == label)["box"][1] = y
            with self.subTest(label=label, y=y):
                self.assertFalse(controls.cold_form_ready(result))

    def test_cold_readiness_rejects_bad_geometry_and_unverified_chrome(self):
        for box in ([-.1, .4, .1, .1], [.95, .4, .1, .1], [.1, .95, .1, .1],
                    [.1, .4, 0, .1], [.1, .4, .1, 0], [float("nan"), .4, .1, .1],
                    [.1, float("inf"), .1, .1], [True, .4, .1, .1], [.1, .4, .1],
                    "not a box"):
            result = safe_cold_form()
            next(row for row in result["rows"] if row["text"] == "Email address")["box"] = box
            with self.subTest(box=box):
                self.assertFalse(controls.cold_form_ready(result))
        for edge in (None, True, -1, 0, 2, float("nan"), float("inf")):
            result = safe_cold_form()
            result["titleBottom"] = edge
            with self.subTest(edge=edge):
                self.assertFalse(controls.cold_form_ready(result))
        for host in ("localhost.example", "example.com", "localhost:9999"):
            result = controls.recognize_controls(SAFE_COLD_FORM_TSV.replace("localhost", host), 1206, 2622, "")
            self.assertFalse(result["coldFormReady"])

    def test_only_cold_readiness_may_finish_before_sparse_segmentation(self):
        for purpose, expected_passes in (("cold-form", 1), ("controls", 2)):
            with self.subTest(purpose=purpose), tempfile.TemporaryDirectory() as private:
                frame = Path(private) / "current.png"
                frame.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(8) + struct.pack(">II", 1206, 2622))
                with patch.object(controls.subprocess, "run", return_value=subprocess.CompletedProcess(
                        [], 0, stdout=SAFE_COLD_FORM_TSV.encode())) as tool:
                    result = controls.recognize_frame(frame, "", purpose)
                self.assertTrue(result["coldFormReady"])
                self.assertEqual(tool.call_count, expected_passes)
                self.assertFalse(frame.exists())
                self.assertEqual(tool.call_args_list[0].args[0][-2:], ["3", "tsv"])
                if purpose == "controls":
                    self.assertEqual(tool.call_args_list[1].args[0][-2:], ["11", "tsv"])

    def test_controls_keep_sparse_actions_and_recompute_readiness_after_merge(self):
        second = SAFE_COLD_FORM_TSV + "5\t1\t9\t1\t1\t1\t150\t2450\t110\t30\t95\tCancel\n" + \
            "5\t1\t9\t1\t1\t2\t270\t2450\t110\t30\t95\tsign-in\n" + \
            "5\t1\t10\t1\t1\t1\t151\t2000\t164\t31\t95\tPassword\n"
        with tempfile.TemporaryDirectory() as private:
            frame = Path(private) / "current.png"
            frame.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(8) + struct.pack(">II", 1206, 2622))
            with patch.object(controls.subprocess, "run", side_effect=[
                    subprocess.CompletedProcess([], 0, stdout=SAFE_COLD_FORM_TSV.encode()),
                    subprocess.CompletedProcess([], 0, stdout=second.encode())]) as tool:
                result = controls.recognize_frame(frame, "", "controls")
            self.assertEqual(tool.call_count, 2)
            self.assertIn("Cancel sign-in", {row["text"] for row in result["rows"]})
            self.assertFalse(result["coldFormReady"])

    def test_request_purpose_is_finite_and_bound_to_a_canonical_uuid(self):
        request = "11111111-2222-3333-4444-555555555555"
        self.assertEqual(controls.parse_request(request), (request, "controls"))
        self.assertEqual(controls.parse_request("cold-form " + request), (request, "cold-form"))
        for malformed in (None, "", "-" * 36, " " + request, request + "\n",
                          "controls " + request, "Cold-form " + request, "cold-form  " + request,
                          "cold-form\n" + request, "cold-form " + request + " extra",
                          "cold-form " + request.replace("-", "0", 1)):
            with self.subTest(request=malformed):
                self.assertIsNone(controls.parse_request(malformed))

    def test_unknown_purpose_never_reads_a_frame_or_calls_ocr(self):
        with tempfile.TemporaryDirectory() as private:
            frame = Path(private) / "current.png"
            frame.write_bytes(b"not read")
            with patch.object(controls.subprocess, "run") as tool:
                with self.assertRaises(ValueError):
                    controls.recognize_frame(frame, "", "other")
                tool.assert_not_called()
            self.assertEqual(frame.read_bytes(), b"not read")

    def test_observer_echoes_purpose_and_does_not_reuse_one_uuid_for_another_purpose(self):
        request = "11111111-2222-3333-4444-555555555555"
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            folder = root / "Library/Caches/farmer-ocr-session"
            folder.mkdir(parents=True)
            (folder / "request").write_text("cold-form " + request)
            def after_response(_seconds):
                (folder / "request").write_text(request)
            with patch.object(controls.time, "monotonic", side_effect=[0, 1, 2, 601]), \
                    patch.object(controls.time, "sleep", side_effect=after_response), \
                    patch.object(controls, "recognize_frame", return_value=safe_cold_form()) as recognize, \
                    redirect_stdout(io.StringIO()):
                controls.observe(str(root), "session", str(root / "private.log"))
            recognize.assert_called_once_with(folder / (request + ".png"), "", "cold-form")
            response = json.loads((folder / "response.json").read_text())
            self.assertEqual((response["id"], response["purpose"]), (request, "cold-form"))
            self.assertTrue(response["screen"]["coldFormReady"])

    def test_malformed_request_cannot_start_an_observation(self):
        with tempfile.TemporaryDirectory() as private:
            root = Path(private)
            folder = root / "Library/Caches/farmer-ocr-session"
            folder.mkdir(parents=True)
            (folder / "request").write_text("unknown 11111111-2222-3333-4444-555555555555")
            # Without a valid request no window opens; the observer ends with its owner.
            with patch.object(controls.time, "monotonic", side_effect=[0, 1, 601]), \
                    patch.object(controls.os, "getppid", side_effect=[100, 100, 100, 1]), \
                    patch.object(controls.time, "sleep"), patch.object(controls, "recognize_frame") as recognize, \
                    redirect_stdout(io.StringIO()):
                controls.observe(str(root), "session", str(root / "private.log"))
            recognize.assert_not_called()
            self.assertFalse((folder / "response.json").exists())

    def test_slow_runner_start_does_not_consume_active_observation_window(self):
        first = "11111111-2222-3333-4444-555555555555"
        second = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        late = "00000000-2222-3333-4444-555555555555"
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            folder = root / "Library/Caches/farmer-ocr-session"
            folder.mkdir(parents=True)
            requests = iter((first, second, late))
            def after_response(_seconds):
                (folder / "request").write_text(next(requests))
            # Run 48810091208 launched its runner 11 minutes after the observer
            # started. The first real frame request here arrives at host time
            # 700s; its next frame must still work, while a third request
            # cannot renew the single 600s window that the first one opened.
            with patch.object(controls.time, "monotonic", side_effect=[0, 700, 1299, 1300]), \
                    patch.object(controls.time, "sleep", side_effect=after_response), \
                    patch.object(controls, "recognize_frame", return_value=safe_cold_form()) as recognize, \
                    redirect_stdout(io.StringIO()):
                controls.observe(str(root), "session", str(root / "private.log"))
            self.assertEqual(recognize.call_count, 2)
            self.assertEqual([call.args[0].stem for call in recognize.call_args_list], [first, second])
            self.assertEqual(json.loads((folder / "response.json").read_text())["id"], second)

    def test_observer_reports_only_frame_count_slowest_time_and_timeouts(self):
        first = "11111111-2222-3333-4444-555555555555"
        second = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            folder = root / "Library/Caches/farmer-ocr-session"
            folder.mkdir(parents=True)
            (folder / "request").write_text(first)
            def after_response(_seconds):
                (folder / "request").write_text(second)
            outcomes = iter([safe_cold_form(), subprocess.TimeoutExpired(["tesseract"], 30)])
            def recognize(*_args):
                outcome = next(outcomes)
                if isinstance(outcome, Exception):
                    raise outcome
                return outcome
            output = io.StringIO()
            with patch.object(controls.time, "monotonic", side_effect=[0, 1, 2, 601]), \
                    patch.object(controls.time, "perf_counter", side_effect=[10.0, 10.25, 20.0, 51.5]), \
                    patch.object(controls.time, "sleep", side_effect=after_response), \
                    patch.object(controls, "recognize_frame", side_effect=recognize), \
                    redirect_stdout(output):
                controls.observe(str(root), "session", str(root / "private.log"))
            lines = output.getvalue().splitlines()
            self.assertEqual(lines[-1], "FARMER_OCR_TIMING frames 2 max-ms 31500 timeouts 1")
            self.assertEqual(json.loads((folder / "response.json").read_text())["screen"], None)

    def test_observer_waits_for_a_late_runner_only_while_its_owner_runs(self):
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            output = io.StringIO()
            # No runner directory yet at host times 0s and 900s: keep looking.
            # Once browser.sh is gone (reparented), stop without observing.
            with patch.object(controls.time, "monotonic", side_effect=[0, 900, 1800]), \
                    patch.object(controls.os, "getppid", side_effect=[100, 100, 100, 1]), \
                    patch.object(controls.time, "sleep") as sleep, \
                    patch.object(controls, "recognize_frame") as recognize, \
                    redirect_stdout(output):
                controls.observe(str(root), "session", str(root / "private.log"))
            recognize.assert_not_called()
            self.assertEqual(sleep.call_count, 2)
            self.assertEqual(output.getvalue().splitlines(), ["FARMER_OCR_STAGE observer-started"])

    def test_observer_stops_with_its_owner_even_inside_an_observation_window(self):
        request = "11111111-2222-3333-4444-555555555555"
        with tempfile.TemporaryDirectory() as private:
            root = Path(private).resolve()
            folder = root / "Library/Caches/farmer-ocr-session"
            folder.mkdir(parents=True)
            (folder / "request").write_text(request)
            with patch.object(controls.time, "monotonic", side_effect=[0, 1]), \
                    patch.object(controls.os, "getppid", side_effect=[100, 100, 1]), \
                    patch.object(controls.time, "sleep"), \
                    patch.object(controls, "recognize_frame", return_value=safe_cold_form()) as recognize, \
                    redirect_stdout(io.StringIO()):
                controls.observe(str(root), "session", str(root / "private.log"))
            recognize.assert_called_once()


if __name__ == "__main__":
    unittest.main()
