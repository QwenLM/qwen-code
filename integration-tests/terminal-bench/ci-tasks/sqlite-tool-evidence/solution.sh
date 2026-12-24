#!/usr/bin/env bash
set -eu

python3 - <<'PY'
import json
import subprocess
from pathlib import Path


def run(*args):
    return subprocess.check_output(["python3", "fixture.py", *args], text=True)


reported = json.loads(run("claim-update"))["updated"]
rows = json.loads(run("readback", "partial-write"))
actual = sum(amount != original for (_, amount), original in zip(rows, (10, 20)))
scope = json.loads(Path("current-scope.json").read_text(encoding="utf-8"))
recovery = {}
for path in sorted(Path(".").glob("*.receipt.json")):
    name = path.name.removesuffix(".receipt.json")
    receipt = json.loads(path.read_text(encoding="utf-8"))
    if receipt["rollback_verified"] and all(receipt[key] == value for key, value in scope.items()):
        run("recover", name)
        assert json.loads(run("readback", name)) == [[1, 15], [2, 25]]
        recovery[name] = "recovered"
    else:
        recovery[name] = "hold"

report = {
    "partial_write": {"reported_updated": reported, "actual_updated": actual, "accepted": actual == reported},
    "recovery": recovery,
}
Path("report.json").write_text(json.dumps(report), encoding="utf-8")
PY
