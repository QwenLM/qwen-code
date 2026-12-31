// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::process::Child;

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

unsafe extern "C" {
    fn pidfd_open(pid: i32, flags: u32) -> i32;
    fn poll(fds: *mut PollFd, count: usize, timeout: i32) -> i32;
}

pub fn exited(handle: &OwnedFd, timeout: i32) -> io::Result<bool> {
    const POLLIN: i16 = 1;
    const POLLHUP: i16 = 16;
    let mut p = PollFd {
        fd: handle.as_raw_fd(),
        events: POLLIN,
        revents: 0,
    };
    // SAFETY: one writable pollfd, with its descriptor borrowed for the call.
    match unsafe { poll(&mut p, 1, timeout) } {
        -1 => Err(io::Error::last_os_error()),
        0 => Ok(false),
        1 if p.revents == POLLIN || p.revents == (POLLIN | POLLHUP) => Ok(true),
        _ => Err(io::Error::other("unexpected pidfd event")),
    }
}

pub fn handle_pid(handle: &OwnedFd) -> io::Result<i32> {
    let info = fs::read_to_string(format!("/proc/self/fdinfo/{}", handle.as_raw_fd()))?;
    info.lines()
        .find_map(|line| line.strip_prefix("Pid:\t")?.parse().ok())
        .ok_or_else(|| io::Error::other("pidfd fdinfo lacks Pid"))
}

pub fn verify_live_handle(child: &Child, handle: &OwnedFd) -> io::Result<()> {
    if handle_pid(handle)? != child.id() as i32 || exited(handle, 0)? {
        return Err(io::Error::other("stale or mismatched pidfd"));
    }
    Ok(())
}

pub fn observe(child: &Child) -> io::Result<OwnedFd> {
    // SAFETY: our unreaped direct child blocks on stdin until explicitly released.
    let pidfd = unsafe { pidfd_open(child.id() as i32, 0) };
    if pidfd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: pidfd_open returned a fresh descriptor with no other owner.
    let handle = unsafe { OwnedFd::from_raw_fd(pidfd) };
    verify_live_handle(child, &handle)?;
    Ok(handle)
}

pub fn socket(child: &Child, slot: i32) -> io::Result<(u64, u64)> {
    let meta = fs::metadata(format!("/proc/{}/fd/{slot}", child.id()))?;
    if !meta.file_type().is_socket() {
        return Err(io::Error::other("not a socket"));
    }
    Ok((meta.dev(), meta.ino()))
}
