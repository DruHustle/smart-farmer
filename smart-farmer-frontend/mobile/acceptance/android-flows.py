"""Materialize the shared Maestro flows for Android without editing the iOS sources."""
import json
from pathlib import Path
import tempfile

source = Path(__file__).resolve().parent
expo = json.loads((source.parent / "app.json").read_text())["expo"]
package = expo["android"]["package"]
if package != "onesa.farmer":
    raise SystemExit("Unexpected Onesa Farmer Android package")
target = Path(tempfile.mkdtemp(prefix="farmer-android-flows-"))
for directory in (source, source / "onesa"):
    for flow in directory.glob("*.yaml"):
        header, newline, body = flow.read_text().partition("\n")
        if header not in {f"appId: {package}", "appId: " + expo["ios"]["bundleIdentifier"]}:
            raise SystemExit(f"Unexpected Maestro identity in {flow.name}")
        output = target / flow.relative_to(source)
        output.parent.mkdir(exist_ok=True)
        output.write_text(f"appId: {package}" + newline + body)
# The invoice fixture is created after the flows are prepared.
(target / "assets").symlink_to(source / "assets", target_is_directory=True)
print(target)
