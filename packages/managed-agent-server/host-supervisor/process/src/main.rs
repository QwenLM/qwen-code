// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::{SocketAddr, UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

unsafe extern "C" {
    fn pidfd_open(pid: i32, flags: u32) -> i32;
    fn poll(fds: *mut PollFd, count: usize, timeout: i32) -> i32;
    fn pipe2(fds: *mut i32, flags: i32) -> i32;
    fn dup2(oldfd: i32, newfd: i32) -> i32;
    fn close(fd: i32) -> i32;
    fn dup(fd: i32) -> i32;
    fn fcntl(fd: i32, cmd: i32, ...) -> i32;
}

fn exited(handle: &OwnedFd, timeout: i32) -> io::Result<bool> {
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

fn handle_pid(handle: &OwnedFd) -> io::Result<i32> {
    let info = fs::read_to_string(format!("/proc/self/fdinfo/{}", handle.as_raw_fd()))?;
    info.lines()
        .find_map(|line| line.strip_prefix("Pid:\t")?.parse().ok())
        .ok_or_else(|| io::Error::other("pidfd fdinfo lacks Pid"))
}

struct Fixture {
    child: Child,
    output: File,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Fixture {
    fn launch(mode: &str) -> io::Result<(Self, OwnedFd)> {
        let mut fds = [0; 2];
        // SAFETY: fds points to two writable integers; O_CLOEXEC stops sibling fixtures inheriting pipe ends.
        if unsafe { pipe2(fds.as_mut_ptr(), 0o2000000) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: fresh pipe descriptors are owned solely by us here.
        let (r_pipe, w_pipe) =
            unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
        let mut command = Command::new("/proc/self/exe");
        if cfg!(test) {
            command.args(["--exact", "fixture_child_entry", "--ignored", "--quiet"]);
            command.env_clear().env("D62_FIXTURE_MODE", mode);
        } else {
            command.arg(mode).env_clear();
        }
        let (rfd, wfd) = (fds[0], fds[1]);
        // SAFETY: closure only dup2/closes already-valid inherited integers and
        // runs before exec in the spawned child.
        unsafe {
            command.pre_exec(move || {
                if dup2(wfd, 3) < 0 {
                    return Err(io::Error::last_os_error());
                }
                if wfd != 3 {
                    close(wfd);
                }
                if rfd != 3 {
                    close(rfd);
                }
                Ok(())
            });
        }
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        drop(w_pipe);
        let fixture = Self {
            child,
            output: File::from(r_pipe),
        };
        let pidfd = unsafe { pidfd_open(fixture.child.id() as i32, 0) };
        if pidfd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: pidfd_open returned a fresh descriptor with no other owner.
        let handle = unsafe { OwnedFd::from_raw_fd(pidfd) };
        assert!(!exited(&handle, 0)?);
        Ok((fixture, handle))
    }

    fn receive<const N: usize>(&mut self) -> io::Result<[u8; N]> {
        let mut bytes = [0; N];
        self.output.read_exact(&mut bytes)?;
        Ok(bytes)
    }

    fn socket(&self, slot: i32) -> io::Result<(u64, u64)> {
        let meta = fs::metadata(format!("/proc/{}/fd/{slot}", self.child.id()))?;
        if !meta.file_type().is_socket() {
            return Err(io::Error::other("not a socket"));
        }
        Ok((meta.dev(), meta.ino()))
    }

    fn finish(mut self, handle: &OwnedFd, timeout_ms: i32) -> io::Result<()> {
        verify_live_handle(&self.child, handle)?;
        self.child.stdin.take().unwrap().write_all(b"Q")?;
        if !exited(handle, timeout_ms)? {
            return Err(io::Error::other("pidfd exit not observed"));
        }
        if !self.child.wait()?.success() {
            return Err(io::Error::other("child exited nonzero"));
        }
        Ok(())
    }
}

fn fixture(mode: &str) -> io::Result<()> {
    // F_GETFD rejects a closed fd 3. Fixture::launch supplies the pipe.
    if unsafe { fcntl(3, 1) } < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fcntl confirmed fd 3 is open and Fixture::launch binds it to the protocol pipe.
    let mut output = unsafe { File::from_raw_fd(3) };
    let mut input = io::stdin().lock();
    let mut command = [0];
    input.read_exact(&mut command)?;
    if command == *b"L" {
        let listener = UnixListener::bind("")?;
        output.write_all(listener.local_addr()?.as_abstract_name().unwrap())?;
        output.write_all(&listener.as_raw_fd().to_ne_bytes())?;
        let (mut stream, _) = listener.accept()?;
        let alias_fd = if mode == "--fixture-alias" {
            // SAFETY: duplicate listener fd so the slot number differs while the
            // underlying socket object stays identical and survives listener close.
            let fd = unsafe { dup(listener.as_raw_fd()) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            fd
        } else {
            stream.as_raw_fd()
        };
        output.write_all(&alias_fd.to_ne_bytes())?;
        output.flush()?;
        input.read_exact(&mut command)?;
        assert_eq!(command, *b"C");
        if mode != "--fixture-open" {
            drop(listener);
        }
        stream.write_all(b"C")?;
        stream.read_exact(&mut command)?;
        assert_eq!(command, *b"P");
        stream.write_all(b"A")?;
        input.read_exact(&mut command)?;
    }
    assert_eq!(command, *b"Q");
    if mode == "--fixture-slow-exit" {
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    if mode == "--fixture-bad-exit" {
        return Err(io::Error::other("requested nonzero fixture exit"));
    }
    Ok(())
}

fn exercise_sockets(child: &mut Fixture) -> io::Result<()> {
    child.child.stdin.as_mut().unwrap().write_all(b"L")?;
    // Linux autobind chooses five hexadecimal bytes in the abstract namespace.
    let address = SocketAddr::from_abstract_name(child.receive::<5>()?)?;
    let listener = i32::from_ne_bytes(child.receive()?);
    let original = child.socket(listener)?;
    let mut client = UnixStream::connect_addr(&address)?;
    let accepted = i32::from_ne_bytes(child.receive()?);
    let connected = accepted_object(original, child.socket(accepted))?;
    assert_eq!(child.socket(listener)?, original);
    child.child.stdin.as_mut().unwrap().write_all(b"C")?;
    let mut reply = [0];
    client.read_exact(&mut reply)?;
    assert_eq!(reply, *b"C");
    match child.socket(listener) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
        Ok(_) => return Err(io::Error::other("listener slot still open")),
    }
    assert_eq!(child.socket(accepted)?, connected);
    client.write_all(b"P")?;
    client.read_exact(&mut reply)?;
    assert_eq!(reply, *b"A");
    Ok(())
}

fn supervise() -> io::Result<()> {
    let (mut child, first) = Fixture::launch("--fixture")?;
    let (other, second) = Fixture::launch("--fixture")?;
    exercise_sockets(&mut child)?;
    assert!(!exited(&first, 0)?);
    child.finish(&first, 2000)?;
    assert!(!exited(&second, 0)?);
    let (replacement, fresh) = Fixture::launch("--fixture")?;
    assert!(exited(&first, 0)? && !exited(&fresh, 0)?);
    replacement.finish(&fresh, 2000)?;
    other.finish(&second, 2000)?;
    println!(
        "listener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed"
    );
    Ok(())
}

fn verify_live_handle(child: &Child, handle: &OwnedFd) -> io::Result<()> {
    if handle_pid(handle)? != child.id() as i32 || exited(handle, 0)? {
        return Err(io::Error::other("stale or mismatched pidfd"));
    }
    Ok(())
}

fn accepted_object(
    listener: (u64, u64),
    observed: io::Result<(u64, u64)>,
) -> io::Result<(u64, u64)> {
    let connected = observed?;
    if connected == listener {
        return Err(io::Error::other("listener alias"));
    }
    Ok(connected)
}

fn main() -> io::Result<()> {
    run(&std::env::args_os().skip(1).collect::<Vec<_>>())
}

fn run(args: &[std::ffi::OsString]) -> io::Result<()> {
    match args {
        [] => supervise(),
        [mode] if mode == "--fixture" => fixture(mode.to_str().unwrap()),
        _ => Err(io::Error::other("no external targets")),
    }
}

#[cfg(test)]
#[test]
#[ignore]
fn fixture_child_entry() -> io::Result<()> {
    fixture(&std::env::var("D62_FIXTURE_MODE").map_err(io::Error::other)?)
}

#[cfg(test)]
#[track_caller]
fn assert_rejected<T: std::fmt::Debug>(result: io::Result<T>, reason: &str) {
    assert_eq!(result.unwrap_err().to_string(), reason);
}

#[test]
fn rejects_external_targets() {
    assert_rejected(run(&["123".into()]), "no external targets");
    assert_rejected(
        run(&["--fixture".into(), "command".into()]),
        "no external targets",
    );
}

#[test]
fn requires_distinct_socket_evidence() {
    let listener = (1, 2);
    let missing = accepted_object(listener, Err(io::ErrorKind::NotFound.into()));
    assert_eq!(missing.unwrap_err().kind(), io::ErrorKind::NotFound);
    assert_rejected(accepted_object(listener, Ok(listener)), "listener alias");
    assert_eq!(accepted_object(listener, Ok((1, 3))).unwrap(), (1, 3));
}

#[test]
fn supervise_completes_lifecycle() -> io::Result<()> {
    supervise()
}

#[test]
fn rejects_wrong_pidfd_and_false_socket_reports() -> io::Result<()> {
    let stale = "stale or mismatched pidfd";
    let (a, ha) = Fixture::launch("--fixture-alias")?;
    let (b, hb) = Fixture::launch("--fixture")?;
    assert!(!exited(&ha, 50)? && !exited(&hb, 0)?);
    assert_eq!(handle_pid(&ha)?, a.child.id() as i32);
    assert_rejected(verify_live_handle(&a.child, &hb), stale);
    assert_rejected(a.finish(&hb, 2000), stale);
    assert!(exited(&ha, 1000)?);
    assert!(!exited(&hb, 0)?);
    b.finish(&hb, 2000)?;

    let (bad_exit, h_bad) = Fixture::launch("--fixture-bad-exit")?;
    assert_rejected(bad_exit.finish(&h_bad, 2000), "child exited nonzero");

    let (slow, h_slow) = Fixture::launch("--fixture-slow-exit")?;
    assert_rejected(slow.finish(&h_slow, 40), "pidfd exit not observed");

    let (mut dead, h_dead) = Fixture::launch("--fixture")?;
    dead.child.stdin.take().unwrap().write_all(b"Q")?;
    assert!(exited(&h_dead, 1000)?);
    assert_rejected(verify_live_handle(&dead.child, &h_dead), stale);
    assert_rejected(dead.finish(&h_dead, 2000), stale);

    let (mut good, hg) = Fixture::launch("--fixture")?;
    exercise_sockets(&mut good)?;
    good.finish(&hg, 2000)?;

    let (mut alias, h_alias) = Fixture::launch("--fixture-alias")?;
    assert_rejected(exercise_sockets(&mut alias), "listener alias");
    drop(alias);
    assert!(exited(&h_alias, 1000)?);

    let (mut open, h_open) = Fixture::launch("--fixture-open")?;
    assert_rejected(exercise_sockets(&mut open), "listener slot still open");
    drop(open);
    assert!(exited(&h_open, 1000)?);

    // A zombie is already pollable. Only after reaping does fdinfo report Pid: -1.
    for handle in [&ha, &h_bad, &h_slow, &h_dead, &h_alias, &h_open] {
        assert_eq!(handle_pid(handle)?, -1);
    }
    Ok(())
}
