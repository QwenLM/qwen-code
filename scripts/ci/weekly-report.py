#!/usr/bin/env python3
# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0

"""Summarize sampled CI jobs using metadata and bounded check annotations."""

import json
import math
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

BUILD = "Build unit-test tree (Linux, Node 22.x)"
LINT = "Lint & Static (ubuntu-latest, Node 22.x)"
UNIT = "Test (ubuntu-latest, Node 22.x)"
INTEGRATION = "Integration Tests (no-AK, No Sandbox)"
REQUIRED = {"Classify PR", LINT, UNIT, INTEGRATION}
SHARDS = {f"Linux unit tests (shard {i}/3)" for i in (1, 2, 3)}
NO_AK = {f"Integration Tests (no-AK, shard {i}/2)" for i in (1, 2)}
TEST_PATH = re.compile(r"(?:packages|integrations|scripts/tests)/[a-zA-Z0-9_./-]{1,180}\.(?:test|spec)\.[cm]?[jt]sx?")


def slow_tests():
    # Read reports in the producing job. The weekly workflow never downloads
    # PR artifacts or interprets XML from a different checkout.
    peaks = {}
    remaining = 128 * 1024 * 1024
    for pattern in (
        "scripts/tests",
        "packages/*",
        "packages/channels/*",
        "packages/cua-driver/typescript",
        "integrations/*",
    ):
        for path in Path(".").glob(pattern + "/junit.xml"):
            try:
                if not path.is_file() or path.is_symlink():
                    continue
                limit = min(32 * 1024 * 1024, remaining)
                with path.open("rb") as report:
                    data = report.read(limit + 1)
                remaining -= len(data)
                if remaining < 0:
                    return peaks
                if len(data) > limit or b"<!DOCTYPE" in data or b"\x00" in data:
                    continue
                # Vitest names suites relative to its root, not the XML output.
                root = path.parent
                if root == Path("scripts/tests"):
                    root = Path(".")
                elif root == Path("packages/web-shell"):
                    root /= "client"
                for suite in ET.fromstring(data.decode("utf-8")).findall("testsuite"):
                    key = str(root / suite.get("name", ""))
                    seconds = float(suite.get("time", "0"))
                    if TEST_PATH.fullmatch(key) and ".." not in key and 0 < seconds <= 3600:
                        peaks[key] = max(peaks.get(key, 0), round(seconds, 3))
            except (OSError, ET.ParseError, ValueError):
                continue
    return peaks


def top20(peaks):
    return sorted(peaks.items(), key=lambda item: (-item[1], item[0]))[:20]


def api(path):
    output = subprocess.check_output(["gh", "api", "repos/QwenLM/qwen-code/" + path], timeout=30)
    return json.loads(output)


def elapsed(start, end):
    return (
        datetime.fromisoformat(end.replace("Z", "+00:00"))
        - datetime.fromisoformat(start.replace("Z", "+00:00"))
    ).total_seconds()


def distribution(values):
    ordered = sorted(values)
    return [f"{len(values)}"] + [f"{ordered[math.ceil(len(ordered) * p) - 1] / 60:.2f}" for p in (0.5, 0.9)]


def rate(hits):
    return f"{sum(hits)}/{len(hits)} ({sum(hits) / len(hits):.0%})" if hits else "no observations"


def measurements(job, get):
    # PR jobs can emit arbitrary annotations. Only use typed values in bounds.
    check = job["check_run_url"].rsplit("/", 1)[-1]
    notes = get(f"check-runs/{int(check)}/annotations?per_page=50")
    for note in notes:
        message = note.get("message", "")
        if note.get("annotation_level") == "notice":
            yield note.get("title"), message if isinstance(message, str) and len(message) <= 5000 else ""


def workspace_cache(job, get):
    notices = [text for title, text in measurements(job, get) if title == "CI workspace cache"]
    if len(notices) == 1:
        match = re.fullmatch(r"core=([01]) cli=([01]) web-shell=([01])", notices[0])
        if match:
            return tuple(int(bit) for bit in match.groups())
    return None


def record_peaks(peaks, message):
    try:
        rows = json.loads(message)
    except (ValueError, RecursionError):
        return
    if not isinstance(rows, list) or len(rows) > 20:
        return
    for row in rows:
        if not isinstance(row, list) or len(row) != 2:
            continue
        key, seconds = row
        if (
            isinstance(key, str)
            and TEST_PATH.fullmatch(key)
            and ".." not in key
            and type(seconds) in (int, float)
            and 0 < seconds <= 3600
        ):
            peaks[key] = max(peaks.get(key, 0), seconds)


def step_results(job):
    return {step["name"]: step["conclusion"] for step in job.get("steps", [])}


def targets_main(run, get):
    prs = run["pull_requests"]
    if not prs:
        # The run can lose its PR association after merge. Do not infer its
        # target from the branch name or a commit that other PRs also contain.
        sha = run["head_sha"]
        repo = (run.get("head_repository") or {}).get("full_name")
        if not repo or not re.fullmatch("[0-9a-f]{40}", sha):
            return False
        candidates = get(f"commits/{sha}/pulls?per_page=100")
        if len(candidates) >= 100:
            return False
        prs = [
            pr for pr in candidates
            if pr["head"]["sha"] == sha
            and pr["head"]["ref"] == run["head_branch"]
            and (pr["head"]["repo"] or {}).get("full_name") == repo
            and pr["created_at"] <= run["created_at"]
            and (not pr["closed_at"] or run["created_at"] <= pr["closed_at"])
        ]
    return len(prs) == 1 and prs[0]["base"]["ref"] == "main"


def summarize(event, days, rules, get):
    durations = defaultdict(list)
    peaks, build_hits, lint_hits = {}, [], []
    lint_preinstalled = 0
    workspace_hits = {"Core": [], "CLI": [], "Web Shell": []}
    gate, scoped, gate_days = [], [], set()
    recovered = rpc = incomplete = skipped = 0
    observed_shards = 0
    sampled, available = 0, 0
    cap = 4 if event == "pull_request" else 2
    for day in days:
        page = get(
            f"actions/workflows/ci.yml/runs?event={event}&created={day}&status=completed&per_page=100"
        )
        available += page["total_count"]
        runs = [
            run for run in page["workflow_runs"] if run["conclusion"] in ("success", "failure", "timed_out")
        ]
        count = min(cap, len(runs))
        for index in range(count):
            run = runs[index * len(runs) // count]
            result = get(f"actions/runs/{int(run['id'])}/jobs?filter=all&per_page=100")
            if result["total_count"] != len(result["jobs"]):
                incomplete += 1
                continue
            sampled += 1
            latest, retry_seconds, earlier_shards = {}, {}, []
            for job in sorted(result["jobs"], key=lambda j: j["run_attempt"]):
                name = job["name"]
                if (
                    job["conclusion"] not in ("success", "failure", "timed_out")
                    or not job["started_at"]
                    or not job["completed_at"]
                    or not re.fullmatch(r"[a-zA-Z0-9 ._&()/,-]{1,100}", name)
                ):
                    continue
                if name in SHARDS and name in latest:
                    earlier_shards.append(latest[name])
                latest[name] = job
                seconds = elapsed(job["started_at"], job["completed_at"])
                durations[name].append(seconds)
                if name in retry_seconds:
                    retry_seconds[name] += seconds
                    if job["conclusion"] == "success":
                        recovered += retry_seconds.pop(name)
                elif job["conclusion"] != "success":
                    retry_seconds[name] = 0

            build = latest.get(BUILD, {})
            steps = step_results(build)
            if event == "pull_request" and build.get("conclusion") == steps.get("Build") == "success":
                # Pack measures the shared tree or scoped cache only. A tree
                # miss can still reuse any of the three independent outputs.
                pack = steps.get("Pack the build cache")
                if steps.get("Restore the build cache") == "success" and pack in ("success", "skipped"):
                    build_hits.append(pack == "skipped")
                if steps.get("Restore large workspace outputs") == "success":
                    hits = workspace_cache(build, get)
                    if hits is not None:
                        for index, samples in enumerate(workspace_hits.values()):
                            samples.append(hits[index])

            # Include the two most recent superseded shard attempts for RPC
            # retries, without making annotation lookups grow with rerun count.
            observed = [latest[name] for name in (SHARDS | {LINT}) & latest.keys()]
            for job in observed + earlier_shards[-2:]:
                name = job["name"]
                for title, message in measurements(job, get):
                    if name == LINT:
                        if title == "CI linter archive":
                            if message in ("hit", "miss"):
                                lint_hits.append(message == "hit")
                            elif message == "preinstalled":
                                lint_preinstalled += 1
                    elif title == "CI slow tests":
                        observed_shards += 1
                        record_peaks(peaks, message)
                    elif title == "CI RPC retry seconds" and re.fullmatch(r"[0-9]{1,4}", message):
                        rpc += min(int(message), 3300)

            if event == "pull_request":
                # Skip fast profiles and drafts. Include queue time and any
                # reruns by measuring from creation to the last required check.
                # Reduced profiles can pass both shard jobs and the aggregate
                # without running the integration gate in either shard.
                no_ak_steps = {
                    name: step_results(latest.get(name, {})).get("Run required no-AK integration gate")
                    for name in NO_AK
                }
                integration = set(no_ak_steps.values())
                if INTEGRATION not in latest or not targets_main(run, get):
                    skipped += 1
                elif any(
                    latest[name]["conclusion"] != "success"
                    for name in (SHARDS | NO_AK | REQUIRED | {BUILD}) & latest.keys()
                ):
                    # A failed prerequisite can also leave the Build step skipped.
                    incomplete += 1
                elif steps.get("Build") == "skipped":
                    skipped += 1
                elif steps.get("Build") != "success" or not (SHARDS | REQUIRED) <= latest.keys():
                    incomplete += 1
                else:
                    seconds = max(elapsed(run["created_at"], latest[key]["completed_at"]) for key in REQUIRED)
                    units_ran = all(
                        step_results(latest[name]).get("Run tests and generate reports") == "success"
                        for name in SHARDS
                    )
                    if integration == {"success"} and units_ran:
                        gate.append(seconds)
                        gate_days.add(day)
                    elif integration == {"skipped"}:
                        skipped += 1
                        # Only an isolated workspace (#20236) runs Build but skips
                        # the CLI bundle check. A green unit job can also be a no-op.
                        if units_ran and steps.get("Check serve fast-path bundle closure") == "skipped":
                            scoped.append(seconds)
                    elif (
                        units_ran
                        and no_ak_steps.get("Integration Tests (no-AK, shard 1/2)") == "success"
                        and no_ak_steps.get("Integration Tests (no-AK, shard 2/2)") == "skipped"
                    ):
                        # Scoped packages/web-shell PRs run only shard 1's targeted
                        # integration slice and skip shard 2.
                        skipped += 1
                        scoped.append(seconds)
                    else:
                        incomplete += 1

    print(f"\n## {event}\n")
    print(
        f"Sampled {sampled} runs from {available} completed runs. Incomplete or failed gate samples: {incomplete}."
    )
    print("\n| Job | Attempts | P50 min | P90 min |\n|---|---:|---:|---:|")
    for name, times in sorted(durations.items()):
        print("| `" + name + "` | " + " | ".join(distribution(times)) + " |")
    print(
        "\n- Shared tree and scoped cache restore including fallback: "
        + (rate(build_hits) if event == "pull_request" else "disabled on push")
    )
    if event == "pull_request":
        for workspace, samples in workspace_hits.items():
            print(f"- {workspace} dist cache: {rate(samples)}")
    lint_summary = rate(lint_hits)
    if lint_preinstalled:
        lint_summary = (
            f"{lint_summary}, {lint_preinstalled} preinstalled"
            if lint_hits
            else f"{lint_preinstalled} preinstalled (0 archive installs)"
        )
    print("- Verified lint tool archive cache: " + lint_summary)
    print(
        f"- Suspected flaky rerun cost: {recovered / 60:.2f} runner-min on repeat attempts of jobs that recovered."
    )
    print(
        f"- Observed worker RPC retries: {rpc / 60:.2f} min. Includes up to two earlier shard attempts per run. May overlap job reruns and concurrent lanes."
    )
    print(
        f"- Slow-test reports received: {observed_shards}. Missing notices do not establish zero retries."
    )
    if event == "pull_request":
        timing = " / ".join(distribution(scoped)) if scoped else "no observations"
        print(f"- Isolated workspace PR required CI (count / P50 min / P90 min, target 5–10 min): {timing}.")
        verdict = "insufficient evidence"
        if gate:
            print(f"- Full PR required CI (count / P50 min / P90 min): {' / '.join(distribution(gate))}.")
            if max(gate) >= 900:
                verdict = "15-minute target missed"
            elif (
                rules == REQUIRED | {"Approval gate"}
                and len(gate) >= 10
                and len(gate_days) >= 3
                and not incomplete
            ):
                verdict = "sample below 15 minutes; compare consecutive weeks before review"
        print(
            f"- Merge queue: **{verdict}**. Excluded {skipped} due to an unknown or non-main base, reduced profile (including isolated workspaces) or missing integration gate."
        )
        print("- Measures four automated main checks, excluding human Approval gate. No settings changed.")
    print("\n### Slowest test files by observed peak JUnit seconds (up to 20)\n")
    if not peaks:
        print("No file observations.")
    for key, seconds in top20(peaks):
        print(f"- {seconds:.2f}s `{key}`")


def report(today, get=api):
    days = [today - timedelta(days=i) for i in range(7, 0, -1)]
    print(f"# Weekly CI report · {days[0]} to {days[-1]} UTC\n")
    print(
        "Daily sample from the latest 100 completed runs per event, up to 4 PRs and 2 pushes, excluding cancellations."
    )
    print(
        "Job times exclude queueing. Required CI includes it. Job reruns are a proxy, not confirmed flakes."
    )
    print(
        "Cache and file data are advisory. Missing annotations mean unknown coverage. ESLint result caching is disabled."
    )
    rules = {
        item["context"]
        for rule in get("rules/branches/main")
        if rule["type"] == "required_status_checks"
        for item in rule["parameters"]["required_status_checks"]
    }
    for event in ("pull_request", "push"):
        summarize(event, days, rules, get)


if __name__ == "__main__":
    if sys.argv[1:] == ["--slow-tests"]:
        print("::notice title=CI slow tests::" + json.dumps(top20(slow_tests()), separators=(",", ":")))
    else:
        report(datetime.now(timezone.utc).date())
