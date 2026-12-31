# D66a offline E2E

At `66498ca2372` there is no supervision crate or CLI route. From `host-supervisor` in Bash, run serially on the local daemon. Require the cached image, no host mounts, successful exit without OOM and confirmed removal by full ID.

```bash
(
  set -eu -o pipefail
  d() { docker -H "unix://$HOME/.colima/default/docker.sock" "$@"; }
  image=sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c
  test "$(d image inspect -f '{{.Architecture}} {{json (index .Config "Volumes")}}' "$image")" = 'arm64 null'
  id=$(d create -i --pull=never --network none --cap-drop ALL --user 65534:65534 \
    --security-opt no-new-privileges --read-only --pids-limit 64 --cpus 1 \
    --memory 512m --memory-swap 512m --tmpfs /tmp:rw,exec,nosuid,nodev,size=256m,mode=1777 \
    -e HOME=/tmp -e CARGO_HOME=/tmp/cargo -e CARGO_NET_OFFLINE=true -w /tmp \
    --entrypoint /usr/bin/timeout "$image" -k 2s 45s bash -eo pipefail -c '
      uname -sm; id; rustc -V; cargo -V; tar xf -
      for crate in process cutoff supervision; do
        (
          cd "$crate"
          cargo test --frozen | tee tests.log
          cargo run --frozen | tee run.log
        )
      done
      grep -Fq "test result: ok. 4 passed; 0 failed; 1 ignored;" process/tests.log
      grep -Fq "test result: ok. 3 passed; 0 failed; 0 ignored;" cutoff/tests.log
      grep -Fq "test result: ok. 1 passed; 0 failed; 0 ignored;" supervision/tests.log

      evidence="stopped=retained admission=denied EOFx2 EPIPEx2 pidfd=exited domain=unconfirmed"
      printf "%s\n" "ControlHalf: Eof $evidence" "DataHalf: Eof $evidence" \
        "Disconnect: Eof $evidence" "Silent: Expired $evidence" >expected
      LC_ALL=C sort supervision/run.log | diff -u expected -

      printf Q | process/target/debug/d62-process --fixture 3>/dev/null
      rc=0; printf Q | process/target/debug/d62-process --fixture 3>&- 2>/dev/null || rc=$?
      test "$rc" = 1
      for arg in 123 command /tmp/target; do
        rc=0; msg=$(supervision/target/debug/d66a-supervision "$arg" 2>&1) || rc=$?
        test "$rc" = 1
        case "$msg" in *"no external targets"*) echo "$msg" ;; *) exit 1 ;; esac
      done')
  [[ $id =~ ^[0-9a-f]{64}$ ]]
  cleanup() {
    d rm -f "$id" || exit 1
    remaining=$(d ps -aq --no-trunc --filter "id=$id") || exit 1
    test -z "$remaining" || exit 1
  }
  trap cleanup EXIT
  COPYFILE_DISABLE=1 tar cf - {process,cutoff,supervision}/{Cargo.toml,Cargo.lock,src/main.rs} {process,cutoff}/src/lib.rs | d start -ai "$id"
  test "$(d inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$id")" = 'exited 0 false'
)
```

Require the recorded test counts for all three crates and rejection of external arguments. Send `Q` to the D62 fixture with fd 3 open and closed. Expect exit 0 and 1 respectively.

Require exactly one result per D66a case in any order. Disconnect, ControlHalf and DataHalf must report `Eof`. Silent must report `Expired` after the 2 s deadline. DataHalf must pass reverse traffic after one EOF. With the direct child still stopped and holding the same socket, require a frozen gate, denied grant and admission, EOF and EPIPE on both drained endpoints. Resume only to recheck the child endpoint and wait for successful exit. Report `domain=unconfirmed` even then. This tests a one-slot factory, not a network listener or a production execution domain.

## Local observation on the main adaptation

Linux aarch64, rustc/Cargo 1.99.1, UID/GID 65534. D62: 4 passed, 1 ignored child entry point, closed fd 3 rejected. D63: 3 passed including delayed join. D66a: 1 passed. All three binaries passed, including all four D63 and four D66a scenarios. D66a rejected PID, command and path arguments with exit 1 and `no external targets`. The watcher finished freezing before the deadline for all three EOF cases and did not begin freezing early for silent expiry. The stopped child's pidfd and socket identities matched on both sides of cutoff. All four cases reported `domain=unconfirmed`. Container `39526432a7f4` exited 0 without OOM and was removed and confirmed absent by full ID.
