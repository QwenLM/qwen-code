// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

use std::fs;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::{SocketAddr, UnixListener, UnixStream};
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
}

fn exited(handle: &OwnedFd, timeout: i32) -> io::Result<bool> {
    const POLLIN: i16 = 1;
    const POLLHUP: i16 = 16;
    let mut p = PollFd { fd: handle.as_raw_fd(), events: POLLIN, revents: 0 };
    // SAFETY: one writable pollfd, with its descriptor borrowed for the call.
    match unsafe { poll(&mut p, 1, timeout) } {
        -1 => Err(io::Error::last_os_error()),
        0 => Ok(false),
        1 if p.revents == POLLIN || p.revents == (POLLIN | POLLHUP) => Ok(true),
        _ => Err(io::Error::other("unexpected pidfd event")),
    }
}

struct Fixture(Child);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Fixture {
    fn launch() -> io::Result<(Self, OwnedFd)> {
        let child = Self(Command::new("/proc/self/exe")
            .arg("--fixture")
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?);
        // SAFETY: our unreaped direct child blocks on stdin until explicitly released.
        let fd = unsafe { pidfd_open(child.0.id() as i32, 0) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: pidfd_open returned a fresh descriptor with no other owner.
        let handle = unsafe { OwnedFd::from_raw_fd(fd) };
        assert!(!exited(&handle, 0)?);
        Ok((child, handle))
    }

    fn receive<const N: usize>(&mut self) -> io::Result<[u8; N]> {
        let mut bytes = [0; N];
        self.0.stdout.as_mut().unwrap().read_exact(&mut bytes)?;
        Ok(bytes)
    }

    fn socket(&self, slot: i32) -> io::Result<(u64, u64)> {
        let meta = fs::metadata(format!("/proc/{}/fd/{slot}", self.0.id()))?;
        if !meta.file_type().is_socket() {
            return Err(io::Error::other("not a socket"));
        }
        Ok((meta.dev(), meta.ino()))
    }

    fn finish(mut self, handle: &OwnedFd) -> io::Result<()> {
        self.0.stdin.take().unwrap().write_all(b"Q")?;
        assert!(exited(handle, 2000)?);
        assert!(self.0.wait()?.success());
        Ok(())
    }
}

fn fixture() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut command = [0];
    input.read_exact(&mut command)?;
    if command == *b"L" {
        let listener = UnixListener::bind("")?;
        output.write_all(listener.local_addr()?.as_abstract_name().unwrap())?;
        output.write_all(&listener.as_raw_fd().to_ne_bytes())?;
        output.flush()?;
        let (mut stream, _) = listener.accept()?;
        output.write_all(&stream.as_raw_fd().to_ne_bytes())?;
        output.flush()?;
        input.read_exact(&mut command)?;
        assert_eq!(command, *b"C");
        drop(listener);
        stream.write_all(b"C")?;
        stream.read_exact(&mut command)?;
        assert_eq!(command, *b"P");
        stream.write_all(b"A")?;
        input.read_exact(&mut command)?;
    }
    assert_eq!(command, *b"Q");
    Ok(())
}

fn supervise() -> io::Result<()> {
    let (mut child, first) = Fixture::launch()?;
    let (other, second) = Fixture::launch()?;
    child.0.stdin.as_mut().unwrap().write_all(b"L")?;
    // Linux autobind chooses five hexadecimal bytes in the abstract namespace.
    let address = SocketAddr::from_abstract_name(child.receive::<5>()?)?;
    let listener = i32::from_ne_bytes(child.receive()?);
    let original = child.socket(listener)?;
    let mut client = UnixStream::connect_addr(&address)?;
    let accepted = i32::from_ne_bytes(child.receive()?);
    let connected = accepted_object(original, child.socket(accepted))?;
    assert_eq!(child.socket(listener)?, original);
    child.0.stdin.as_mut().unwrap().write_all(b"C")?;
    let mut reply = [0];
    client.read_exact(&mut reply)?;
    assert_eq!(reply, *b"C");
    assert_eq!(child.socket(listener).unwrap_err().kind(), io::ErrorKind::NotFound);
    assert_eq!(child.socket(accepted)?, connected);
    client.write_all(b"P")?;
    client.read_exact(&mut reply)?;
    assert_eq!(reply, *b"A");
    assert!(!exited(&first, 0)?);
    child.finish(&first)?;
    assert!(!exited(&second, 0)?);
    let (replacement, fresh) = Fixture::launch()?;
    assert!(exited(&first, 0)? && !exited(&fresh, 0)?);
    replacement.finish(&fresh)?;
    other.finish(&second)?;
    println!("listener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed");
    Ok(())
}

fn accepted_object(listener: (u64, u64), observed: io::Result<(u64, u64)>) -> io::Result<(u64, u64)> {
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
        [mode] if mode == "--fixture" => fixture(),
        _ => Err(io::Error::other("no external targets")),
    }
}

#[test]
fn rejects_external_targets() {
    assert!(run(&["123".into()]).is_err());
    assert!(run(&["--fixture".into(), "command".into()]).is_err());
}

#[test]
fn requires_distinct_socket_evidence() {
    let listener = (1, 2);
    assert!(accepted_object(listener, Err(io::ErrorKind::NotFound.into())).is_err());
    assert!(accepted_object(listener, Ok(listener)).is_err());
    assert_eq!(accepted_object(listener, Ok((1, 3))).unwrap(), (1, 3));
}
