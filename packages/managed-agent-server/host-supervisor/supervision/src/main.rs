// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use d62_process::{exited, observe, socket, verify_live_handle};
use d63_cutoff::{Gate, Loss, watch};
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn raise(signal: i32) -> i32;
    fn pidfd_send_signal(fd: i32, signal: i32, info: *const std::ffi::c_void, flags: u32) -> i32;
}

fn check_cut(mut stream: &UnixStream) -> io::Result<()> {
    stream.set_nonblocking(true)?;
    assert_eq!(stream.read(&mut [0])?, 0);
    assert_eq!(stream.write(b"X").unwrap_err().kind(), ErrorKind::BrokenPipe);
    Ok(())
}

fn application() -> io::Result<()> {
    let mut stream = UnixStream::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut byte = [0];
    stream.read_exact(&mut byte)?;
    assert_eq!(byte, *b"A");
    stream.write_all(b"B")?;
    if stream.read(&mut byte)? == 0 {
        stream.write_all(b"R")?;
    } else {
        assert_eq!(byte, *b"S");
    }
    const SIGSTOP: i32 = 19;
    // SAFETY: stop only this fixture; the supervisor retains the resume handle.
    if unsafe { raise(SIGSTOP) } != 0 {
        return Err(io::Error::last_os_error());
    }
    check_cut(&stream)
}

struct Fixture(std::process::Child);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn stopped(child: &Fixture) -> io::Result<bool> {
    let status = fs::read_to_string(format!("/proc/{}/status", child.0.id()))?;
    Ok(status.lines().any(|line| line.starts_with("State:\tT ")))
}

#[derive(Debug, PartialEq)]
enum Case {
    Disconnect,
    ControlHalf,
    DataHalf,
    Silent,
}

fn exercise(case: Case) -> io::Result<()> {
    let (mut manager, control) = UnixStream::pair()?;
    let (ready, ack) = mpsc::channel();
    let deadline = Instant::now() + Duration::from_secs(2);
    let gate = Gate::new(deadline);
    assert!(gate.admit()?.is_none());
    thread::scope(|scope| {
        let watcher = scope.spawn(|| watch(&gate, control, ready));
        manager.write_all(b"G")?;
        ack.recv_timeout(Duration::from_secs(2)).unwrap();
        let (mut peer, app) = gate.admit()?.unwrap();
        let meta = fs::metadata(format!("/proc/self/fd/{}", app.as_raw_fd()))?;
        let identity = (meta.dev(), meta.ino());
        let mut child = Fixture(
            Command::new("/proc/self/exe")
                .arg("--fixture")
                .env_clear()
                .stdin(Stdio::from(OwnedFd::from(app.try_clone()?)))
                .spawn()?,
        );
        let handle = observe(&child.0)?;
        let mut byte = [0];
        peer.write_all(b"A")?;
        peer.read_exact(&mut byte)?;
        assert_eq!(byte, *b"B");
        if case == Case::DataHalf {
            peer.shutdown(Shutdown::Write)?;
            peer.read_exact(&mut byte)?;
            assert_eq!(byte, *b"R");
        } else {
            peer.write_all(b"S")?;
        }
        while !stopped(&child)? {
            assert!(Instant::now() < deadline && !exited(&handle, 0)?);
            thread::sleep(Duration::from_millis(1));
        }
        verify_live_handle(&child.0, &handle)?;
        assert_eq!(socket(&child.0, 0)?, identity);
        assert!(!gate.frozen() && Instant::now() < deadline);
        match case {
            Case::Silent => (),
            Case::ControlHalf => manager.shutdown(Shutdown::Write)?,
            Case::Disconnect | Case::DataHalf => drop(manager),
        }
        let report = watcher.join().unwrap()?;
        let loss = report.kind;
        if case == Case::Silent {
            assert_eq!(loss, Loss::Expired);
            assert!(report.before_freeze >= deadline);
        } else {
            assert_eq!(loss, Loss::Eof);
            assert!(report.after_freeze < deadline);
        }
        assert!(gate.frozen() && !gate.grant() && gate.admit()?.is_none());
        check_cut(&peer)?;
        check_cut(&app)?;
        assert!(stopped(&child)?);
        verify_live_handle(&child.0, &handle)?;
        assert_eq!(socket(&child.0, 0)?, identity);
        const SIGCONT: i32 = 18;
        // SAFETY: only the direct child's pidfd, no custom signal payload.
        if unsafe { pidfd_send_signal(handle.as_raw_fd(), SIGCONT, std::ptr::null(), 0) } != 0 {
            return Err(io::Error::last_os_error());
        }
        assert!(exited(&handle, 2000)?);
        assert!(child.0.wait()?.success());
        println!("{case:?}: {loss:?} stopped=retained admission=denied EOFx2 EPIPEx2 pidfd=exited domain=unconfirmed");
        Ok(())
    })
}

fn main() -> io::Result<()> {
    match std::env::args_os().skip(1).collect::<Vec<_>>().as_slice() {
        [] => {
            for case in [Case::Disconnect, Case::ControlHalf, Case::DataHalf, Case::Silent] {
                exercise(case)?;
            }
            Ok(())
        }
        [mode] if mode == "--fixture" => application(),
        _ => Err(io::Error::other("no external targets")),
    }
}

#[test]
fn half_close_is_not_cutoff() -> io::Result<()> {
    let (mut a, mut b) = UnixStream::pair()?;
    a.shutdown(Shutdown::Write)?;
    assert_eq!(b.read(&mut [0])?, 0);
    b.write_all(b"R")?;
    let mut byte = [0];
    a.read_exact(&mut byte)?;
    assert_eq!(byte, *b"R");
    Ok(())
}
