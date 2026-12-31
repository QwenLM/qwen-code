#![cfg(target_os = "linux")]
#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Seek};

#[derive(Debug, PartialEq, Eq)]
pub enum Population {
    EmptySnapshot,
    Populated,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Evidence {
    Unconfirmed,
}

#[derive(Debug)]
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
        if key == "frozen" && !matches!(value, "0" | "1") {
            return Err(invalid());
        }
        if key == "populated" {
            subtree = Some(match value {
                "0" => Population::EmptySnapshot,
                "1" => Population::Populated,
                _ => return Err(invalid()),
            });
        }
    }
    Ok(Observation {
        subtree: subtree.ok_or_else(invalid)?,
        sealed: Evidence::Unconfirmed,
        external_fds_cut_off: Evidence::Unconfirmed,
        domain_exit: Evidence::Unconfirmed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    use std::process::{Command, Stdio};

    #[test]
    fn exit_of_one_child_does_not_imply_empty_or_cut_off() -> io::Result<()> {
        let (mut retained, mut peer) = UnixStream::pair()?;
        let inherited = OwnedFd::from(retained.try_clone()?);
        let status = Command::new("/bin/true")
            .env_clear()
            .stdin(Stdio::from(inherited))
            .status()?;
        assert!(status.success());

        let path = "synthetic-events";
        File::create_new(path)?.write_all(b"populated 1\n")?;
        let mut events = File::open(path)?;
        assert_eq!(observe(&mut events)?.subtree, Population::Populated);
        fs::write(path, "frozen 1\npopulated 0\n")?;
        for _ in 0..2 {
            let sample = observe(&mut events)?;
            assert_eq!(sample.subtree, Population::EmptySnapshot);
            assert_eq!(sample.sealed, Evidence::Unconfirmed);
            assert_eq!(sample.external_fds_cut_off, Evidence::Unconfirmed);
            assert_eq!(sample.domain_exit, Evidence::Unconfirmed);
        }
        retained.write_all(b"x")?;
        let mut byte = [0];
        peer.read_exact(&mut byte)?;
        assert_eq!(&byte, b"x");
        fs::write(path, "populated 1\nfrozen 0\n")?;
        assert_eq!(observe(&mut events)?.subtree, Population::Populated);
        fs::write(path, "")?;
        assert!(observe(&mut events).is_err());
        fs::remove_file(path)
    }

    #[test]
    fn rejects_invalid_or_unreadable_samples() -> io::Result<()> {
        let path = "invalid-events";
        File::create_new(path)?;
        for text in [
            "populated 0\nfrozen 2\n",
            "frozen 0\n",
            "populated 0",
            "populated 0\npopulated 1\n",
            "populated 0\npopulated 0\n",
            "populated 2\n",
            "populated 00\n",
            "populated  0\n",
            "populated 0\nfrozen ?\n",
            &format!("populated 0\n{} 1\n", "a".repeat(4096)),
        ] {
            fs::write(path, text)?;
            let error = observe(&mut File::open(path)?).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        }
        assert!(observe(&mut File::create(path)?).is_err());
        fs::remove_file(path)
    }
}
