#!/usr/bin/env python3
# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0
"""Standard zero-dependency guest lifecycle orchestrator for NIC-less
`/verify-pr` microVMs.

Drives the 7-step guest contract end-to-end using `verify-pr-vm-guest-vsock.py`:
  1. Fetch `manifest.json` (shape-validated) and `round.bundle` (verified
     against manifest `bundleBytes`/`bundleSha256`) via port 53, and write
     `entropy.hex` from `manifest.entropyHex`.
  2. Mix host-supplied entropy into /dev/urandom (or configured urandom target)
     and require the write to succeed fail-closed.
  3. Inspect guest isolation invariants (no non-loopback NICs other than
     inactive exact-ARPHRD kernel tunnel fallbacks, no virtiofs/9p);
     unreadable sysfs/procfs paths fail closed.
  4. Materialize an isolated git workspace from round.bundle and assert exact
     baseRefOid / headRefOid presence (or verify the bundle header when
     `--skip-materialize` is explicitly passed for git-less minimal images).
  5. When manifest.modelProxy is present, launch loopback model-bridge using
     the negotiated `manifest.modelProxy.port` and verify GET /__health raw
     nonce equality before starting the workload.
  6. Execute either a configured workload script or the built-in self-test in a
     credential-stripped environment under a bounded timeout; any isolation or
     entropy breach refuses workload launch and emits an `inconclusive` report.
  7. In `finally`, always stop model-bridge and stream artifacts to the host
     collector (port 52).

Supports both real AF_VSOCK (CID/ports, optionally parsed from `/proc/cmdline`)
and Unix sockets (`--unix-input`/`--unix-model`/`--unix-collector`) for offline
host-side integration testing.
"""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

DEFAULT_CID = 2
DEFAULT_COLLECTOR_PORT = 52
DEFAULT_INPUT_PORT = 53
DEFAULT_MODEL_PORT = 54
DEFAULT_DEP_PORT = 55
# Linux AF_VSOCK uses 32-bit unsigned ports (excluding 0 and VMADDR_PORT_ANY 0xffffffff).
MAX_VSOCK_PORT = 0xFFFFFFFE
# Fits inside verify-pr-vm-collector's 45s default accept window with 15s
# headroom for boot/fetch/materialize/upload. Callers needing longer workloads
# set `qwen.workload_timeout=<N>` so runHardwareRound scales acceptDeadlineMs.
DEFAULT_WORKLOAD_TIMEOUT = 30
SHARED_FS_TYPES = frozenset({"virtiofs", "9p", "vboxsf", "vmhgfs", "fuse.sshfs"})
OID_RE = re.compile(r"^[0-9a-f]{40}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SKILL_DIGEST_RE = re.compile(r"^[0-9a-f]{12}$")
# Always bypass HTTP_PROXY/HTTPS_PROXY/ALL_PROXY for loopback model-bridge calls
# so host proxy env vars can neither break health checks nor leak round tokens.
_DIRECT_HTTP_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def resolve_vsock_script(explicit_path=None):
    if explicit_path:
        path = Path(explicit_path).resolve()
        if not path.is_file():
            raise RuntimeError(f"vsock script not found: {path}")
        return path
    here = Path(__file__).resolve().parent
    for name in ("guest-vsock.py", "verify-pr-vm-guest-vsock.py"):
        candidate = here / name
        if candidate.is_file():
            return candidate
    raise RuntimeError(f"could not locate guest-vsock script next to {__file__}")


def load_vsock_module(script_path):
    spec = importlib.util.spec_from_file_location("qwen_guest_vsock", str(script_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load vsock module from {script_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_kernel_cmdline(cmdline_text):
    """Parses `qwen.*` key=value tokens from a Linux `/proc/cmdline` string."""
    parsed = {}
    try:
        tokens = shlex.split(cmdline_text)
    except ValueError:
        tokens = cmdline_text.split()
    for token in tokens:
        if "=" not in token:
            continue
        key, value = token.split("=", 1)
        if key.startswith("qwen."):
            parsed[key[5:]] = value
    return parsed


def inject_entropy(entropy_hex, urandom_path="/dev/urandom"):
    if not isinstance(entropy_hex, str) or HEX64_RE.fullmatch(entropy_hex) is None:
        raise RuntimeError("invalid entropyHex: expected 64 lowercase hex characters")
    raw = bytes.fromhex(entropy_hex)
    written = False
    error_message = None
    try:
        with open(urandom_path, "wb") as fp:
            fp.write(raw)
        written = True
    except OSError as exc:
        error_message = str(exc)
    return {"bytes": len(raw), "written": written, "error": error_message}


# Exact name -> ARPHRD mapping for built-in non-Ethernet L3 kernel tunnel
# fallback devices (Linux include/uapi/linux/if_arp.h), including L3 GRE
# fallbacks (`gre0` = ARPHRD_IPGRE 778, `ip6gre0` = ARPHRD_IP6GRE 823).
# L2 Ethernet-typed GRETAP/ERSPAN devices (`gretap0`/`erspan0`, ARPHRD_ETHER=1)
# and generic tun/tap/WireGuard interfaces (ARPHRD_NONE=65534) are excluded.
KERNEL_TUNNEL_FALLBACK_ARPHRD = {
    "sit0": 776,  # ARPHRD_SIT
    "tunl0": 768,  # ARPHRD_TUNNEL
    "ip6tnl0": 769,  # ARPHRD_TUNNEL6
    "gre0": 778,  # ARPHRD_IPGRE
    "ip6gre0": 823,  # ARPHRD_IP6GRE
    "ip_vti0": 768,  # ARPHRD_TUNNEL
    "ip6_vti0": 769,  # ARPHRD_TUNNEL6
}


def _is_inactive_kernel_tunnel_placeholder(sys_net_dir, iface):
    """Returns True only for built-in non-Ethernet L3 kernel tunnel fallback
    devices (e.g. sit0 on Linux 6.12 VZ kernels) that have no backing hardware
    `device` entry (verified fail-closed via lstat), are administratively DOWN
    (IFF_UP == 0), and match their exact expected ARPHRD type."""
    expected_arphrd = KERNEL_TUNNEL_FALLBACK_ARPHRD.get(iface)
    if expected_arphrd is None:
        return False
    iface_dir = os.path.join(sys_net_dir, iface)
    try:
        os.lstat(os.path.join(iface_dir, "device"))
    except FileNotFoundError:
        pass
    except OSError:
        return False
    else:
        return False
    flags_path = os.path.join(iface_dir, "flags")
    type_path = os.path.join(iface_dir, "type")
    try:
        with open(flags_path, "r", encoding="utf-8") as fp:
            flags = int(fp.read().strip(), 16)
        with open(type_path, "r", encoding="utf-8") as fp:
            arp_type = int(fp.read().strip(), 10)
    except (OSError, ValueError):
        return False
    if (flags & 0x1) != 0:
        return False
    if arp_type != expected_arphrd:
        return False
    return True


def inspect_guest_isolation(sys_net_dir="/sys/class/net", proc_mounts="/proc/mounts"):
    net_inspected = False
    interfaces = []
    if os.path.isdir(sys_net_dir):
        try:
            interfaces = sorted(os.listdir(sys_net_dir))
            net_inspected = True
        except OSError:
            net_inspected = False
    ignored_tunnels = []
    non_loopback = []
    for iface in interfaces:
        if iface == "lo":
            continue
        if _is_inactive_kernel_tunnel_placeholder(sys_net_dir, iface):
            ignored_tunnels.append(iface)
            continue
        non_loopback.append(iface)
    no_nic = net_inspected and len(non_loopback) == 0

    mounts_inspected = False
    shared_mounts = []
    if os.path.isfile(proc_mounts):
        try:
            with open(proc_mounts, "r", encoding="utf-8", errors="replace") as fp:
                for line in fp:
                    parts = line.split()
                    if len(parts) >= 3 and parts[2] in SHARED_FS_TYPES:
                        shared_mounts.append({"mountPoint": parts[1], "fsType": parts[2]})
            mounts_inspected = True
        except OSError:
            mounts_inspected = False
    return {
        "netInspected": net_inspected,
        "mountsInspected": mounts_inspected,
        "interfaces": interfaces,
        "nonLoopbackInterfaces": non_loopback,
        "ignoredInactiveKernelTunnels": ignored_tunnels,
        "noNic": no_nic,
        "sharedMounts": shared_mounts,
        "hasDirectoryShare": (not mounts_inspected) or len(shared_mounts) > 0,
    }


def start_model_bridge(vsock_script, *, cid, model_port, unix_model=None):
    cmd = [
        sys.executable,
        str(vsock_script),
        "model-bridge",
        "--listen",
        "127.0.0.1",
        "--local-port",
        "0",
    ]
    if unix_model:
        cmd.extend(["--unix", str(unix_model)])
    else:
        cmd.extend(["--cid", str(cid), "--port", str(model_port)])

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    first_line = proc.stdout.readline()
    if not first_line:
        try:
            _, stderr_out = proc.communicate(timeout=5.0)
        except subprocess.TimeoutExpired:
            stop_process(proc)
            stderr_out = ""
        raise RuntimeError(
            f"model-bridge failed before announcing port (rc={proc.returncode}): {(stderr_out or '').strip()}"
        )
    try:
        info = json.loads(first_line)
    except Exception as exc:
        stop_process(proc)
        raise RuntimeError(
            f"model-bridge announced non-JSON bind address: {first_line.strip()!r}"
        ) from exc
    if not isinstance(info, dict):
        stop_process(proc)
        raise RuntimeError(f"model-bridge announced invalid bind address: {info!r}")
    host = info.get("host")
    port = info.get("port")
    if (
        host != "127.0.0.1"
        or not isinstance(port, int)
        or isinstance(port, bool)
        or not (1 <= port <= 65535)
    ):
        stop_process(proc)
        raise RuntimeError(f"model-bridge announced invalid bind address: {info!r}")
    return proc, host, port


def stop_process(proc, grace_seconds=5.0):
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=grace_seconds)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass


def verify_model_proxy_health(host, port, expected_nonce, timeout=10.0):
    url = f"http://{host}:{port}/__health"
    req = urllib.request.Request(url, method="GET")
    try:
        with _DIRECT_HTTP_OPENER.open(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace").strip()
            if resp.status != 200:
                raise RuntimeError(f"model-proxy /__health returned HTTP {resp.status}")
    except (OSError, urllib.error.URLError) as exc:
        raise RuntimeError(f"model-proxy /__health check failed: {exc}") from exc
    if body != expected_nonce:
        raise RuntimeError(
            f"model-proxy /__health nonce mismatch: got {body!r}, expected {expected_nonce!r}"
        )
    return {"ok": True, "nonce": body}


def verify_bundle_header(bundle_path, base_oid, head_oid):
    """Verifies a Git v2/v3 bundle header in pure Python without requiring `git`.

    `head_oid` must appear as an advertised (non-prerequisite) ref contained in
    the bundle. `base_oid` may appear either as an advertised ref or as a
    `-`<oid> prerequisite line (incremental bundles list the base commit as a
    prerequisite).
    """
    if not OID_RE.fullmatch(base_oid) or not OID_RE.fullmatch(head_oid):
        raise RuntimeError("baseRefOid and headRefOid must be 40-char lowercase hex")
    advertised = set()
    prerequisites = set()
    with open(bundle_path, "rb") as fp:
        first = fp.readline(256).decode("utf-8", errors="replace").strip()
        if first not in ("# v2 git bundle", "# v3 git bundle"):
            raise RuntimeError(f"unexpected git bundle header: {first!r}")
        for _ in range(1024):
            raw_line = fp.readline(4096)
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if line == "":
                break
            if line.startswith("-"):
                token = line[1:].split(None, 1)[0]
                if OID_RE.fullmatch(token):
                    prerequisites.add(token)
            else:
                token = line.split(None, 1)[0]
                if OID_RE.fullmatch(token):
                    advertised.add(token)
    has_base = base_oid in advertised or base_oid in prerequisites
    has_head = head_oid in advertised
    if not has_base or not has_head:
        raise RuntimeError(
            f"bundle header missing required OIDs (base={has_base}, head={has_head})"
        )
    return {
        "verified": True,
        "skipped": True,
        "headerVerified": True,
        "baseRefOid": base_oid,
        "headRefOid": head_oid,
        "changedFiles": [],
    }


def materialize_bundle(bundle_path, repo_dir, base_oid, head_oid):
    if not OID_RE.fullmatch(base_oid) or not OID_RE.fullmatch(head_oid):
        raise RuntimeError("baseRefOid and headRefOid must be 40-char lowercase hex")
    bundle_path = Path(bundle_path).resolve()
    repo_dir = Path(repo_dir).resolve()
    os.makedirs(repo_dir, mode=0o700, exist_ok=True)
    git_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(Path(repo_dir).parent),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
    }

    def run_git(args, stdin_text=None):
        res = subprocess.run(
            ["git", "-C", str(repo_dir), *args],
            env=git_env,
            input=stdin_text,
            text=True,
            capture_output=True,
            timeout=120,
        )
        if res.returncode != 0:
            raise RuntimeError(
                f"git {' '.join(args)} failed (rc={res.returncode}): {res.stderr.strip()}"
            )
        return res.stdout.strip()

    run_git(["init", "-q"])
    run_git(["bundle", "unbundle", str(bundle_path)])
    all_objs = run_git(
        ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"]
    )
    commit_oids = {
        parts[1]
        for line in all_objs.splitlines()
        for parts in [line.split()]
        if len(parts) == 2 and parts[0] == "commit" and OID_RE.fullmatch(parts[1])
    }
    if commit_oids:
        parent_lines = run_git(
            ["log", "--no-walk=unsorted", "--stdin", "--format=%H %P"],
            stdin_text="\n".join(sorted(commit_oids)) + "\n",
        )
        shallow_roots = []
        for line in parent_lines.splitlines():
            parts = line.split()
            if not parts:
                continue
            oid, parents = parts[0], parts[1:]
            if any(p not in commit_oids for p in parents):
                shallow_roots.append(oid)
        if shallow_roots:
            shallow_path = repo_dir / ".git" / "shallow"
            shallow_path.write_text(
                "\n".join(sorted(set(shallow_roots))) + "\n", encoding="utf-8"
            )
            os.chmod(shallow_path, 0o644)
    resolved_base = run_git(["rev-parse", "--verify", f"{base_oid}^{{commit}}"])
    resolved_head = run_git(["rev-parse", "--verify", f"{head_oid}^{{commit}}"])
    if resolved_base != base_oid or resolved_head != head_oid:
        raise RuntimeError(
            f"bundle OID mismatch: base={resolved_base}, head={resolved_head}"
        )
    run_git(["checkout", "-q", "--detach", head_oid])
    checked_head = run_git(["rev-parse", "HEAD"])
    if checked_head != head_oid:
        raise RuntimeError(f"checked-out HEAD {checked_head} != {head_oid}")
    diff_stat = run_git(["diff", "--name-only", f"{base_oid}..{head_oid}"])
    changed_files = [line for line in diff_stat.splitlines() if line]
    return {
        "verified": True,
        "repoDir": str(repo_dir),
        "baseRefOid": resolved_base,
        "headRefOid": checked_head,
        "changedFiles": changed_files,
    }


def _force_write_text(path, text):
    """Writes a harness-owned artifact even if a workload replaced the path
    with a symlink, directory, FIFO, or other special file."""
    p = Path(path)
    if p.is_symlink():
        p.unlink()
    elif p.is_dir():
        shutil.rmtree(p)
    elif p.exists():
        p.unlink()
    p.write_text(text, encoding="utf-8")


def write_runtime_log(
    artifacts_dir,
    *,
    manifest,
    isolation,
    entropy_status,
    materialized,
    bridge_url,
    model_probe_status,
    checks,
    dep_gateway_health=None,
):
    os.makedirs(artifacts_dir, mode=0o700, exist_ok=True)
    logs_dir = Path(artifacts_dir) / "logs"
    if logs_dir.is_symlink() or (logs_dir.exists() and not logs_dir.is_dir()):
        logs_dir.unlink()
    logs_dir.mkdir(mode=0o700, exist_ok=True)
    runtime_log = {
        "schemaVersion": "verify-pr-guest-runtime-v1",
        "runId": manifest["runId"],
        "repo": manifest["repo"],
        "prNumber": manifest["prNumber"],
        "baseRefOid": manifest["baseRefOid"],
        "headRefOid": manifest["headRefOid"],
        "bundleSha256": manifest["bundleSha256"],
        "bundleBytes": manifest["bundleBytes"],
        "isolation": isolation,
        "entropy": entropy_status,
        "materialized": materialized,
        "hasModelProxy": manifest["modelProxy"] is not None,
        "hasDepGateway": manifest.get("depGateway") is not None,
        "depGatewayHealth": dep_gateway_health,
        "bridgeUrl": bridge_url,
        "modelProbeStatus": model_probe_status,
        "checks": checks,
        "error": None,
    }
    _force_write_text(
        logs_dir / "guest-runtime.json",
        json.dumps(runtime_log, indent=2) + "\n",
    )


def build_self_test_payloads(
    *,
    manifest,
    isolation,
    entropy_status,
    materialized,
    model_health,
    bridge_url,
    model_probe_status,
    error_message=None,
    include_model_probe=True,
    skill_digest=None,
):
    """Builds harness-authored inconclusive diagnostic artifacts in process memory
    so neither a failing workload nor a detached setsid descendant can overwrite
    uploaded bytes on disk."""
    checks = [
        {"name": "entropy-injected", "ok": bool(entropy_status.get("written"))},
        {"name": "guest-no-nic", "ok": bool(isolation.get("noNic"))},
        {
            "name": "guest-no-directory-share",
            "ok": not bool(isolation.get("hasDirectoryShare")),
        },
        {
            "name": "bundle-verified",
            "ok": bool(materialized and materialized.get("verified")),
        },
    ]
    if manifest["modelProxy"] is not None:
        checks.append(
            {"name": "model-proxy-health-nonce", "ok": model_health is not None}
        )
        if include_model_probe:
            checks.append(
                {"name": "model-proxy-probe", "ok": model_probe_status == 200}
            )
    checks.append({"name": "workload-completed", "ok": False})
    if error_message is not None:
        checks.append({"name": "guest-lifecycle-error", "ok": False})

    failed = [c for c in checks if not c["ok"]]
    verdict = "inconclusive"
    passed_count = len(checks) - len(failed)
    total_count = len(checks)

    def _failure_reason(check_name):
        if check_name == "guest-lifecycle-error" and error_message:
            return error_message
        if check_name == "workload-completed":
            return (
                error_message
                if error_message
                else "no verification workload was executed (guest self-test only)"
            )
        return f"guest check failed: {check_name}"

    assertions_text = (
        json.dumps(
            {
                "pass": passed_count,
                "fail": len(failed),
                "total": total_count,
                "failures": [
                    {
                        "id": c["name"],
                        "attribution": "harness",
                        "reason": _failure_reason(c["name"]),
                    }
                    for c in failed
                ],
            },
            indent=2,
        )
        + "\n"
    )
    if materialized is None or materialized.get("skipped"):
        changed_display = "unknown"
    else:
        changed_display = str(len(materialized.get("changedFiles", [])))
    report_lines = [
        f"{verdict} · {passed_count} passed · {len(failed)} failed · {total_count} total · {manifest['headRefOid']}",
        "",
        "## Methodology",
        "",
        "**Boundary.** Hardware-isolated microVM executed by verify-pr-vm-guest-runner.",
        "",
        f"- Run ID: `{manifest['runId']}`",
        f"- Base OID: `{manifest['baseRefOid']}`",
        f"- Head OID: `{manifest['headRefOid']}`",
        f"- Changed files in bundle: {changed_display}",
    ]
    if error_message:
        report_lines.append(f"- Guest lifecycle error: `{error_message}`")
    report_lines.append("")
    comment_lines = [
        f"{verdict} ({passed_count}/{total_count} guest checks passed for `{manifest['headRefOid']}`)"
    ]
    if skill_digest is not None:
        comment_lines.extend(
            [
                "",
                f"_— verify-pr-guest-runner via Qwen Code /verify-pr (v0.28.7; skill {skill_digest})_",
            ]
        )
    runtime_log = {
        "schemaVersion": "verify-pr-guest-runtime-v1",
        "runId": manifest["runId"],
        "repo": manifest["repo"],
        "prNumber": manifest["prNumber"],
        "baseRefOid": manifest["baseRefOid"],
        "headRefOid": manifest["headRefOid"],
        "bundleSha256": manifest["bundleSha256"],
        "bundleBytes": manifest["bundleBytes"],
        "isolation": isolation,
        "entropy": entropy_status,
        "materialized": materialized,
        "hasModelProxy": manifest["modelProxy"] is not None,
        "bridgeUrl": bridge_url,
        "modelProbeStatus": model_probe_status,
        "checks": checks,
        "error": error_message,
    }
    return {
        "verdict.txt": f"{verdict}\n".encode("utf-8"),
        "assertions.json": assertions_text.encode("utf-8"),
        "report.md": "\n".join(report_lines).encode("utf-8"),
        "comment.md": ("\n".join(comment_lines) + "\n").encode("utf-8"),
        "logs/guest-runtime.json": (json.dumps(runtime_log, indent=2) + "\n").encode(
            "utf-8"
        ),
    }


def upload_memory_artifacts(vsock_mod, upload_ns, artifacts_map):
    """Streams in-memory artifact bytes directly to the host collector using the
    exact same frame protocol as `cmd_upload_artifacts`."""
    names = sorted(artifacts_map.keys())
    chunk_size = getattr(vsock_mod, "UPLOAD_CHUNK_SIZE", 2048)
    with vsock_mod.connect_endpoint(upload_ns, timeout=30.0) as sock:
        sock.sendall(vsock_mod.GREETING)
        ack = vsock_mod.recv_exact(sock, len(vsock_mod.ACK))
        if ack != vsock_mod.ACK:
            raise RuntimeError(f"unexpected collector ack: {ack!r}")
        vsock_mod.send_frame(sock, "H", b"report-v1")
        for rel_name in names:
            raw = artifacts_map[rel_name]
            if isinstance(raw, str):
                raw = raw.encode("utf-8")
            vsock_mod.send_frame(
                sock,
                "B",
                struct.pack(">Q", len(raw)) + rel_name.encode("utf-8"),
            )
            digest = hashlib.sha256(raw).hexdigest().encode("ascii")
            for offset in range(0, len(raw), chunk_size):
                vsock_mod.send_frame(sock, "C", raw[offset : offset + chunk_size])
            vsock_mod.send_frame(sock, "E", digest)
        vsock_mod.send_frame(sock, "R", b"")
        reply = sock.recv(256)
        if not reply.startswith(b"O"):
            raise RuntimeError(f"collector rejected round: {reply!r}")
    sys.stdout.write(json.dumps({"uploaded": names, "ok": True}) + "\n")
    return 0


def _validate_runtime_args(args):
    for name in ("cid", "workload_timeout"):
        val = getattr(args, name)
        if not isinstance(val, int) or isinstance(val, bool) or val <= 0:
            raise RuntimeError(f"invalid --{name.replace('_', '-')}: expected positive integer")
    for name in ("collector_port", "input_port", "model_port", "dep_port"):
        val = getattr(args, name)
        if (
            not isinstance(val, int)
            or isinstance(val, bool)
            or not (1 <= val <= MAX_VSOCK_PORT)
        ):
            raise RuntimeError(
                f"invalid --{name.replace('_', '-')}: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
            )


def run_guest_round(args):
    _validate_runtime_args(args)
    vsock_script = resolve_vsock_script(args.vsock_script)
    vsock_mod = load_vsock_module(vsock_script)

    work_root = (
        Path(args.work_dir)
        if args.work_dir
        else Path(tempfile.mkdtemp(prefix="qc-guest-"))
    )
    work_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    work_root = work_root.resolve()
    inputs_dir = work_root / "inputs"
    repo_dir = work_root / "repo"
    repo_dir.mkdir(mode=0o700, exist_ok=True)
    artifacts_dir = work_root / "artifacts"
    artifacts_dir.mkdir(mode=0o700, exist_ok=True)

    # 1. Fetch manifest + bundle via vsock input port (53)
    fetch_ns = argparse.Namespace(
        cid=args.cid,
        port=args.input_port,
        unix=args.unix_input,
        out=str(inputs_dir),
    )
    rc_fetch = vsock_mod.cmd_fetch_inputs(fetch_ns)
    if rc_fetch != 0:
        raise RuntimeError(f"fetch-inputs failed with rc={rc_fetch}")

    manifest = json.loads((inputs_dir / "manifest.json").read_text(encoding="utf-8"))
    entropy_hex = (inputs_dir / "entropy.hex").read_text(encoding="utf-8").strip()
    bundle_path = inputs_dir / "round.bundle"

    # 2. Mix host-supplied entropy into /dev/urandom
    entropy_status = inject_entropy(entropy_hex, urandom_path=args.urandom_path)

    # 3. Inspect guest isolation invariants
    isolation = inspect_guest_isolation(
        sys_net_dir=args.sys_net_dir,
        proc_mounts=args.proc_mounts,
    )

    workload_path = args.workload
    if workload_path is None:
        if os.path.isfile("/opt/qwen/workload.sh"):
            workload_path = "/opt/qwen/workload.sh"
        elif os.path.isfile("/opt/qwen/guest-workload.py"):
            workload_path = "/opt/qwen/guest-workload.py"
    # Anchor only relative paths containing a path separator to the launch
    # directory via os.path.join(os.getcwd(), ...) — avoiding both symlink
    # dereferencing (preserving $0) and lexical normpath collapsing of `..`
    # across directory symlinks — while keeping bare-command PATH lookup intact.
    if (
        workload_path is not None
        and not os.path.isabs(workload_path)
        and (
            os.path.sep in workload_path
            or (os.path.altsep and os.path.altsep in workload_path)
        )
    ):
        workload_path = os.path.join(os.getcwd(), workload_path)

    materialized = None
    bridge_proc = None
    bridge_url = None
    model_health = None
    model_probe_status = None
    dep_bridge_proc = None
    dep_bridge_url = None
    dep_gateway_health = None
    workload_rc = 0
    round_error = None
    # Never default upload_dir to artifacts_dir: a workload's directory only
    # becomes upload-eligible after the workload completes with exit code 0.
    upload_dir = None
    upload_payload = None

    skill_digest = getattr(args, "skill_digest", None)
    if skill_digest is not None and not SKILL_DIGEST_RE.fullmatch(skill_digest):
        raise RuntimeError(f"invalid skill digest: {skill_digest!r}")

    try:
        # Fail-closed gate for workload rounds before materialization or execution
        if workload_path is not None:
            breaches = []
            if not entropy_status["written"]:
                breaches.append(
                    f"entropy-write-failed:{entropy_status.get('error') or 'unwritten'}"
                )
            if not isolation["noNic"]:
                breaches.append(
                    f"non-loopback-nic:{','.join(isolation['nonLoopbackInterfaces']) or 'uninspected'}"
                )
            if isolation["hasDirectoryShare"]:
                breaches.append(
                    "shared-mount-detected"
                    if isolation["mountsInspected"]
                    else "mounts-uninspected"
                )
            if breaches:
                raise RuntimeError(f"guest isolation breach ({'; '.join(breaches)})")

        # 4. Materialize git workspace (or verify bundle header when --skip-materialize is requested)
        if args.skip_materialize:
            materialized = verify_bundle_header(
                bundle_path,
                manifest["baseRefOid"],
                manifest["headRefOid"],
            )
        else:
            materialized = materialize_bundle(
                bundle_path,
                repo_dir,
                manifest["baseRefOid"],
                manifest["headRefOid"],
            )

        # 5. Start loopback model-bridge when manifest.modelProxy is present
        proxy = manifest.get("modelProxy")
        if proxy is not None:
            raw_port = proxy.get("port")
            if raw_port is None:
                negotiated_port = args.model_port
            elif (
                isinstance(raw_port, int)
                and not isinstance(raw_port, bool)
                and 1 <= raw_port <= MAX_VSOCK_PORT
            ):
                negotiated_port = raw_port
            else:
                raise RuntimeError(
                    f"invalid manifest.modelProxy.port: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
                )
            bridge_proc, b_host, b_port = start_model_bridge(
                vsock_script,
                cid=args.cid,
                model_port=negotiated_port,
                unix_model=args.unix_model,
            )
            model_health = verify_model_proxy_health(b_host, b_port, proxy["nonce"])
            base_path = proxy.get("basePath") or "/v1"
            if not base_path.startswith("/"):
                base_path = "/" + base_path
            bridge_url = f"http://{b_host}:{b_port}{base_path}"

        # 5b. Start loopback dependency-gateway bridge when manifest.depGateway is present
        dep_gw = manifest.get("depGateway")
        if dep_gw is not None:
            raw_dep_port = dep_gw.get("port")
            if raw_dep_port is None:
                negotiated_dep_port = args.dep_port
            elif (
                isinstance(raw_dep_port, int)
                and not isinstance(raw_dep_port, bool)
                and 1 <= raw_dep_port <= MAX_VSOCK_PORT
            ):
                negotiated_dep_port = raw_dep_port
            else:
                raise RuntimeError(
                    f"invalid manifest.depGateway.port: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
                )
            dep_bridge_proc, d_host, d_port = start_model_bridge(
                vsock_script,
                cid=args.cid,
                model_port=negotiated_dep_port,
                unix_model=args.unix_dep,
            )
            dep_gateway_health = verify_model_proxy_health(
                d_host, d_port, dep_gw["nonce"]
            )
            dep_bridge_url = f"http://{d_host}:{d_port}/t/{dep_gw['token']}"

        # 6. Run workload or built-in self-test
        if workload_path:
            write_runtime_log(
                artifacts_dir,
                manifest=manifest,
                isolation=isolation,
                entropy_status=entropy_status,
                materialized=materialized,
                bridge_url=bridge_url,
                model_probe_status=model_probe_status,
                dep_gateway_health=dep_gateway_health,
                checks=[
                    {"name": "entropy-injected", "ok": True},
                    {"name": "guest-no-nic", "ok": True},
                    {"name": "guest-no-directory-share", "ok": True},
                    {"name": "bundle-verified", "ok": True},
                ],
            )
            workload_env = {
                "PATH": os.environ.get(
                    "PATH", "/opt/python/bin:/usr/local/bin:/usr/bin:/bin"
                ),
                "HOME": str(work_root),
                "TMPDIR": str(work_root),
                "LANG": "C.UTF-8",
                "LC_ALL": "C.UTF-8",
                "QWEN_VERIFY_RUN_ID": manifest["runId"],
                "QWEN_VERIFY_REPO": manifest["repo"],
                "QWEN_VERIFY_BASE_OID": manifest["baseRefOid"],
                "QWEN_VERIFY_HEAD_OID": manifest["headRefOid"],
                "QWEN_VERIFY_WORKSPACE": str(repo_dir),
                "QWEN_VERIFY_INPUTS_DIR": str(inputs_dir),
                "QWEN_VERIFY_ARTIFACTS_DIR": str(artifacts_dir),
            }
            if manifest.get("prNumber") is not None:
                workload_env["QWEN_VERIFY_PR_NUMBER"] = str(manifest["prNumber"])
            if args.skill_digest:
                workload_env["QWEN_VERIFY_SKILL_DIGEST"] = args.skill_digest
            derived_agent_timeout = (
                args.workload_timeout - 60
                if args.workload_timeout > 90
                else max(5, int(args.workload_timeout * 0.8))
            )
            workload_env["QWEN_VERIFY_AGENT_TIMEOUT"] = str(derived_agent_timeout)
            for opt_key in (
                "QWEN_VERIFY_CLI_BIN",
                "QWEN_VERIFY_AGENT_TIMEOUT",
                "QWEN_VERIFY_AGENT_USER",
                "QWEN_VERIFY_KEEP_ROOT",
                "QWEN_VERIFY_MODEL",
            ):
                if os.environ.get(opt_key):
                    workload_env[opt_key] = os.environ[opt_key]
            if os.environ.get("LD_LIBRARY_PATH"):
                workload_env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
            if proxy is not None and bridge_url is not None:
                workload_env["OPENAI_BASE_URL"] = bridge_url
                workload_env["OPENAI_API_KEY"] = proxy["token"]
                workload_env["QWEN_VERIFY_MODEL_NONCE"] = proxy["nonce"]
                if proxy.get("model"):
                    workload_env["OPENAI_MODEL"] = proxy["model"]
            if dep_gw is not None and dep_bridge_url is not None:
                workload_env["QWEN_VERIFY_DEP_GATEWAY_URL"] = dep_bridge_url
                workload_env["QWEN_VERIFY_DEP_GATEWAY_ROUTES"] = ",".join(
                    dep_gw.get("routes") or []
                )
                workload_env["QWEN_VERIFY_DEP_NONCE"] = dep_gw["nonce"]
            # Run workload in its own session so a timeout kills the entire
            # process group instead of leaving orphaned children writing to artifacts_dir.
            workload_cmd = (
                [sys.executable, workload_path]
                if str(workload_path).endswith(".py")
                else [workload_path]
            )
            proc = subprocess.Popen(
                workload_cmd,
                cwd=str(repo_dir),
                env=workload_env,
                start_new_session=True,
            )
            try:
                workload_rc = proc.wait(timeout=args.workload_timeout)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    try:
                        proc.kill()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    pass
                raise
            if workload_rc != 0:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
                raise RuntimeError(f"workload exited with rc={workload_rc}")
            # Reap any remaining background children in the workload session
            # before uploading artifacts_dir so nothing can mutate files mid-upload.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            upload_dir = artifacts_dir
        else:
            if proxy is not None and bridge_url is not None:
                probe_req = urllib.request.Request(
                    f"{bridge_url.rstrip('/')}/chat/completions",
                    data=b'{"model":"verify-pr-self-test","messages":[]}',
                    headers={
                        "Authorization": f"Bearer {proxy['token']}",
                        "Content-Type": "application/json",
                    },
                    method="POST",
                )
                try:
                    with _DIRECT_HTTP_OPENER.open(probe_req, timeout=15.0) as resp:
                        resp.read(4096)
                        model_probe_status = resp.status
                except urllib.error.HTTPError as exc:
                    model_probe_status = exc.code
            # Self-test verifies plumbing only and never runs a PR workload, so
            # it streams an in-memory inconclusive report (workload-completed=false).
            upload_payload = build_self_test_payloads(
                manifest=manifest,
                isolation=isolation,
                entropy_status=entropy_status,
                materialized=materialized,
                model_health=model_health,
                bridge_url=bridge_url,
                model_probe_status=model_probe_status,
                skill_digest=skill_digest,
            )
    except Exception as exc:
        round_error = exc
        upload_dir = None
        # Build demoted inconclusive artifacts in memory so neither a stale
        # workload verdict, an ENOSPC disk, nor a detached setsid poller can
        # cause merge-ready to be uploaded.
        if upload_payload is None:
            upload_payload = build_self_test_payloads(
                manifest=manifest,
                isolation=isolation,
                entropy_status=entropy_status,
                materialized=materialized,
                model_health=model_health,
                bridge_url=bridge_url,
                model_probe_status=model_probe_status,
                error_message=str(exc),
                include_model_probe=(workload_path is None),
                skill_digest=skill_digest,
            )
        raise
    finally:
        stop_process(dep_bridge_proc)
        stop_process(bridge_proc)
        # 7. Upload only harness-approved artifacts (in-memory demoted/self-test
        # bytes or a completed rc==0 workload directory). If building demoted
        # artifacts failed, upload nothing rather than leaking stale files.
        if upload_payload is not None or upload_dir is not None:
            upload_ns = argparse.Namespace(
                cid=args.cid,
                port=args.collector_port,
                unix=args.unix_collector,
                dir=str(upload_dir) if upload_dir is not None else "",
            )
            try:
                if upload_payload is not None:
                    rc_upload = upload_memory_artifacts(
                        vsock_mod, upload_ns, upload_payload
                    )
                else:
                    rc_upload = vsock_mod.cmd_upload_artifacts(upload_ns)
                if rc_upload != 0 and round_error is None:
                    raise RuntimeError(f"upload-artifacts failed with rc={rc_upload}")
            except Exception as upload_exc:
                if round_error is None:
                    raise
                sys.stderr.write(
                    f"guest-runner: artifact upload after error failed: {upload_exc}\n"
                )
    return workload_rc


def build_arg_parser():
    parser = argparse.ArgumentParser(
        description="Standard guest lifecycle runner for NIC-less /verify-pr microVMs"
    )
    parser.add_argument("--from-cmdline", action="store_true")
    parser.add_argument("--cmdline-file", default="/proc/cmdline")
    parser.add_argument("--cid", type=int, default=DEFAULT_CID)
    parser.add_argument("--collector-port", type=int, default=DEFAULT_COLLECTOR_PORT)
    parser.add_argument("--input-port", type=int, default=DEFAULT_INPUT_PORT)
    parser.add_argument("--model-port", type=int, default=DEFAULT_MODEL_PORT)
    parser.add_argument("--dep-port", type=int, default=DEFAULT_DEP_PORT)
    parser.add_argument("--unix-collector", default=None)
    parser.add_argument("--unix-input", default=None)
    parser.add_argument("--unix-model", default=None)
    parser.add_argument("--unix-dep", default=None)
    parser.add_argument("--vsock-script", default=None)
    parser.add_argument("--work-dir", default=None)
    parser.add_argument("--skip-materialize", action="store_true")
    parser.add_argument("--workload", default=None)
    parser.add_argument("--workload-timeout", type=int, default=DEFAULT_WORKLOAD_TIMEOUT)
    parser.add_argument("--skill-digest", default=None)
    parser.add_argument("--urandom-path", default="/dev/urandom")
    parser.add_argument("--sys-net-dir", default="/sys/class/net")
    parser.add_argument("--proc-mounts", default="/proc/mounts")
    return parser


def _parse_positive_int(name, raw):
    if not isinstance(raw, str) or not re.fullmatch(r"[1-9][0-9]*", raw):
        raise RuntimeError(f"invalid cmdline qwen.{name}: expected positive integer")
    return int(raw)


def _parse_port(name, raw):
    val = _parse_positive_int(name, raw)
    if val > MAX_VSOCK_PORT:
        raise RuntimeError(
            f"invalid cmdline qwen.{name}: expected 32-bit vsock port in 1..{MAX_VSOCK_PORT}"
        )
    return val


def _parse_skill_digest(raw):
    if not isinstance(raw, str) or not SKILL_DIGEST_RE.fullmatch(raw):
        raise RuntimeError("invalid cmdline qwen.skill: expected 12-char lowercase hex")
    return raw


def apply_cmdline_overrides(args):
    if not args.from_cmdline or not os.path.isfile(args.cmdline_file):
        return args
    text = Path(args.cmdline_file).read_text(encoding="utf-8", errors="replace")
    kv = parse_kernel_cmdline(text)
    if "cid" in kv:
        args.cid = _parse_positive_int("cid", kv["cid"])
    if "collector_port" in kv:
        args.collector_port = _parse_port("collector_port", kv["collector_port"])
    if "input_port" in kv:
        args.input_port = _parse_port("input_port", kv["input_port"])
    if "model_port" in kv:
        args.model_port = _parse_port("model_port", kv["model_port"])
    if "dep_port" in kv:
        args.dep_port = _parse_port("dep_port", kv["dep_port"])
    if "workload" in kv and args.workload is None:
        args.workload = kv["workload"]
    if "workload_timeout" in kv:
        args.workload_timeout = _parse_positive_int(
            "workload_timeout", kv["workload_timeout"]
        )
    if "skill" in kv:
        args.skill_digest = _parse_skill_digest(kv["skill"])
    if kv.get("skip_materialize") == "1":
        args.skip_materialize = True
    return args


def main(argv=None):
    parser = build_arg_parser()
    args = apply_cmdline_overrides(parser.parse_args(argv))
    return run_guest_round(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        sys.stderr.write(f"guest-runner: {exc}\n")
        sys.exit(1)
