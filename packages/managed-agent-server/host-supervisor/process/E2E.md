# D62 offline E2E

Delivery baseline `9b53944f256`: no process crate. Run serially in a dedicated Bash shell from this directory on the local Colima daemon with the cached ARM64 Rust image. Use private PID and network namespaces, disposable tmpfs and no host mounts. Missing prerequisites stop the run; do not pull or install anything.

```bash
set -eo pipefail
test -z "$DOCKER_HOST" && test "$(docker context show)" = colima || exit 1
image=sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c
test "$(docker image inspect -f '{{.Architecture}} {{json (index .Config "Volumes")}} {{json (index .Config "Entrypoint")}}' "$image")" = 'arm64 null null'
id=$(docker create -i --pull=never --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 \
  --pids-limit 48 --memory 512m --cpus 1 --tmpfs /tmp:rw,exec,size=128m \
  -w /tmp -e CARGO_HOME=/tmp/cargo -e CARGO_NET_OFFLINE=true "$image" \
  timeout -k 1 30 sh -ec '
    uname -sm
    getconf GNU_LIBC_VERSION
    rustc -V
    cargo -V
    tar -xf -
    cargo test --frozen
    cargo run --frozen
  ')
[[ $id =~ ^[0-9a-f]{64}$ ]]
cleanup() {
  docker rm -f "$id" >/dev/null || exit 1
  remaining=$(docker ps -aq --no-trunc --filter "id=$id") || exit 1
  test -z "$remaining" || exit 1
  printf '%s\n' 'Exact ID removed and absent'
}
trap cleanup EXIT
test "$(docker inspect -f '{{.Id}} {{.Image}} {{.State.Status}}' "$id")" = "$id $image created"
COPYFILE_DISABLE=1 tar -cf - Cargo.toml Cargo.lock src/main.rs | docker start -ai "$id"
state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$id")
printf '%s\n' "$state"
test "$state" = 'exited 0 false'
```

Require rejection of extra arguments and missing or aliased socket evidence. Require live → exited pidfd, listener close with accepted socket retained, another live child and a fresh launch distinct from the old handle. Expect `domain=unconfirmed`, never Java authorization. Any timeout, missing capability, failed assertion or unconfirmed removal fails verification.

## Local record

Delivery rerun of the unchanged Rust inputs from `770930943ff`: Linux aarch64, glibc 2.36, rustc/Cargo 1.99.1. Both tests passed. The binary exited successfully without OOM. Cleanup used the full container ID. GNU tar ignored macOS provenance metadata. No rustfmt installed. No forced PID reuse, independent domain witness or Java verification.

```text
listener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed
exited 0 false
Exact ID removed and absent
```
