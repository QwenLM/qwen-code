# D62 offline E2E

Delivery baseline `9b53944f256`: no process crate. Run serially from this directory on the local Colima daemon with the cached ARM64 Rust image. The block runs in a Bash subshell so `set -e` and traps never touch an interactive caller. Use private PID and network namespaces, disposable tmpfs and no host mounts. Missing prerequisites stop the run; do not pull or install anything.

```bash
(
set -eo pipefail
if [[ -n "${DOCKER_HOST:-}" ]] || [[ "$(docker context show)" != colima ]]; then exit 1; fi
host=$(docker context inspect colima --format '{{.Endpoints.docker.Host}}') || exit 1
case "$host" in unix:///*) ;; *) printf 'expected local unix socket: %s\n' "$host" >&2; exit 1 ;; esac
image=sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c
test "$(docker image inspect -f '{{.Architecture}} {{json (index .Config "Volumes")}} {{json (index .Config "Entrypoint")}}' "$image")" = 'arm64 null null' || exit 1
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
    test_out=$(cargo test --frozen 2>&1) || { rc=$?; printf "%s\n" "$test_out" >&2; exit "$rc"; }
    printf "%s\n" "$test_out" >&2
    case "$test_out" in
      *"test result: ok. 4 passed; 0 failed; 1 ignored;"*) ;;
      *) exit 1 ;;
    esac
    cargo run --frozen
    printf Q | ./target/debug/d62-process --fixture 3>/dev/null
    rc=0; printf Q | ./target/debug/d62-process --fixture 3>&- 2>/dev/null || rc=$?
    [ "$rc" = 1 ]
  ') || exit 1
[[ $id =~ ^[0-9a-f]{64}$ ]] || exit 1
test "$(docker inspect -f '{{.Id}} {{.Image}} {{.State.Status}}' "$id")" = "$id $image created" || exit 1
output=$(COPYFILE_DISABLE=1 tar -cf - Cargo.toml Cargo.lock src/main.rs src/lib.rs | docker start -ai "$id") || { rc=$?; printf '%s\n' "$output" >&2; exit "$rc"; }
printf '%s\n' "$output"
[[ $'\n'$output$'\n' == *$'\nlistener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed\n'* ]] || exit 1
[[ "$output" != *domain=exited* ]] || exit 1
state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$id") || exit 1
printf '%s\n' "$state"
test "$state" = 'exited 0 false' || exit 1
cleanup
)
```

The host checks exit explicitly because Bash 3.2 can ignore a failed `[[ ... ]]` under `set -e` and conditional callers can suppress `errexit`. Both `--fixture` probes send the valid quit command `Q`. Expect exit 0 with fd 3 open and exit 1 with it closed. Empty stdin would also produce exit 1 with a valid descriptor. The `cargo test` summary must match exactly `4 passed; 0 failed; 1 ignored` (the single ignored test is the libtest child entry), so marking a negative test `#[ignore]` fails the run. `cargo test` exercises the `supervise` lifecycle plus rejection of wrong/already-dead/too-slow handles, aliased or still-open listeners and non-zero exits. Keep the outer container timeout: `cargo test`/`cargo run` run without per-I/O deadlines and would block on a desynchronized fixture. Expect `domain=unconfirmed`, never Java authorization. This script does not force numeric PID reuse.

## Local record

Hardened crate atop delivery baseline `9b53944f256` (baseline itself has no crate; this run tests the working-tree crate on Linux aarch64, glibc 2.36, rustc/Cargo 1.99.1): four tests passed and one fixture entry stayed ignored. The binary exited 0 without OOM and printed the exact `domain=unconfirmed` line; the closed-fd 3 probe exited with code 1. Cleanup used the full container ID and disabled its traps after removal. GNU tar ignored macOS provenance metadata. No rustfmt installed. Independent domain witness and Java verification remain unproven.

```text
listener=closed accepted=retained pidfd=exited peer=live-at-exit restart=distinct domain=unconfirmed
exited 0 false
Exact ID removed and absent
```
