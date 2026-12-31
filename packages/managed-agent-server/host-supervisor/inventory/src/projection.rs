use super::*;

fn put(out: &mut Vec<u8>, s: &Stamp) -> Result<()> {
    out.extend(s.device.to_be_bytes());
    out.extend(s.inode.to_be_bytes());
    out.extend(s.mount.to_be_bytes());
    out.extend(s.links.to_be_bytes());
    out.extend(s.kind.to_be_bytes());
    out.extend(s.size.to_be_bytes());
    for [seconds, nanos] in [s.birth, s.change] {
        require((1..=31556889864403199).contains(&seconds) && (0..1_000_000_000).contains(&nanos))?;
        out.extend(seconds.to_be_bytes());
        out.extend(nanos.to_be_bytes());
    }
    Ok(())
}

fn encode(scans: [Scan; 2]) -> Result<Vec<u8>> {
    require(scans[0] == scans[1])?;
    let mut out = b"CIV1\0\0\0\0".to_vec();
    for scan in scans {
        require(scan.roots.len() <= 1024)?;
        out.extend((scan.roots.len() as u16).to_be_bytes());
        put(&mut out, &scan.before)?;
        put(&mut out, &scan.after)?;
        for (name, root) in scan.roots {
            require(name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))?;
            require((1..=4096).contains(&root.bytes.len()) && root.marker.size == root.bytes.len() as u64
                && std::str::from_utf8(&root.bytes).is_ok())?;
            out.extend(name.as_bytes());
            put(&mut out, &root.before)?;
            put(&mut out, &root.after)?;
            put(&mut out, &root.marker)?;
            out.extend(root.bytes);
        }
    }
    let length = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&length.to_be_bytes());
    Ok(out)
}

const NAME: &str = "c8bfe07ae5999d39e6dfe671486c43503fa6450e5e7139b2efcdedc5c8c53db1";

fn sample() -> Scan {
    let stamp = |inode, kind, size| Stamp {
        device: u64::MAX,
        inode,
        mount: 7,
        links: 1,
        kind,
        size,
        birth: [1, 123456789],
        change: [2, 999999999],
    };
    let root = Root {
        before: stamp(1 << 63, 0o40000, 4096),
        after: stamp(1 << 63, 0o40000, 4096),
        marker: stamp(3, 0o100000, 5),
        bytes: "\"é\"\n".as_bytes().to_vec(),
    };
    Scan {
        before: stamp(1, 0o40000, 4096),
        after: stamp(1, 0o40000, 4096),
        roots: BTreeMap::from([(NAME.to_owned(), root)]),
    }
}

#[test]
fn shared_vector() {
    let hex = include_str!("../../../verification/src/test/resources/inventory-v1.hex");
    let actual = encode([sample(), sample()]).unwrap();
    let expected: Vec<u8> = hex.lines().flat_map(|line| {
        (0..line.len()).step_by(2).map(|i| u8::from_str_radix(&line[i..i + 2], 16).unwrap())
    }).collect();
    assert_eq!(actual, expected);
}

#[test]
fn rejects_drift_padding_and_oversize() {
    let mut scans = [sample(), sample()];
    scans[1].after.links = 2;
    assert!(encode(scans).is_err());
    for nanos in [-1, 1_000_000_000, 1 << 32] {
        let mut scans = [sample(), sample()];
        for scan in &mut scans {
            scan.roots.get_mut(NAME).unwrap().marker.birth[1] = nanos;
        }
        assert!(encode(scans).is_err());
    }
    let mut scans = [sample(), sample()];
    for scan in &mut scans {
        scan.roots.get_mut(NAME).unwrap().bytes[0] = 0xff;
    }
    assert!(encode(scans).is_err());
    let mut scans = [sample(), sample()];
    for scan in &mut scans {
        let root = scan.roots.get_mut(NAME).unwrap();
        root.bytes.resize(4097, 0);
        root.marker.size = 4097;
    }
    assert!(encode(scans).is_err());
}

#[test]
fn from_trusted_handle() -> Result<()> {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_nanos();
    let path = std::env::temp_dir().join(format!("projection-{}-{unique}", std::process::id()));
    std::fs::create_dir(&path)?;
    let parent = File::open(&path)?;
    assert_eq!(encode(collect(&parent)?)?.len(), 292);
    std::fs::create_dir(path.join(NAME))?;
    std::fs::write(path.join(NAME).join(MARKER.to_str().unwrap()), [b'x'; 4096])?;
    assert_eq!(encode(collect(&parent)?)?.len(), 292 + 2 * (274 + 4096));
    std::fs::remove_dir_all(path)
}
