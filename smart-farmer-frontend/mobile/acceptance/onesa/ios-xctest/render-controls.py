"""Recognize only the known iPhone browser controls on a disposable simulator."""
import csv
import io
import json
import math
import os
import re
import signal
import stat
import struct
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path


LABELS = ("Sign in to Onesa", "Email address", "Password", "Remember this browser", "Email and password",
          "Authenticator or recovery code", "Continue", "Cancel", "Cancel sign-in",
          "Onesa Farmer", "Dzokera muOnesa Farmer", "Buyela ku-Onesa Farmer", "Return to Onesa Farmer",
          "Save Password?", "Save", "Not Now",
          # Portal's own page when its public account configuration did not
          # load. OCR splits its heading into two blocks. Try again only
          # repeats those read-only requests for the same authorization.
          "Onesa Account is", "temporarily unavailable", "Try again")
LOCAL_BROWSER_TITLES = {"localhost", "localhost:46501", "127.0.0.1", "127.0.0.1:46502"}
# One pass normally takes well under a second. On a freshly booted, shared CI
# runner a frame has needed more than 20s. Two passes still finish inside the
# XCTest driver's 75s wait for each response.
OCR_PASS_SECONDS = 30
REQUEST_ID = r"[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}"


def parse_request(value):
    # Ordinary observations keep their UUID-only request. The only additional
    # purpose is the initial, pre-input cold form; it never changes an action.
    if not isinstance(value, str):
        return None
    if re.fullmatch(REQUEST_ID, value):
        return value, "controls"
    match = re.fullmatch(r"cold-form (" + REQUEST_ID + r")", value)
    return (match[1], "cold-form") if match else None


def cold_form_ready(screen):
    """Recognize the ordered public form, without requiring its offscreen Cancel."""
    def number(value):
        return type(value) in (int, float) and math.isfinite(value)

    edge = screen.get("titleBottom")
    if screen.get("chrome") is not True or not number(edge) or not 0 < edge <= 1:
        return False
    rows = screen.get("rows")
    if not isinstance(rows, list):
        return False
    for row in rows:
        if not isinstance(row, dict):
            return False
        box = row.get("box")
        if (not isinstance(box, list) or len(box) != 4 or
                not all(number(value) and 0 <= value <= 1 for value in box) or
                box[2] <= 0 or box[3] <= 0 or
                box[0] + box[2] > 1.000001 or box[1] + box[3] > 1.000001):
            return False

    def matches(label):
        return [row["box"] for row in rows if row.get("text") == label]

    def unique(label):
        boxes = matches(label)
        return boxes[0] if len(boxes) == 1 and boxes[0][1] + boxes[0][3] < edge else None

    title, email, remember = (unique(label) for label in
                              ("Sign in to Onesa", "Email address", "Remember this browser"))
    if title is None or email is None or remember is None or title[1] <= email[1] + email[3]:
        return False
    passwords = matches("Password")
    if len(passwords) != 1:
        return False
    password = passwords[0]
    if not (email[1] > password[1] + password[3] and password[1] > remember[1] + remember[3]):
        return False
    methods = matches("Email and password")
    if len(methods) > 1:
        return False
    if methods:
        method = methods[0]
        # This marker spans only the words of the exact, single-line public
        # method button. Existing action labels still use their first-word box.
        if not (title[1] > method[1] + method[3] and method[1] > email[1] + email[3]):
            return False
    return True


def normalize(text):
    return "".join(text.replace("‑", "-").replace("–", "-").split()).casefold()


def recognize_controls(tsv, width, height, email):
    # Keep text and complete rows only in process memory. Each returned box
    # denotes a whole allowlisted control. Its first word supplies a tap point
    # inside the label even if the link wraps across two lines.
    labels = {normalize(label): label for label in LABELS}
    # The installed display name stays SmartFarmer until a signed build carries
    # the Onesa Farmer name. Accept exactly these two names, nothing broader.
    for name in ("SmartFarmer", "OnesaFarmer"):
        for host in ("localhost", "127.0.0.1"):
            for quotes in (("“", "”"), ('"', '"')):
                opening, closing = quotes
                title = f"{opening}{name}{closing} Wants to Use {opening}{host}{closing} to Sign In"
                labels[normalize(title)] = "systemConsentTitle"
    if email:
        labels[normalize("Continue as " + email)] = "rememberedAccount"
    boxes = []
    title_bottom = None
    paragraphs = defaultdict(list)
    for row in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] != "5" or float(row["conf"]) < 45:
            continue
        x, y, w, h = (int(row[k]) for k in ("left", "top", "width", "height"))
        if w <= 0 or h <= 0 or x < 0 or y < 0 or x + w > width or y + h > height:
            continue
        token = normalize(row["text"])
        bounds = [x / width, 1 - (y + h) / height, w / width, h / height]
        if email and row["text"] == email:
            boxes.append({"text": "fixtureEmail", "box": bounds})
        if token in LOCAL_BROWSER_TITLES and .25 < (x + w/2)/width < .75 and (y + h/2)/height < .18:
            title_bottom = bounds[1] if title_bottom is None else min(title_bottom, bounds[1])
        paragraphs[(row["block_num"], row["par_num"])].append((token, int(row["line_num"]), bounds))
    recognized = []
    for paragraph, words in paragraphs.items():
        for i, (_, first_line, bounds) in enumerate(words):
            phrase = ""
            phrase_boxes = []
            phrase_lines = []
            for j, (word, line, word_box) in enumerate(words[i:i+10], start=i):
                if line > first_line + 1:
                    break
                phrase += word
                phrase_boxes.append(word_box)
                phrase_lines.append(line)
                label = labels.get(phrase)
                if label:
                    box = bounds
                    if label == "Email and password":
                        if (any(value != first_line for value in phrase_lines) or
                                max(part[1] for part in phrase_boxes) >= min(part[1] + part[3] for part in phrase_boxes) or
                                any(right[0] < left[0] + left[2] for left, right in zip(phrase_boxes, phrase_boxes[1:]))):
                            continue
                        left = min(part[0] for part in phrase_boxes)
                        bottom = min(part[1] for part in phrase_boxes)
                        right = max(part[0] + part[2] for part in phrase_boxes)
                        top = max(part[1] + part[3] for part in phrase_boxes)
                        box = [left, bottom, right - left, top - bottom]
                    recognized.append((paragraph, i, j, {"text": label, "box": box}))
    methods = [match for match in recognized if match[3]["text"] == "Email and password"]
    method = methods[0] if len(methods) == 1 else None
    for paragraph, start, end, box in recognized:
        # The method's own word is not the Password input label. Suppress only
        # its original OCR token span, never another token by position/overlap.
        # Ambiguous method phrases retain every Password for the caller to reject.
        if (box["text"] == "Password" and method is not None and paragraph == method[0] and
                method[1] <= start <= end <= method[2]):
            continue
        boxes.append(box)
    # Plain Cancel belongs to Apple's prompt. The issuer has its own Cancel sign-in control.
    if not any(box["text"] == "systemConsentTitle" for box in boxes):
        boxes = [box for box in boxes if box["text"] != "Cancel"]
    screen = {"width": width, "height": height, "chrome": title_bottom is not None, "titleBottom": title_bottom, "rows": boxes}
    screen["coldFormReady"] = cold_form_ready(screen)
    return screen


def recognize_frame(frame, email, purpose="controls"):
    if purpose not in ("controls", "cold-form"):
        raise ValueError("Unknown observation purpose")
    # XCTest atomically writes the PNG before publishing its request ID. Unlink
    # it before starting OCR. Neither full frames nor arbitrary OCR text leave
    # the disposable device and Mac.
    try:
        fd = os.open(frame, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or not 24 <= info.st_size <= 32*1024*1024:
                raise ValueError("Invalid XCTest frame")
            image = source.read(info.st_size)
    finally:
        frame.unlink(missing_ok=True)
    if image[:8] != b"\x89PNG\r\n\x1a\n" or len(image) < 24:
        raise ValueError("Invalid compositor frame")
    width, height = struct.unpack(">II", image[16:24])
    def read(mode):
        result = subprocess.run(["tesseract", "stdin", "stdout", "-l", "eng", "--psm", mode, "tsv"],
                                input=image, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                check=True, timeout=OCR_PASS_SECONDS,
                                # OCR shares the runner with CoreSimulator,
                                # XCTest and both real API fixtures. Tesseract's
                                # default OpenMP workers can oversubscribe that
                                # host; keep one worker for this child only.
                                env={**os.environ, "OMP_THREAD_LIMIT": "1"})
        return recognize_controls(result.stdout.decode("utf-8"), width, height, email)

    screen = read("3")
    labels = {row["text"] for row in screen["rows"]}
    callback = {"Dzokera muOnesa Farmer", "Buyela ku-Onesa Farmer", "Return to Onesa Farmer"} & labels
    form = {"Email address", "Password", "Cancel sign-in", "Remember this browser"} <= labels
    if "systemConsentTitle" in labels and {"Cancel", "Continue"} <= labels:
        return screen
    # Only pre-input cold readiness (including the initial Cancel reveal) can
    # finish on this visible form. Later input/readback, post-reveal Cancel and
    # callback observations retain both passes and their visible action guards.
    if purpose == "cold-form" and screen["coldFormReady"]:
        return screen
    # The cold issuer has blank email/password fields. Requiring the fixture
    # email to already appear made every valid first form pay for a second OCR
    # pass, which can time out on a freshly migrated macOS simulator. The
    # caller still verifies exact visible controls before touching anything.
    if screen["chrome"] and ((callback and "Onesa Farmer" in labels) or form):
        return screen
    # Sparse segmentation also finds the earlier, narrow inline link. Use
    # the same frame for both passes and keep duplicate controls ambiguous.
    sparse = read("11")
    edges = [edge for edge in (screen["titleBottom"], sparse["titleBottom"]) if edge is not None]
    screen["titleBottom"] = min(edges) if edges else None
    screen["chrome"] = bool(edges)
    for label in {row["text"] for row in sparse["rows"]}:
        matches = [row for row in sparse["rows"] if row["text"] == label]
        if len(matches) > sum(row["text"] == label for row in screen["rows"]):
            screen["rows"] = [row for row in screen["rows"] if row["text"] != label] + matches
    screen["coldFormReady"] = cold_form_ready(screen)
    return screen


def request_directory(data_root, session, private_log):
    name = "farmer-ocr-" + session
    # XCTest output can be buffered until the test ends. Discover its random
    # session in an app or device cache without depending on live log delivery.
    folders = [data_root / "Library" / "Caches" / name]
    folders.extend((data_root / "Containers" / "Data" / "Application").glob("*/Library/Caches/" + name))
    try:
        with private_log.open("rb") as stream:
            stream.seek(0, 2)
            stream.seek(max(0, stream.tell() - 64*1024))
            lines = stream.read().decode(errors="replace").splitlines()
        prefix = "FARMER_PRIVATE_OCR_DIRECTORY "
        folders.extend(Path(line[len(prefix):]) for line in lines if line.startswith(prefix))
    except FileNotFoundError:
        pass
    valid = set()
    for folder in folders:
        if not folder.is_absolute():
            continue
        path = folder.resolve()
        if path.is_relative_to(data_root) and path.parts[-3:] == ("Library", "Caches", name) and path.is_dir():
            valid.add(path)
    return valid.pop() if len(valid) == 1 else None


def observe(data_path, session, log_name):
    # Only frame count, slowest recognition and timeout count leave the host.
    timing = {"frames": 0, "slowest": 0.0, "timeouts": 0}
    try:
        _observe(data_path, session, log_name, timing)
    finally:
        if timing["frames"]:
            print("FARMER_OCR_TIMING frames %d max-ms %d timeouts %d" % (
                min(timing["frames"], 9999), min(int(timing["slowest"] * 1000), 999999),
                min(timing["timeouts"], 9999)), flush=True)


def _observe(data_path, session, log_name, timing):
    if not re.fullmatch(r"[A-Za-z0-9-]{1,80}", session):
        raise ValueError("Invalid observation session")
    root = Path(data_path).resolve(strict=True)
    directory = None
    last = None
    reported = set()

    def stage(name):
        if name not in reported:
            print("FARMER_OCR_STAGE " + name, flush=True)
            reported.add(name)

    stage("observer-started")
    # browser.sh starts this observer before xcodebuild installs and launches
    # the test runner, and stops it when xcodebuild exits. Run 48810091208
    # took 11 minutes to launch the runner; a deadline counted from this host
    # startup expired first and left every frame request unanswered. Before
    # the first frame request, wait only while that owner is still running.
    owner = os.getppid()
    deadline = None
    while True:
        now = time.monotonic()
        if os.getppid() != owner or (deadline is not None and now >= deadline):
            break
        if directory is None or not directory.is_dir():
            directory = request_directory(root, session, Path(log_name))
            if directory is None:
                time.sleep(.3)
                continue
            stage("runner-directory")
        try:
            request = (directory / "request").read_text()
        except FileNotFoundError:
            time.sleep(.1)
            continue
        parsed = parse_request(request)
        if parsed is not None and parsed[0] != last:
            if deadline is None:
                # Give the actual test its 600s observation window from its
                # first valid frame request. Only this first request sets the
                # deadline; later/duplicate requests cannot extend it.
                deadline = now + 600
            request_id, purpose = parsed
            last = request_id
            stage("received-request")
            started = time.perf_counter()
            try:
                screen = recognize_frame(directory / (request_id + ".png"), os.environ.get("TEST_RUNNER_FARMER_EMAIL", ""), purpose)
                stage("recognized-frame")
            except subprocess.TimeoutExpired:
                stage("recognizer-timeout")
                timing["timeouts"] += 1
                screen = None
            except (OSError, ValueError, subprocess.SubprocessError):
                stage("frame-unavailable")
                screen = None
            timing["frames"] += 1
            timing["slowest"] = max(timing["slowest"], time.perf_counter() - started)
            temp = directory / "response.tmp"
            temp.write_text(json.dumps({"id": request_id, "purpose": purpose, "screen": screen}))
            temp.replace(directory / "response.json")
            stage("answered-request")
        time.sleep(.1)


def remove_private_frames(root, session, private_log):
    directory = request_directory(root, session, private_log)
    if directory:
        for frame in directory.glob("*.png"):
            if re.fullmatch(r"[A-Fa-f0-9-]{36}\.png", frame.name):
                frame.unlink(missing_ok=True)


if __name__ == "__main__":
    data_path, session, log_name = sys.argv[1:]
    def stop(_signal, _frame):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    try:
        observe(data_path, session, log_name)
    finally:
        remove_private_frames(Path(data_path).resolve(), session, Path(log_name))
