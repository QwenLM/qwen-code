# D66b offline E2E

Delivery baseline `dcfabb2fa81`: no inventory crate. Run serially from this directory with the cached ARM64 Rust image; no host mounts, no pull. Missing prerequisites stop the run. Each scenario uses a fresh synthetic tree inside disposable tmpfs only.

```bash
(
set -euo pipefail
image=sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c
id=$(docker create -i --pull=never --network none --user 65534:65534 \
  --cap-drop ALL --security-opt no-new-privileges --read-only \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m --memory 768m --cpus 1 \
  --pids-limit 64 -w /tmp -e CARGO_HOME=/tmp/cargo -e HOME=/tmp "$image" \
  timeout -k 3 60 sh -ec 'tar xf -; rustc -V; cargo test --frozen')
[[ $id =~ ^[0-9a-f]{64}$ ]]
trap 'docker rm -f "$id" >/dev/null && test -z "$(docker ps -aq --no-trunc --filter id="$id")"' EXIT
COPYFILE_DISABLE=1 tar cf - Cargo.toml Cargo.lock src | docker start -ai "$id"
test "$(docker inspect -f '{{.State.ExitCode}} {{.State.OOMKilled}}' "$id")" = '0 false'
)
```

- Tests: empty and 1024-root trees; hidden roots; 1025 rejected; symlink, hard link, directory/FIFO marker, missing/unreadable marker, empty/oversize/non-UTF-8 bytes, `.tmp` residue and non-UTF-8 names rejected; nested workspace content ignored; byte-only drift rejected without a stamp change; 1-byte marker accepted.
- Scope: the suite runs as an unprivileged user; permission assertions fail under euid 0. `mount(2)` injection and x86-64/glibc 2.28 linking are not exercised here.

## Local record

Linux arm64, glibc 2.36, rustc and Cargo 1.99.1: **9 passed, 0 failed, 0 ignored**, exit 0, no OOM; the container was removed by its full ID and absence checked. `cargo fmt --check` is clean with rustfmt 1.9.0. The raw `getdents64` syscall replaced the glibc wrapper, so the crate no longer needs glibc 2.30 to link; the x86-64/glibc 2.28 build was reproduced by the reviewer, not by this host. No rustfmt or clippy is installed in the cached image.
