// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

#![forbid(unsafe_code)]

#[cfg(not(target_os = "linux"))]
compile_error!("qwen-host-domain only supports Linux");

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Seek};

#[derive(Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Population {
    EmptySnapshot,
    Populated,
}

#[derive(Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Evidence {
    Unconfirmed,
}

#[derive(Debug)]
#[non_exhaustive]
pub struct Observation {
    pub subtree: Population,
    pub sealed: Evidence,
    pub external_fds_cut_off: Evidence,
    pub domain_exit: Evidence,
}

/// The trusted owner supplies the pinned dedicated cgroup v2 `cgroup.events`
/// file, opened read-only with an exclusive cursor. Bytes cannot prove origin.
/// An error invalidates the sample; never fall back to a previous observation.
pub fn observe(events: &mut File) -> io::Result<Observation> {
    events.rewind()?;
    let mut text = String::new();
    events.take(4097).read_to_string(&mut text)?;
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    if text.len() > 4096 || !text.ends_with('\n') {
        return Err(invalid());
    }

    let mut seen = HashSet::new();
    let mut subtree = None;
    let mut has_frozen = false;
    for line in text.split_terminator('\n') {
        let (key, value) = line.split_once(' ').ok_or_else(invalid)?;
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
            || !seen.insert(key)
            || !value.bytes().all(|b| b.is_ascii_digit())
            || value.parse::<u64>().is_err()
        {
            return Err(invalid());
        }
        if key == "frozen" {
            if !matches!(value, "0" | "1") {
                return Err(invalid());
            }
            has_frozen = true;
        }
        if key == "populated" {
            subtree = Some(match value {
                "0" => Population::EmptySnapshot,
                "1" => Population::Populated,
                _ => return Err(invalid()),
            });
        }
    }
    let subtree = subtree.ok_or_else(invalid)?;
    if !has_frozen {
        return Err(invalid());
    }
    Ok(Observation {
        subtree,
        sealed: Evidence::Unconfirmed,
        external_fds_cut_off: Evidence::Unconfirmed,
        domain_exit: Evidence::Unconfirmed,
    })
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> io::Result<Self> {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            loop {
                let path = std::env::temp_dir().join(format!(
                    "qwen-host-domain-{}-{}-{}",
                    std::process::id(),
                    tag,
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match fs::create_dir(&path) {
                    Ok(()) => return Ok(Self(path)),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
            }
        }

        fn join(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct ChildGuard(Child);

    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn write_and_observe(path: &Path, text: &str) -> io::Result<Observation> {
        fs::write(path, text)?;
        observe(&mut File::open(path)?)
    }

    fn assert_invalid(path: &Path, bytes: &[u8]) -> io::Result<()> {
        fs::write(path, bytes)?;
        let mut events = File::open(path)?;
        let error = observe(&mut events).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(events.stream_position()? <= 4097);
        Ok(())
    }

    #[test]
    fn single_child_exit_does_not_confirm_domain_exit_or_cut_off() -> io::Result<()> {
        let dir = TempDir::new("synthetic")?;
        let path = dir.join("cgroup.events");
        let mut events = {
            fs::write(&path, "populated 1\nfrozen 0\n")?;
            File::open(&path)?
        };
        assert_eq!(observe(&mut events)?.subtree, Population::Populated);

        let (mut parent_end, peer_end) = UnixStream::pair()?;
        let holder_in = OwnedFd::from(peer_end.try_clone()?);
        drop(peer_end);
        let mut holder = ChildGuard(
            Command::new("/bin/cat")
                .env_clear()
                .stdin(Stdio::from(holder_in))
                .stdout(Stdio::piped())
                .spawn()?,
        );
        assert!(Command::new("/bin/true").env_clear().status()?.success());

        fs::write(&path, "frozen 1\npopulated 0\n")?;
        for _ in 0..2 {
            let sample = observe(&mut events)?;
            assert_eq!(sample.subtree, Population::EmptySnapshot);
            assert_eq!(sample.sealed, Evidence::Unconfirmed);
            assert_eq!(sample.external_fds_cut_off, Evidence::Unconfirmed);
            assert_eq!(sample.domain_exit, Evidence::Unconfirmed);
        }

        parent_end.write_all(b"x")?;
        let mut byte = [0];
        holder
            .0
            .stdout
            .as_mut()
            .ok_or_else(|| io::Error::other("missing child stdout"))?
            .read_exact(&mut byte)?;
        assert_eq!(&byte, b"x");

        let refill = write_and_observe(&path, "populated 1\nfrozen 0\n")?;
        assert_eq!(refill.subtree, Population::Populated);
        assert_eq!(refill.domain_exit, Evidence::Unconfirmed);
        assert!(write_and_observe(&path, "").is_err());
        Ok(())
    }

    #[test]
    fn rejects_incomplete_malformed_and_invalid_utf8_samples() -> io::Result<()> {
        let dir = TempDir::new("invalid")?;
        let path = dir.join("cgroup.events");
        for bytes in [
            b"frozen 0\n".as_slice(),
            b"populated 0\n".as_slice(),
            b"populated 0".as_slice(),
            b"populated 0\nfrozen 0".as_slice(),
            b"populated 0\nfrozen 2\n".as_slice(),
            b"populated 2\nfrozen 0\n".as_slice(),
            b"populated 00\nfrozen 0\n".as_slice(),
            b"populated  0\nfrozen 0\n".as_slice(),
            b"populated 0\nfrozen ?\n".as_slice(),
            b"populated 0\npopulated 1\nfrozen 0\n".as_slice(),
            b"populated 0\nfrozen 0\nfrozen 0\n".as_slice(),
            b"populated 0\nfrozen 0\nextra 1\nextra 2\n".as_slice(),
            b"populated 0\nfrozen 0\n 1\n".as_slice(),
            b"populated 0\nfrozen 0\nExtra 1\n".as_slice(),
            b"populated 0\nfrozen 0\nextra \n".as_slice(),
            b"populated 0\nfrozen 0\nextra +1\n".as_slice(),
            b"populated 0\nfrozen 0\nextra 18446744073709551616\n".as_slice(),
            b"populated 0\nfrozen 0\nextra x\n".as_slice(),
            b"populated 0\nfrozen 0\n\xff\n".as_slice(),
            b"populated 0\nfrozen 0\n\xc3".as_slice(),
        ] {
            assert_invalid(&path, bytes)?;
        }
        let mut write_only = File::create(dir.join("write-only"))?;
        let error = observe(&mut write_only).unwrap_err();
        assert_ne!(error.kind(), io::ErrorKind::InvalidData);
        Ok(())
    }

    #[test]
    fn accepts_numeric_extensions_and_exact_limit() -> io::Result<()> {
        let dir = TempDir::new("limits")?;
        let path = dir.join("cgroup.events");
        let extended = write_and_observe(&path, "populated 1\nfrozen 0\nextra_count 42\n")?;
        assert_eq!(extended.subtree, Population::Populated);

        let prefix = "populated 0\nfrozen 0\n";
        let exact = format!("{prefix}{} 1\n", "a".repeat(4072));
        assert_eq!(exact.len(), 4096);
        assert_eq!(
            write_and_observe(&path, &exact)?.subtree,
            Population::EmptySnapshot
        );
        assert_invalid(&path, format!("{exact}extra 1\n").as_bytes())?;
        let too_long = format!("{prefix}{} 1\n", "a".repeat(4073));
        assert_eq!(too_long.len(), 4097);
        assert_invalid(&path, too_long.as_bytes())
    }
}
