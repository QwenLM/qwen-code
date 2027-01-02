# D66b offline E2E

Delivery baseline `dcfabb2fa81`: no inventory crate. Run serially from this directory on the local Colima daemon with the cached ARM64 Rust image. The block runs in a Bash subshell so traps never touch an interactive caller. Missing prerequisites stop the run. No host mounts, no pull; each scenario uses a fresh synthetic tree inside disposable tmpfs only.

```bash
(
set -eo pipefail
if [[ -n "${DOCKER_HOST:-}" ]] || [[ "$(docker context show)" != colima ]]; then exit 1; fi
image=sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c
test "$(docker image inspect -f '{{.Architecture}} {{json (index .Config "Volumes")}}' "$image")" = 'arm64 null' || exit 1
id=''
cleanup() {
  trap - EXIT INT TERM
  if [[ ${id:-} =~ ^[0-9a-f]{64}$ ]]; then
    docker rm -f "$id" >/dev/null || exit 1
    remaining=$(docker ps -aq --no-trunc --filter "id=$id") || exit 1
    test -z "$remaining" || exit 1
    printf '%s\n' 'Exact ID removed and absent'
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
id=$(docker create -i --pull=never --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 \
  --pids-limit 64 --cpus 1 --memory 768m \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m \
  -w /tmp -e CARGO_HOME=/tmp/cargo -e CARGO_NET_OFFLINE=true "$image" \
  timeout -k 3 60 sh -ec '
    uname -sm; getconf GNU_LIBC_VERSION; rustc -V; cargo -V
    tar xf -
    cargo test --frozen')
[[ $id =~ ^[0-9a-f]{64}$ ]] || exit 1
output=$(COPYFILE_DISABLE=1 tar cf - Cargo.toml Cargo.lock src | docker start -ai "$id") \
  || { rc=$?; printf '%s\n' "$output" >&2; exit "$rc"; }
printf '%s\n' "$output"
case "$output" in
  *"test result: ok. 11 passed; 0 failed; 0 ignored;"*) ;;
  *) exit 1 ;;
esac
test "$(docker inspect -f '{{.State.ExitCode}} {{.State.OOMKilled}}' "$id")" = '0 false' || exit 1
cleanup
)
```

- Tests: empty and 1024-root trees; hidden roots; 1025 rejected; symlink, hard link, directory/FIFO marker, missing/unreadable marker, empty/oversize/non-UTF-8 bytes, `.tmp` residue and non-UTF-8 names rejected; ordinary `notes.tmp` and `.qwen-managed-storage.json.bak` accepted; extra workspace content ignored; byte-only drift and marker/root/parent stamp drift rejected; 1-byte marker accepted.
- Scope: the suite runs as an unprivileged user; permission assertions fail under euid 0. `mount(2)` injection is not exercised here. A reviewer reproduced the logic on x86-64/glibc 2.28; this host and suite do not run x86-64.

## Local record

Linux arm64, glibc 2.36, rustc and Cargo 1.99.1, at content `b4a7e9b4596` and merged head `3af20bad68f`: **11 passed, 0 failed, 0 ignored**, exit 0, no OOM; the container was removed by its full ID and absence checked. `cargo fmt --check` is clean with rustfmt 1.9.0. The raw `getdents64` syscall removed the crate's own glibc 2.30 symbol dependency (aarch64 `__NR_getdents64` is 61; the test binary no longer lists an undefined `getdents64`); a linked artifact still carries the std and toolchain floor. No rustfmt or clippy is installed in the cached image.

The real-environment probe (standalone local binary using this crate by path, same image, uid 65534, 1 GiB / 180 s) recorded: empty `[0, 0]`; 1024 roots accepted with exact bytes; 1025 rejected; empty/non-UTF-8/oversize/`.tmp`/missing/symlink/hardlink/directory/root-is-file/non-UTF-8-name/chmod-0 rejected; extra nested content accepted. Under a 2 s aggressive writer: `ok=10975 err=11703 ok_with_overlapping_writes=10710 stale_bytes_at_return=5195 writes=3007646`; `ctime` had 4 distinct values across 2,000 writes; an `mmap` write changed a byte without changing `ctime` and was accepted; `openat2` at a real mount boundary returned `EXDEV` (errno 18) with an opening control. `mount(2)` is blocked by the runtime even with `SYS_ADMIN`.
