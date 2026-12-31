#![cfg(all(
    target_os = "linux",
    target_env = "gnu",
    target_endian = "little",
    target_pointer_width = "64",
    any(target_arch = "aarch64", target_arch = "x86_64")
))]

mod linux;
#[cfg(test)]
mod projection;
#[cfg(test)]
mod tests;

use linux::{DIRECTORY, NONBLOCK, PATH, entries, open, stamp};
use std::collections::{BTreeMap, HashSet};
use std::ffi::CStr;
use std::fs::File;
use std::io::{Error, ErrorKind, Read, Result};

const MARKER: &CStr = c".qwen-managed-storage.json";

#[derive(PartialEq, Eq)]
pub struct Stamp {
    pub device: u64,
    pub inode: u64,
    pub mount: u64,
    pub links: u32,
    pub kind: u16,
    pub size: u64,
    /// Seconds and nanoseconds since the Unix epoch.
    pub birth: [i64; 2],
    pub change: [i64; 2],
}

#[derive(PartialEq, Eq)]
pub struct Root {
    pub before: Stamp,
    /// Equal to `before` by construction; kept for the D65 adapter projection.
    pub after: Stamp,
    pub marker: Stamp,
    pub bytes: Vec<u8>,
}

#[derive(PartialEq, Eq)]
pub struct Scan {
    pub before: Stamp,
    /// Equal to `before` by construction; kept for the D65 adapter projection.
    pub after: Stamp,
    pub roots: BTreeMap<String, Root>,
}

fn invalid() -> Error {
    ErrorKind::InvalidData.into()
}

fn require(ok: bool) -> Result<()> {
    if !ok {
        return Err(invalid());
    }
    Ok(())
}

fn inspect(dir: &File, parent: &Stamp) -> Result<Root> {
    let before = stamp(dir)?;
    require(before.device == parent.device && before.mount == parent.mount)?;
    let mut found = false;
    entries(dir, |entry| {
        if entry == MARKER {
            require(!found)?;
            found = true;
        }
        let name = entry.to_bytes();
        require(!(name.starts_with(b".qwen-managed-storage.json.") && name.ends_with(b".tmp")))
    })?;
    require(found)?;
    let pinned = open(dir, MARKER, PATH)?;
    let marker = stamp(&pinned)?;
    require(marker.device == parent.device && marker.mount == parent.mount)?;
    require(marker.kind == 0o100000 && marker.links == 1 && (1..=4096).contains(&marker.size))?;
    let mut file = open(dir, MARKER, NONBLOCK)?;
    require(stamp(&file)? == marker)?;
    let mut bytes = vec![0; marker.size as usize];
    file.read_exact(&mut bytes)?;
    require(file.read(&mut [0u8; 1])? == 0 && std::str::from_utf8(&bytes).is_ok())?;
    require(stamp(&file)? == marker && stamp(&open(dir, MARKER, PATH)?)? == marker)?;
    let after = stamp(dir)?;
    require(before == after)?;
    Ok(Root {
        before,
        after,
        marker,
        bytes,
    })
}

fn scan(parent: &File) -> Result<Scan> {
    let before = stamp(parent)?;
    let dir = open(parent, c".", DIRECTORY)?;
    require(before == stamp(&dir)?)?;
    let mut seen = HashSet::from([before.inode]);
    let mut roots = BTreeMap::new();
    entries(&dir, |name| {
        let key = name.to_str().map_err(|_| invalid())?;
        require(roots.len() < 1024 && !roots.contains_key(key))?;
        let child = open(&dir, name, DIRECTORY)?;
        let root = inspect(&child, &before)?;
        require(stamp(&open(&dir, name, PATH)?)? == root.after)?;
        require(seen.insert(root.before.inode) && seen.insert(root.marker.inode))?;
        roots.insert(key.to_owned(), root);
        Ok(())
    })?;
    let after = stamp(parent)?;
    require(before == after)?;
    Ok(Scan {
        before,
        after,
        roots,
    })
}

/// Observations of a trusted tenant directory, not proof of writer exclusion.
pub fn collect(parent: &File) -> Result<[Scan; 2]> {
    confirm(parent, scan(parent)?)
}

fn confirm(parent: &File, first: Scan) -> Result<[Scan; 2]> {
    let second = scan(parent)?;
    require(first == second)?;
    Ok([first, second])
}
