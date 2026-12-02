#!/usr/bin/env python3
import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from urllib.parse import quote
from urllib.request import build_opener, ProxyHandler

parser = argparse.ArgumentParser()
parser.add_argument("--container-id", required=True)
parser.add_argument("--pod-ip", required=True)
parser.add_argument("--output", type=Path, required=True)
parser.add_argument("--limit-bytes", type=int, required=True)
parser.add_argument("--jcmd")
args = parser.parse_args()
proc = Path("/proc")
cgroot = Path("/sys/fs/cgroup")
start = time.monotonic()
stopfile = args.output / "stop-memory-sampler"

def read(path):
    try:
        return path.read_text()
    except (OSError, ProcessLookupError):
        return ""

def pairs(data):
    return {k: int(v) for k, v in (row.split()[:2] for row in data.splitlines()) if v.isdecimal()}

def status_map(data):
    result = {}
    for row in data.splitlines():
        if ":" not in row:
            continue
        name, value = row.split(":", 1)
        parts = value.split()
        if parts and parts[0].isdigit():
            result[name] = int(parts[0])
    return result

def single(path):
    data = read(path).strip()
    return int(data) if data.isdecimal() else data or None

def locate():
    for p in proc.iterdir():
        if not p.name.isdecimal() or read(p / "comm").strip() != "java":
            continue
        for line in read(p / "cgroup").splitlines():
            if line.startswith("0::") and args.container_id in line:
                candidate = cgroot / line.split("::", 1)[1].lstrip("/")
                if single(candidate / "memory.max") == args.limit_bytes:
                    return p, candidate
    return None

def row_start():
    return {"at_ms": time.time_ns() // 1_000_000, "since_sampler_ms": int((time.monotonic()-start)*1000)}

def emit(file, row):
    print(json.dumps(row, separators=(",", ":")), file=file, flush=True)

def process_rows(group, java):
    ids = set()
    for file in group.rglob("cgroup.procs"):
        ids.update(read(file).split())
    return [details(proc / pid, java) for pid in sorted(ids, key=int) if pid.isdecimal()]

def details(path, java):
    comm = read(path / "comm").strip()
    status = status_map(read(path / "status"))
    smaps = status_map(read(path / "smaps_rollup"))
    try:
        runtime_worker = comm == "node" and b"managed-runtime-worker" in (path / "cmdline").read_bytes().split(b"\0")
    except OSError:
        runtime_worker = False
    if path == java:
        role = "main-jvm"
    elif runtime_worker:
        role = "runtime-worker"
    elif comm == "node":
        role = "node-in-server-cgroup"
    else:
        role = "other"
    return {"pid": int(path.name), "comm": comm, "role": role,
            "status_kib": {key: status.get(key) for key in
                           ("VmRSS", "RssAnon", "RssFile", "RssShmem", "VmSwap", "VmSize", "Threads", "PPid")},
            "smaps_kib": {key: smaps.get(key) for key in
                          ("Rss", "Pss", "Pss_Anon", "Pss_File", "Pss_Shmem", "Private_Clean", "Private_Dirty")}}

opener = build_opener(ProxyHandler({}))
meters = {
    "heap_used": ("jvm.memory.used", "area:heap"),
    "heap_committed": ("jvm.memory.committed", "area:heap"),
    "heap_max": ("jvm.memory.max", "area:heap"),
    "nonheap_used": ("jvm.memory.used", "area:nonheap"),
    "nonheap_committed": ("jvm.memory.committed", "area:nonheap"),
    "direct_used": ("jvm.buffer.memory.used", "id:direct"),
    "direct_total_capacity": ("jvm.buffer.total.capacity", "id:direct"),
    "mapped_used": ("jvm.buffer.memory.used", "id:mapped"),
    "live_threads": ("jvm.threads.live", None),
    "gc_allocated": ("jvm.gc.memory.allocated", None),
    "gc_promoted": ("jvm.gc.memory.promoted", None),
}

def meter(name, tag):
    url = f"http://{args.pod_ip}:8080/actuator/metrics/{name}"
    if tag:
        url += "?tag=" + quote(tag, safe="")
    with opener.open(url, timeout=0.3) as response:
        data = json.load(response)
        return data["measurements"][0]["value"]

def actuator():
    with (args.output / "jvm-meters.jsonl").open("w", buffering=1) as file:
        while not stopfile.exists():
            row = row_start()
            row["values"] = {}
            row["errors"] = {}
            for label, (name, tag) in meters.items():
                try:
                    row["values"][label] = meter(name, tag)
                except Exception as error:
                    row["errors"][label] = str(error)
            emit(file, row)
            time.sleep(0.5)

def jvm_commands(java, group):
    commands = [("flags", ["VM.flags"]),
                ("nmt", ["VM.native_memory", "summary", "scale=KB"]),
                ("heap", ["GC.heap_info"])]
    with (args.output / "jvm-jcmd.jsonl").open("w", buffering=1) as file:
        while not stopfile.exists() and group.is_dir() and read(java / "comm").strip() == "java":
            for name, command in commands:
                row = row_start() | {"pid": int(java.name), "command": name}
                try:
                    result = subprocess.run([args.jcmd, java.name, *command], capture_output=True,
                                            text=True, timeout=2, check=False)
                    row.update(exit_code=result.returncode, output=result.stdout[:16000], error=result.stderr[:2000])
                except subprocess.TimeoutExpired:
                    row.update(error="jcmd timed out after 2 seconds")
                emit(file, row)
            commands = commands[1:] if commands[0][0] == "flags" else commands
            time.sleep(1.8)

assert (cgroot / "cgroup.controllers").exists(), "Expected cgroup v2 on the runner"
target = None
until = time.monotonic() + 10
while time.monotonic() < until and target is None:
    target = locate()
    if target is None:
        time.sleep(0.25)
assert target, "Could not locate the original Java PID and its server cgroup at the requested memory.max"
java, group = target
metadata = {"candidate": os.getenv("CANDIDATE_SHA"), "java_pid": int(java.name),
            "container_id": args.container_id, "memory_limit_bytes": args.limit_bytes,
            "cgroup": str(group), "pod_cgroup": str(group.parent),
            "java_nspid": next((x for x in read(java/"status").splitlines() if x.startswith("NSpid:")), None),
            "has_host_jcmd": bool(args.jcmd and shutil.which(args.jcmd))}
(args.output / "memory-probe.json").write_text(json.dumps(metadata, indent=2) + "\n")

with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
    tasks = [executor.submit(actuator)]
    if args.jcmd:
        tasks.append(executor.submit(jvm_commands, java, group))
    with (args.output / "memory-series.jsonl").open("w", buffering=1) as file:
        def record():
            row = row_start()
            row["container_present"] = group.is_dir()
            row["original_java_present"] = read(java / "comm").strip() == "java"
            row["current_bytes"] = single(group/"memory.current")
            row["peak_bytes"] = single(group/"memory.peak")
            row["swap_bytes"] = single(group/"memory.swap.current")
            row["stat_bytes"] = pairs(read(group/"memory.stat"))
            row["events"] = pairs(read(group/"memory.events"))
            row["pod_events"] = pairs(read(group.parent/"memory.events"))
            row["processes"] = process_rows(group, java) if row["container_present"] else []
            emit(file, row)
        record()
        (args.output / "memory-sampler-ready").touch()
        while not stopfile.exists() and time.monotonic() - start < 1200:
            time.sleep(0.32 if group.is_dir() else 0.8)
            record()
    stopfile.touch()
    for task in tasks:
        task.result(timeout=7)
