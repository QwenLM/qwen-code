#!/usr/bin/env python3
import argparse
import os
import re
import stat
import subprocess
import sys
from contextlib import contextmanager


@contextmanager
def open_entry(parent, name, flags=0, *, missing_ok=False):
    try:
        fd = os.open(name, os.O_PATH | os.O_NOFOLLOW | flags, dir_fd=parent)
    except FileNotFoundError:
        if not missing_ok:
            raise
        yield None
        return
    try:
        yield fd
    finally:
        os.close(fd)


def restore(fd, mode):
    info = os.fstat(fd)
    uid = os.getuid()
    # Resolve the kernel's fd link, not the original pathname: another job
    # can change a directory entry while sudo starts. Keep the fd open until
    # chown returns. Only the existing chown command runs with sudo.
    target = f"/proc/{os.getpid()}/fd/{fd}"
    if info.st_uid != uid:
        if info.st_uid != 0:
            raise ValueError("cache entry is neither root- nor runner-owned")
        subprocess.run(
            ["sudo", "-n", "chown", "--from=0", "--", f"{uid}:{os.getgid()}", target],
            check=True,
        )
        info = os.fstat(fd)
        if info.st_uid != uid:
            raise ValueError("cache entry ownership did not change")
    if (info.st_mode & mode) != mode:
        os.chmod(target, stat.S_IMODE(info.st_mode) | mode)


@contextmanager
def directory(parent, name, repair=True):
    try:
        os.mkdir(name, dir_fd=parent)
    except FileExistsError:
        pass
    with open_entry(parent, name, os.O_DIRECTORY) as fd:
        if repair:
            restore(fd, stat.S_IRWXU)
        else:
            info = os.fstat(fd)
            # A root-owned, non-writable parent can contain an existing cache;
            # traverse it without changing its ownership or permissions.
            if info.st_uid != os.getuid() and (
                info.st_uid != 0 or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
            ):
                raise ValueError(f"{name} is not a trusted cache parent")
        yield fd


def restore_file(parent, name):
    with open_entry(parent, name, missing_ok=True) as fd:
        if fd is None:
            return  # The lock's normal consumer will create it.
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError(f"{name} is not a single-link regular file")
        restore(fd, stat.S_IRUSR | stat.S_IWUSR)


def main(lane, revision):
    home = os.environ["HOME"].rstrip("/")
    if not home or os.path.realpath(home) != home:
        raise ValueError("HOME must be a canonical path below /")
    with open_entry(None, home, os.O_DIRECTORY) as home_fd:
        if os.fstat(home_fd).st_uid != os.getuid():
            raise ValueError("HOME is not runner-owned")
        with directory(home_fd, ".cache", repair=False) as cache_parent:
            with directory(cache_parent, "qwen-code-ci") as cache:
                if lane == "java":
                    restore_file(cache, "sdk-java-tests.lock")
                    with directory(cache, "sdk-java-tests.lock.queue") as queue:
                        restore_file(queue, ".seq")
                else:
                    restore_file(cache, "docker-sandbox-daemon.lock")
                    restore_file(cache, "docker-sandbox-build.lock")
                    restore_file(cache, f"docker-sandbox-build-{lane}-{revision}.lock")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("lane", choices=("e2e", "release", "java"))
    parser.add_argument("revision", nargs="?")
    args = parser.parse_args()
    if args.lane != "java" and not re.fullmatch(r"[0-9a-f]{40}", args.revision or ""):
        parser.error("a full Git SHA is required for a Docker lock")
    try:
        main(args.lane, args.revision)
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Could not restore the shared CI lock cache: {error}")
