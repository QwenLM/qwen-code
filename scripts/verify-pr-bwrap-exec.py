#!/usr/bin/env python3
# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0

"""Kernel-observed execve launcher for `/verify-pr` Bubblewrap rounds.

Delivered read-only inside the sandbox at `/bwrap-exec.py` via `--ro-bind-data`
and invoked with `python3 -I` (isolated mode, ignoring `PYTHONPATH` and CWD).

Creates an `O_CLOEXEC` pipe, forks, and calls `os.execve` directly (no `/bin/sh`
`ENOEXEC` fallback). The round-start marker is written if and only if the
kernel atomically closes the write end on a successful `execve`, so missing
binaries, broken ELF dynamic loaders, UTF-8 BOM shebangs, non-executable files,
and exceeded `binfmt_script` recursion limits never certify a round, while a
workload that actually runs and exits 126 or 127 still does.

Standard OS `/usr/bin/env` (or `/bin/env`) shebangs are unwrapped before
`os.execve` so an unresolvable or broken `env` target also fails before
`O_CLOEXEC` closes instead of certifying `env` itself.
"""

import errno
import os
import signal
import stat
import sys

BINPRM_BUF_SIZE = 256
MAX_DIRECT_HOPS = 4
MAX_ENV_HOPS = 32
OS_ENV_PATHS = ("/usr/bin/env", "/bin/env")


def resolve_on_path(name, env):
    if "/" in name:
        return name
    for directory in env.get("PATH", "").split(":"):
        candidate = os.path.join(directory or ".", name)
        try:
            st = os.stat(candidate)
            if stat.S_ISREG(st.st_mode) and os.access(candidate, os.X_OK):
                return candidate
        except OSError:
            pass
    return None


def read_shebang(path):
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode) or not os.access(path, os.X_OK):
            return None
        with open(path, "rb") as handle:
            head = handle.read(BINPRM_BUF_SIZE)
    except OSError:
        return None
    if not head.startswith(b"#!"):
        return None
    nl = head.find(b"\n")
    if nl == -1 and len(head) == BINPRM_BUF_SIZE:
        return None
    raw_line = head[2 : nl if nl != -1 else len(head)].rstrip(b"\r")
    text = raw_line.decode("latin1")
    stripped = text.lstrip(" \t")
    words = stripped.split()
    if not words:
        return None
    interp = words[0]
    tail = stripped[len(interp) :].strip()
    return interp, words[1:], tail, text


def is_os_env(interp):
    if not interp.startswith("/") or os.path.basename(interp) != "env":
        return False
    try:
        st = os.stat(interp)
        if not (stat.S_ISREG(st.st_mode) and os.access(interp, os.X_OK)):
            return False
        # Distros such as Ubuntu 25.10+ (uutils/rust-coreutils) or BusyBox link
        # `/usr/bin/env` to a multicall binary outside `OS_ENV_PATHS`, so
        # requiring `realpath(interp) in OS_ENV_PATHS` breaks standard env
        # scripts. Require basename == "env" plus the same inode as one of the
        # OS env entries (so multicall siblings like `/usr/bin/true` never
        # match, while both canonical OS paths and symlinks to OS env do).
        for os_env in OS_ENV_PATHS:
            try:
                if os.path.samefile(interp, os_env):
                    return True
            except OSError:
                pass
        return False
    except OSError:
        return False


def unwrap_os_env(argv, env):
    hops = 0
    cur_argv = list(argv)
    cur_env = dict(env)
    while hops < MAX_ENV_HOPS:
        prog = resolve_on_path(cur_argv[0], cur_env)
        if prog is None:
            return None, None, None, 127

        # Follow at most MAX_DIRECT_HOPS direct `#!` indirections strictly to
        # check whether the chain lands on OS `/usr/bin/env`. If it does not
        # (non-shebang binary, BOM, broken ELF loader, direct `#!` to sh/perl,
        # relative `#!`, custom `*/env`, or >4 direct hops), leave `cur_argv`
        # untouched so the kernel's own `execve` decides directly.
        direct_chain = []
        scan_prog = prog
        env_hit = None
        for _ in range(MAX_DIRECT_HOPS + 1):
            parsed = read_shebang(scan_prog)
            if parsed is None:
                break
            interp, rest, tail, full_text = parsed
            if not interp.startswith("/"):
                break
            if is_os_env(interp):
                env_hit = (scan_prog, interp, rest, tail, full_text)
                break
            direct_chain.append((scan_prog, interp, tail))
            if len(direct_chain) > MAX_DIRECT_HOPS:
                break
            scan_prog = interp

        if env_hit is None:
            return prog, cur_argv, cur_env, 0

        # Expand any direct `#!` hops that preceded the OS `env` script using
        # the kernel's exact one-argument shebang rule.
        for script_path, interp, tail in direct_chain:
            if tail:
                cur_argv = [interp, tail, script_path] + cur_argv[1:]
            else:
                cur_argv = [interp, script_path] + cur_argv[1:]

        env_script, _interp, rest, tail, full_text = env_hit
        if not rest:
            return None, None, None, 127

        split = False
        tokens = list(rest)
        idx = 0
        next_env = dict(cur_env)
        while idx < len(tokens):
            tok = tokens[idx]
            if tok in ("-S", "--split-string"):
                split = True
                idx += 1
                continue
            if tok.startswith("-S") and len(tok) > 2:
                tokens = [tok[2:]] + tokens[idx + 1 :]
                idx = 0
                split = True
                continue
            if tok.startswith("--split-string="):
                tokens = [tok[15:]] + tokens[idx + 1 :]
                idx = 0
                split = True
                continue
            if tok.startswith("-"):
                return None, None, None, 126
            if "=" in tok:
                if not split or tok.startswith("="):
                    return None, None, None, 126
                key, value = tok.split("=", 1)
                next_env[key] = value
                idx += 1
                continue
            break

        if idx >= len(tokens):
            return None, None, None, 127

        if not split:
            cur_argv = [tail, env_script] + cur_argv[1:]
            cur_env = next_env
            hops += 1
            continue

        if any(ch in full_text for ch in ('"', "'", "\\", "$")):
            return None, None, None, 126

        cur_argv = tokens[idx:] + [env_script] + cur_argv[1:]
        cur_env = next_env
        hops += 1

    return None, None, None, 126


def main():
    if len(sys.argv) < 3:
        sys.exit(127)
    marker = sys.argv[1]
    cmd = sys.argv[2:]
    prog, final_argv, final_env, pre_err = unwrap_os_env(cmd, os.environ)
    if pre_err:
        sys.exit(pre_err)

    r_fd, w_fd = os.pipe()
    os.set_inheritable(r_fd, False)
    os.set_inheritable(w_fd, False)
    pid = os.fork()
    if pid == 0:
        try:
            os.close(r_fd)
            # Python sets SIGPIPE and SIGXFSZ to SIG_IGN at startup, and
            # execve(2) preserves SIG_IGN across exec, which alters pipe
            # producer exit codes (e.g. `yes | head -n 1` exits 1 instead of
            # signal 13) and prlimit file-size signals. Restore defaults first.
            for sig_name in ("SIGPIPE", "SIGXFSZ", "SIGXFZ"):
                sig_val = getattr(signal, sig_name, None)
                if sig_val is not None:
                    try:
                        signal.signal(sig_val, signal.SIG_DFL)
                    except (OSError, ValueError):
                        pass
            os.execve(prog, final_argv, final_env)
        except OSError as exc:
            try:
                os.write(w_fd, str(exc.errno or 1).encode("ascii"))
            except OSError:
                pass
            code = (
                126
                if exc.errno
                in (errno.EACCES, errno.ENOEXEC, errno.ELOOP, errno.EISDIR)
                else 127
            )
            os._exit(code)
        except BaseException as exc:
            # Any non-OSError exception before entering kernel execve (e.g.
            # CPython ValueError on embedded NUL in argv/env conversion) must
            # write non-empty bytes to w_fd rather than closing w_fd with EOF,
            # or the parent would misread it as a successful execve.
            try:
                os.write(
                    w_fd,
                    f"ERR:{type(exc).__name__}".encode("ascii", "replace"),
                )
            except OSError:
                pass
            os._exit(126)

    os.close(w_fd)

    def _forward_term(_signum, _frame):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, _forward_term)

    chunks = []
    while True:
        try:
            data = os.read(r_fd, 64)
        except InterruptedError:
            continue
        if not data:
            break
        chunks.append(data)
    os.close(r_fd)

    if not b"".join(chunks):
        try:
            mfd = os.open(
                marker,
                os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW,
                0o600,
            )
            os.close(mfd)
        except OSError:
            pass

    while True:
        try:
            _, status = os.waitpid(pid, 0)
            break
        except InterruptedError:
            continue

    if os.WIFEXITED(status):
        os._exit(os.WEXITSTATUS(status))
    if os.WIFSIGNALED(status):
        os._exit(128 + os.WTERMSIG(status))
    os._exit(1)


if __name__ == "__main__":
    main()
