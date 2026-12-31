use super::{Stamp, require};
use std::ffi::{CStr, c_long};
use std::fs::File;
use std::io::{self, Result};
use std::os::fd::{AsRawFd, FromRawFd};

unsafe extern "C" {
    fn syscall(number: c_long, ...) -> c_long;
    fn statx(
        fd: i32,
        path: *const std::ffi::c_char,
        flags: i32,
        mask: u32,
        result: *mut Statx,
    ) -> i32;
    fn gnu_dev_makedev(major: u32, minor: u32) -> u64;
}

// Linux UAPI statx layout through stx_mnt_id; reserve the remaining ABI bytes.
#[repr(C)]
#[derive(Default)]
struct Statx {
    mask: u32,
    block_size: u32,
    attributes: u64,
    links: u32,
    uid: u32,
    gid: u32,
    mode: u16,
    spare: u16,
    inode: u64,
    size: u64,
    blocks: u64,
    attributes_mask: u64,
    atime: [i64; 2],
    birth: [i64; 2],
    change: [i64; 2],
    mtime: [i64; 2],
    rdev: [u32; 2],
    major: u32,
    minor: u32,
    mount: u64,
    tail: [u64; 14],
}

pub fn stamp(file: &File) -> Result<Stamp> {
    const REQUIRED: u32 = 0x1000 | 0x800 | 0x200 | 0x100 | 0x80 | 4 | 1;
    let mut s = Statx::default();
    if unsafe { statx(file.as_raw_fd(), c"".as_ptr(), 0x1000, REQUIRED, &mut s) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let device = unsafe { gnu_dev_makedev(s.major, s.minor) };
    require(s.mask & REQUIRED == REQUIRED && device != 0 && s.inode != 0 && s.mount != 0)?;
    require(s.links > 0 && s.birth[0] > 0 && s.change[0] > 0)?;
    Ok(Stamp {
        device,
        inode: s.inode,
        mount: s.mount,
        links: s.links,
        kind: s.mode & 0o170000,
        size: s.size,
        birth: s.birth,
        change: s.change,
    })
}

#[cfg(target_arch = "aarch64")]
pub const DIRECTORY: u64 = 0o40000;
#[cfg(target_arch = "x86_64")]
pub const DIRECTORY: u64 = 0o200000;
#[cfg(target_arch = "aarch64")]
const GETDENTS64: c_long = 61;
#[cfg(target_arch = "x86_64")]
const GETDENTS64: c_long = 217;
pub const PATH: u64 = 0o10000000;
pub const NONBLOCK: u64 = 0o4000;

pub fn open(dir: &File, name: &CStr, flags: u64) -> Result<File> {
    const OPENAT2: c_long = 437;
    const CLOEXEC: u64 = 0o2000000;
    const NO_XDEV_NO_SYMLINKS_BENEATH: u64 = 1 | 4 | 8;
    let how = [flags | CLOEXEC, 0, NO_XDEV_NO_SYMLINKS_BENEATH];
    let fd = unsafe {
        syscall(
            OPENAT2,
            dir.as_raw_fd(),
            name.as_ptr(),
            how.as_ptr(),
            size_of_val(&how),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd as i32) })
}

pub fn entries(dir: &File, mut visit: impl FnMut(&CStr) -> Result<()>) -> Result<()> {
    let mut buf = [0u8; 8192];
    loop {
        let n = unsafe { syscall(GETDENTS64, dir.as_raw_fd(), buf.as_mut_ptr(), buf.len()) };
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        if n == 0 {
            return Ok(());
        }
        let mut data = &buf[..n as usize];
        while !data.is_empty() {
            // linux_dirent64: ino, off, reclen, type, NUL-terminated name.
            require(data.len() >= 20)?;
            let len = u16::from_ne_bytes([data[16], data[17]]) as usize;
            require((20..=data.len()).contains(&len))?;
            let name = CStr::from_bytes_until_nul(&data[19..len]).map_err(|_| super::invalid())?;
            require(!name.is_empty() && !name.to_bytes().contains(&b'/'))?;
            if name != c"." && name != c".." {
                visit(name)?;
            }
            data = &data[len..];
        }
    }
}
