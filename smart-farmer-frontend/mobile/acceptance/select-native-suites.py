"""Select existing acceptance suites without allowing a narrow run to claim full CI."""
import json
import os
from pathlib import Path


def boolean_input(inputs, name):
    value = inputs.get(name, False)
    if value is True or value == "true":
        return True
    if value is False or value is None or value == "false":
        return False
    raise ValueError("Invalid boolean native selector: " + name)


def select_suites(event_name, inputs=None, pr_body=""):
    manual = event_name == "workflow_dispatch"
    inputs = {} if inputs is None else inputs
    if manual and not isinstance(inputs, dict):
        raise ValueError("Native workflow inputs must be an object")
    onesa_diagnostics = manual and boolean_input(inputs, "ios_onesa_diagnostics")
    invoice_only = manual and boolean_input(inputs, "ios_invoice_only")
    if onesa_diagnostics and invoice_only:
        raise ValueError("ios_invoice_only conflicts with ios_onesa_diagnostics")
    # Preserve the existing diagnostic/replay PR markers, only on PR events.
    body = pr_body if event_name == "pull_request" and isinstance(pr_body, str) else ""
    onesa_only = onesa_diagnostics or "[ios-onesa-only]" in body
    invoice = (manual and boolean_input(inputs, "ios_invoice")) or "[ios-invoice-replay]" in body
    ios = (["invoice"] if invoice_only else ["onesa"] if onesa_only else
           ["farm", "onesa", "invoice", "tablet"] if invoice else ["farm", "onesa", "tablet"])
    return {"android": not (onesa_only or invoice_only), "ios": ios}


def main():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    selected = select_suites(os.environ["GITHUB_EVENT_NAME"], event.get("inputs"),
                             (event.get("pull_request") or {}).get("body", ""))
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as stream:
        stream.write("android=" + str(selected["android"]).lower() + "\n")
        stream.write("ios=" + json.dumps(selected["ios"], separators=(",", ":")) + "\n")
    print(json.dumps(selected, sort_keys=True))


if __name__ == "__main__":
    main()
