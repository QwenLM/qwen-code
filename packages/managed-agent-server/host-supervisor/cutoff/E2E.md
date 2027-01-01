# D63 offline E2E

Baseline `9b53944f256`: no cutoff crate. No CLI path. From this directory in Bash, use only the cached Linux image and local Unix daemon. No host mounts. Stop if missing. Run serially; each scenario owns fresh socketpairs. Require zero exit, no OOM and exact container removal.

```bash
(
  set -eu -o pipefail
  d() { docker -H "unix://$HOME/.colima/default/docker.sock" "$@"; }
  id=$(d create -i --pull=never --network none --cap-drop ALL --user 65534:65534 \
    --security-opt no-new-privileges --read-only --pids-limit 64 --cpus 1 \
    --memory 512m --memory-swap 512m --tmpfs /tmp:rw,exec,nosuid,nodev,size=128m,mode=1777 \
    -e HOME=/tmp -e CARGO_HOME=/tmp/cargo -e CARGO_NET_OFFLINE=true -w /tmp \
    --entrypoint /usr/bin/timeout sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c -k 2s 45s sh -ec '
      rustc -V; cargo -V; tar xf -
      cargo test --frozen -- --test-threads=1
      cargo run --frozen')
  [[ $id =~ ^[0-9a-f]{64}$ ]]
  trap 'd rm -f "$id" && left=$(d ps -aq --no-trunc --filter "id=$id") && test -z "$left" && printf "absent\n" || exit 1' EXIT
  COPYFILE_DISABLE=1 tar cf - Cargo.toml Cargo.lock src/main.rs src/lib.rs | d start -ai "$id"
  test "$(d inspect -f '{{.State.ExitCode}} {{.State.OOMKilled}}' "$id")" = '0 false'
)
```

- Tests: reject bad control and grants after deadline or seal; no reopening; cutoff timestamps stay fixed when the joiner resumes after expiry.
- Binary: deny before grant, exchange fixed bytes both ways, then disconnect control, half-close control, or keep it silent through expiry. With data write half-closed, check reverse traffic before losing control. Wait for supervisor completion without application I/O. Require both EOFs, both broken pipes and rejection of another pair in every case. Silence must not freeze early.

## Local observation

Linux arm64, Rust 2024 edition, rustc and Cargo 1.99.1: 3 tests passed; all four binary cases passed. Exit 0, no OOM, container `73139ba6b0bc` removed and absence checked by full ID. Checks completed from fixture start: disconnect 0.214 ms, control write shutdown 1.417 ms, data write shutdown then disconnect 2.242 ms, silent 821.562 ms for an 800 ms deadline. Deadline assertions use the supervisor's timestamps around `freeze()`, not the main thread's post-join clock; disconnect is checked at `after_freeze < deadline` and silence at `before_freeze >= deadline`. These are single observations, not loss-to-cutoff latencies or guarantees. Data half-close already produces one EOF before loss. Admission is a one-slot factory, not a listener; refusal alone cannot distinguish an occupied slot from freeze, so the binary also checks the frozen state.
