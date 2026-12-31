use super::*;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};

fn tree(name: &str) -> (PathBuf, File) {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .subsec_nanos();
    let path =
        std::env::temp_dir().join(format!("inventory-{}-{nanos}-{name}", std::process::id()));
    fs::create_dir(&path).unwrap();
    let file = File::open(&path).unwrap();
    (path, file)
}

fn add(parent: &Path, name: &str) -> PathBuf {
    let child = parent.join(name);
    fs::create_dir(&child).unwrap();
    let marker = child.join(MARKER.to_str().unwrap());
    fs::write(&marker, "{ }\n").unwrap();
    marker
}

#[test]
fn independent_offsets_and_exact_bytes() {
    let (path, dir) = tree("positive");
    assert!(collect(&dir).unwrap().iter().all(|s| s.roots.is_empty()));
    add(&path, "visible");
    let marker = add(&path, ".hidden");
    let mut writer = File::options().write(true).open(&marker).unwrap();
    let meta = marker.metadata().unwrap();
    entries(&dir, |_| Ok(())).unwrap();
    for scan in collect(&dir).unwrap() {
        assert_eq!(scan.roots.len(), 2);
        assert!(scan.roots.contains_key("visible"));
        let root = &scan.roots[".hidden"];
        assert_eq!(root.bytes, b"{ }\n");
        assert_eq!(root.marker.device, meta.dev());
        assert_eq!(root.marker.inode, meta.ino());
        assert_eq!(root.marker.change, [meta.ctime(), meta.ctime_nsec()]);
        assert_eq!(root.marker.mount, scan.before.mount);
        assert_eq!(root.marker.links, 1);
    }
    writer.write_all(b"null").unwrap();
    assert_eq!(fs::read(marker).unwrap(), b"null");
}

#[test]
fn reject_links_residue_and_missing() {
    let (path, dir) = tree("invalid");
    let marker = add(&path, "root");
    let extra = path.join(".extra");
    symlink("root", &extra).unwrap();
    assert!(collect(&dir).is_err());
    fs::remove_file(&extra).unwrap();
    fs::write(&extra, "").unwrap();
    assert!(collect(&dir).is_err());
    fs::remove_file(extra).unwrap();
    let tmp = marker.with_extension("json.x.tmp");
    fs::write(&tmp, "").unwrap();
    assert!(collect(&dir).is_err());
    fs::remove_file(tmp).unwrap();
    let other = path.join("root/other");
    fs::hard_link(&marker, &other).unwrap();
    assert!(collect(&dir).is_err());
    fs::remove_file(&marker).unwrap();
    assert!(collect(&dir).is_err());
    symlink("other", &marker).unwrap();
    assert!(collect(&dir).is_err());
    fs::remove_file(&marker).unwrap();
    fs::create_dir(marker).unwrap();
    assert!(collect(&dir).is_err());
}

#[test]
fn reject_bad_reads() {
    let (path, dir) = tree("bytes");
    let marker = add(&path, "root");
    for bad in [vec![], vec![255], vec![32; 4097]] {
        fs::write(&marker, bad).unwrap();
        assert!(collect(&dir).is_err());
    }
    fs::write(&marker, [32; 4096]).unwrap();
    assert_eq!(collect(&dir).unwrap()[1].roots["root"].bytes.len(), 4096);
    fs::write(&marker, b"0").unwrap();
    assert_eq!(collect(&dir).unwrap()[1].roots["root"].bytes, b"0".to_vec());
    fs::set_permissions(&marker, fs::Permissions::from_mode(0o0)).unwrap();
    assert!(matches!(collect(&dir), Err(e) if e.kind() == ErrorKind::PermissionDenied));
}

#[test]
fn byte_only_drift_is_rejected() {
    let (path, dir) = tree("byteonly");
    add(&path, "root");
    let mut first = scan(&dir).unwrap();
    first.roots.get_mut("root").unwrap().bytes.swap(1, 2);
    assert!(matches!(confirm(&dir, first), Err(e) if e.kind() == ErrorKind::InvalidData));
}

#[test]
fn drift_is_observable() {
    let (path, dir) = tree("drift");
    let marker = add(&path, "root");
    let first = scan(&dir).unwrap();
    fs::write(&marker, "null").unwrap();
    assert!(confirm(&dir, first).is_err());
    let second = scan(&dir).unwrap();
    fs::rename(path.join("root"), path.join("new")).unwrap();
    assert!(confirm(&dir, second).is_err());
    assert!(collect(&dir).is_ok());
    fs::set_permissions(path.join("new"), fs::Permissions::from_mode(0o111)).unwrap();
    assert!(matches!(collect(&dir), Err(e) if e.kind() == ErrorKind::PermissionDenied));
}

#[test]
fn reject_non_utf8_root_name() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let (path, dir) = tree("utf8name");
    add(&path, "root");
    let other = path.join(OsStr::from_bytes(b"\xff"));
    fs::create_dir(&other).unwrap();
    fs::write(other.join(MARKER.to_str().unwrap()), "{ }\n").unwrap();
    assert!(matches!(collect(&dir), Err(e) if e.kind() == ErrorKind::InvalidData));
}

#[test]
fn reject_directory_marker() {
    let (path, dir) = tree("dirmarker");
    let child = path.join("root");
    fs::create_dir(&child).unwrap();
    fs::create_dir(child.join(MARKER.to_str().unwrap())).unwrap();
    assert!(matches!(collect(&dir), Err(e) if e.kind() == ErrorKind::InvalidData));
}

#[test]
fn reject_fifo_marker() {
    use std::ffi::{CString, c_char};
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn mkfifo(path: *const c_char, mode: u32) -> i32;
    }
    let (path, dir) = tree("fifo");
    let child = path.join("root");
    fs::create_dir(&child).unwrap();
    let marker = child.join(MARKER.to_str().unwrap());
    let name = CString::new(marker.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { mkfifo(name.as_ptr(), 0o600) }, 0);
    assert!(matches!(collect(&dir), Err(e) if e.kind() == ErrorKind::InvalidData));
}

#[test]
fn accept_extra_workspace_content() {
    let (path, dir) = tree("extra");
    add(&path, "root");
    let root = path.join("root");
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), b"fn main() {}\n").unwrap();
    fs::write(root.join("README"), b"x").unwrap();
    fs::write(root.join("notes.tmp"), b"x").unwrap();
    fs::write(root.join(".qwen-managed-storage.json.bak"), b"x").unwrap();
    symlink("README", root.join("link")).unwrap();
    let scans = collect(&dir).unwrap();
    assert_eq!(scans[1].roots.len(), 1);
    assert_eq!(scans[1].roots["root"].bytes, b"{ }\n".to_vec());
}

#[test]
fn stamp_drift_is_rejected() {
    let (path, dir) = tree("stampdrift");
    let marker = add(&path, "root");
    let first = scan(&dir).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::set_permissions(&marker, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(matches!(confirm(&dir, first), Err(e) if e.kind() == ErrorKind::InvalidData));
    let second = scan(&dir).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::set_permissions(path.join("root"), fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(confirm(&dir, second), Err(e) if e.kind() == ErrorKind::InvalidData));
    let third = scan(&dir).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(matches!(confirm(&dir, third), Err(e) if e.kind() == ErrorKind::InvalidData));
}

#[test]
fn bounded_multi_buffer_enumeration() {
    let (path, dir) = tree("many");
    for i in 0..1024 {
        add(&path, &i.to_string());
    }
    assert_eq!(collect(&dir).unwrap()[1].roots.len(), 1024);
    add(&path, ".overflow");
    assert!(collect(&dir).is_err());
}
