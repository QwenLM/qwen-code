#!/usr/bin/env bash
set -uo pipefail

# Host-level mutex: only one cleanup per host at a time. Lives under /run, so
# it is root-owned by design and never collides with the shared sandbox daemon
# lock in the runner's home below.
exec 9>/run/qwen-docker-cleanup.lock || {
  echo 'error: cannot open /run/qwen-docker-cleanup.lock (running as root?)' >&2
  exit 1
}
flock --nonblock 9 || { echo 'skipped: another cleanup is already running' >&2; exit 0; }

# The sandbox daemon lock is created runner-owned by CI jobs on first use
# (${HOME}/.cache/qwen-code-ci/docker-sandbox-daemon.lock). Never create it
# here: this service runs as root, and a root-owned directory or lock file in
# the runner's home would make every later CI job's `exec 9>` fail with EACCES
# under `set -e`.
runner_home=$(getent passwd github-runner | cut -d: -f6 || true)
daemon_lock="${runner_home:-/home/github-runner}/.cache/qwen-code-ci/docker-sandbox-daemon.lock"

# Reap leaked containers older than 24h. `--all` includes stopped containers;
# the age gate, not the daemon lock, is what protects still-running jobs, so
# the lock is only taken around the labelled prune below.
now=$(date +%s)
reap_if_stale() {
  local id="$1" now="$2" created created_at
  created=$(docker inspect --format '{{.Created}}' "$id" 2>/dev/null) || return 0
  [[ -n "$created" ]] || return 0
  created_at=$(date -d "$created" +%s 2>/dev/null) || return 0
  if ((now - created_at > 86400)); then
    docker rm --force "$id" || echo "warning: failed to remove stale container $id" >&2
  fi
}
reap_stale() {
  local filter="$1" now="$2" id
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    reap_if_stale "$id" "$now"
  done < <(docker ps --all --quiet --filter "$filter")
}
# GitHub Actions `container:` job containers carry neither Qwen's labels nor
# its name prefixes. `actions/runner` names them
# `<32-hex-guid>_<sanitized-image>_<6-hex>` and attaches an empty-value 6-hex
# `DockerInstanceLabel`; requiring both avoids touching unrelated containers.
# The image segment never carries a registry host, tag or digest: the runner's
# NameValidation.Sanitize drops every character outside [A-Za-z0-9_], so
# `node:22-bookworm@sha256:7c4...` becomes `node22bookwormsha2567c4...`.
reap_stale_actions_containers() {
  local now="$1" id name label
  while IFS=' ' read -r id name; do
    [[ -n "$id" ]] || continue
    name="${name#/}"
    [[ "$name" =~ ^[0-9a-f]{32}_[A-Za-z0-9_]+_[0-9a-f]{6}$ ]] || continue
    while IFS= read -r label; do
      if [[ "$label" =~ ^[0-9a-f]{6}$ ]]; then
        reap_if_stale "$id" "$now"
        break
      fi
    done < <(docker inspect --format '{{range $k, $v := .Config.Labels}}{{if eq $v ""}}{{println $k}}{{end}}{{end}}' "$id" 2>/dev/null)
  done < <(docker ps --all --format '{{.ID}} {{.Names}}')
}
# e2e/release containers carry the sandbox label (set at image build time) or
# the per-job owner label; autofix/review containers come from the published
# image, which does not, and the CLI names them qwen-review-*
# (packages/cli/src/commands/review/lib/sandboxed-exec.ts, containerName). The
# qwen-code-* filter predates that and matches the label's other producers;
# Actions job containers are swept separately above so none outlive the 24h gate.
reap_stale 'label=org.qwen-code.ci.sandbox=true' "$now"
reap_stale 'label=org.qwen-code.ci.owner' "$now"
reap_stale 'name=qwen-code-' "$now"
reap_stale 'name=qwen-review-' "$now"
reap_stale_actions_containers "$now"

# Dangling images are untagged and unreferenced, so this prune needs no daemon
# lock and runs even on hosts that never create it.
docker image prune --force --filter 'until=24h' || echo 'warning: dangling image prune failed' >&2

# Image pruning does not reclaim BuildKit's intermediate npm/build layers.
# Docker protects in-use cache; do not wait for the shared CI daemon lock,
# which can stay busy indefinitely on a host running overlapping jobs.
cleanup_status=0
timeout 20m docker builder prune --all --force \
  --filter 'until=24h' --keep-storage 30GB || {
  echo 'error: Docker build cache cleanup failed' >&2
  cleanup_status=1
}

# Take the shared daemon lock exclusively, non-blocking, only around the
# labelled prune — the same shape as the job's own prune step. Holding it
# across the reap loop above would starve CI jobs waiting on `flock --shared
# --wait 1800` for the whole step. Append (not `>`) so opening the lock never
# truncates an inode another process is holding a flock on. Skip the prune
# when the lock has never been created: it exists only after a docker
# e2e/release leg has run, and creating it here as root would break later CI.
if [[ ! -e "$daemon_lock" ]]; then
  echo "skipped: no sandbox daemon lock at $daemon_lock; labelled image prune skipped" >&2
  exit "$cleanup_status"
fi
exec 8>>"$daemon_lock" || {
  echo "error: cannot open sandbox daemon lock at $daemon_lock" >&2
  exit 1
}
flock --nonblock 8 || { echo 'skipped: sandbox daemon lock busy' >&2; exit "$cleanup_status"; }

timeout 20m docker image prune --all --force \
  --filter 'label=org.qwen-code.ci.sandbox=true' \
  --filter 'until=24h' || echo 'warning: Qwen CI image prune failed' >&2

exit "$cleanup_status"
