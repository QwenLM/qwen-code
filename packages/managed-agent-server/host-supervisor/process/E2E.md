# D62 offline E2E

Delivery baseline `9b53944f256`: no process crate. Run serially from this directory on the local Colima daemon with the cached ARM64 Rust image. The block runs in a Bash subshell so `set -e` and traps never touch an interactive caller. Use private PID and network namespaces, disposable tmpfs and no host mounts. Missing prerequisites stop the run; do not pull or install anything.

```bash
(
set -eo pipefail
if [[ -n "${DOCKER_HOST:-}" ]] || [[ "$(docker context show)" != colima ]]; then exit 1; fi
host=$(docker context inspect colima --format '{{.Endpoints.docker.Host}}')
case "$host" in unix:///*) ;; *) printf 'expected local unix socket: %s\n' "$host" >&2; exit 1 ;; esac
image=sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c
test "$(docker image inspect -f '{{.Architecture}} {{json (index .Config "Volumes")}} {{json (index .Config "Entrypoint")}}' "$image")" = 'arm64 null null'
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
test "$(docker inspect -f '{{.Id}} {{.Image}} {{.State.Status}}' "$id")" = "$id $image created"
output=$(COPYFILE_DISABLE=1 tar -cf - Cargo.toml Cargo.lock src/main.rs | docker start -ai "$id") || { rc=$?; printf '%s\n' "$output" >&2; exit "$rc"; }
printf '%s\n' "$output"
[[ $'\n'$output$'\n' == *$'\nlistener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed\n'* ]]
[[ "$output" != *domain=exited* ]]
state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$id")
printf '%s\n' "$state"
test "$state" = 'exited 0 false'
cleanup
)
```

Require rejection of extra arguments, wrong or already-dead pidfd handles, aliased or still-open listener slots and missing socket evidence. `cargo test` itself exercises pidfd observation and those negative paths. `cargo run` additionally requires listener close with accepted socket retained, another live child at first exit and a fresh launch distinct from the old handle. Expect `domain=unconfirmed`, never Java authorization. This script does not force numeric PID reuse. Any timeout, missing capability, failed assertion, missing banner or unconfirmed removal fails verification.

## Local record

Delivery rerun on base `9b53944f256` after review hardening: Linux aarch64, glibc 2.36, rustc/Cargo 1.99.1. Three tests passed, including real pidfd binding and lying/unclosed fixture rejection. The binary exited 0 without OOM and printed the exact `domain=unconfirmed` line. Cleanup used the full container ID and disabled its traps after removal. GNU tar ignored macOS provenance metadata. No rustfmt installed. Independent domain witness and Java verification remain unproven.

```text
listener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed
exited 0 false
Exact ID removed and absent
```
