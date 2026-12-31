import json
import pathlib
import sys
import xml.etree.ElementTree as ET

if len(sys.argv) != 2:
    raise SystemExit("usage: check-report.py REPORT_DIRECTORY")
root = pathlib.Path(sys.argv[1])
report = json.loads((root / "report.json").read_text())
if report.get("status") != "passed" or report.get("cleanup") != "closed-deleted-confirmed":
    raise SystemExit("verification scenario or cleanup did not pass")
required = {
    "single-session-single-turn": {
        "native-definition", "session-accepted", "single-turn-completed", "idempotent-replay"
    },
    "skill-loading": {
        "native-definition", "skill-call-observed", "turn-completed", "idempotent-replay"
    },
    "packaged-skill-suite": {
        "native-definition", "source-import-cache-reused", "selected-package-version",
        "source-conflict-refused", "extension-pins-active", "direct-skill-loaded",
        "suite-skill-loaded", "mcp-list-and-call", "runtime-uses-native-packages",
        "idempotent-replay"
    },
    "agent-definition": {
        "native-definition", "inline-skill-invoked", "mcp-list-and-call",
        "idempotent-replay"
    },
    "harness-tools": {
        "approval-completed", "turn-completed", "write-file-executed",
        "read-file-executed", "shell-executed", "idempotent-replay"
    },
    "external-files": {
        "definition-and-workspace", "file-write-and-read", "multi-session-multi-turn",
        "idempotent-replay", "external-worker-drained-resident"
    },
    "external-shell": {
        "definition-and-workspace", "approval-completed", "file-write-and-read",
        "shell-executed", "multi-session-multi-turn", "idempotent-replay",
        "external-shell-session-workers-isolated"
    },
}.get(report.get("scenario"))
if required is None:
    raise SystemExit("unknown verification scenario")
if set(report.get("checks", [])) != required:
    raise SystemExit("verification evidence is incomplete")
if report.get("scenario") in ("external-files", "external-shell"):
    turns = report.get("turns", [])
    lifecycle = report.get("lifecycle", [])
    session_ids = {turn.get("sessionId") for turn in turns}
    if (len(turns) != 4 or len(session_ids) != 2 or len(lifecycle) != 2 or
            {entry.get("sessionId") for entry in lifecycle} != session_ids or
            any(entry.get("close", {}).get("status") != "completed" or
                entry.get("deletion", {}).get("status") != "completed"
                for entry in lifecycle)):
        raise SystemExit("external sessions, turns or lifecycle evidence is incomplete")
suite = ET.parse(root / "testcase.xml").getroot()
tests = sum(1 for _ in suite.iter("testcase"))
problems = {
    tag: sum(1 for _ in suite.iter(tag))
    for tag in ("failure", "error", "skipped")
}
if tests != 1 or any(problems.values()):
    raise SystemExit(f"unexpected JUnit totals: tests={tests} problems={problems}")
print(f"{report['scenario']} passed: 1 test, required evidence and cleanup")
