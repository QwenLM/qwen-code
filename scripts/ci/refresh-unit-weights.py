#!/usr/bin/env python3
# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0

"""Print Linux unit weights from complete pairs of downloaded PR artifacts."""

import json
import statistics
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile


PACKAGES = (
    ("cli", "cli"),
    ("core", "core"),
    ("serve", "serve"),
    ("web-shell", "web-shell/client"),
)


def read_run(directory, run):
    metadata = json.loads((directory / f"{run}.json").read_text())
    if (
        str(metadata["id"]) != run
        or metadata["event"] != "pull_request"
        or metadata["conclusion"] != "success"
    ):
        raise ValueError(f"Expected a successful pull_request run matching {run}")

    times = {}
    for shard in (1, 2, 3):
        with ZipFile(directory / f"{run}-{shard}.zip") as reports:
            members = set(reports.namelist())
            for package, key_prefix in PACKAGES:
                report_path = f"packages/{package}/junit.xml"
                # Fail closed: the table this prints replaces every weight, so
                # a scoped run's absent report must not silently drop a package.
                if report_path not in members:
                    raise ValueError(f"Expected {report_path} in {reports.filename}")
                root = ET.fromstring(reports.read(report_path))
                if not len(root) or root.get("failures") != "0" or root.get("errors") != "0":
                    raise ValueError(f"Expected a passing {package} report in {reports.filename}")
                for suite in root.findall("testsuite"):
                    key = f"{key_prefix}/{suite.attrib['name']}"
                    if key in times:
                        raise ValueError(f"Duplicate suite in {run}: {key}")
                    times[key] = float(suite.attrib["time"])
    return times


if __name__ == "__main__":
    runs = set(sys.argv[2:])
    if len(runs) < 3:
        sys.exit("Usage: refresh-unit-weights.py DIRECTORY RUN_ID RUN_ID RUN_ID [...]")
    samples = defaultdict(list)
    for run in runs:
        for key, seconds in read_run(Path(sys.argv[1]), run).items():
            samples[key].append(seconds)

    # Keep the slow tail compact. One noisy run cannot add a new file.
    weights = {}
    for key, values in samples.items():
        if len(values) >= 3 and statistics.median(values) >= 10:
            weights[key] = round(statistics.median(values))
    print(json.dumps(weights, sort_keys=True, indent=2))
