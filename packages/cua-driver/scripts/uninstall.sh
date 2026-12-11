#!/usr/bin/env bash
# qwen-cua-driver uninstaller (Rust implementation only). Mirrors uninstall.ps1 on
# Windows: one canonical script per shell, no private `_uninstall-rust.sh`
# helper.
#
# Behaviour by host + flag:
#   all hosts + no flag             → Rust uninstall
#   --backend=rust/swift            → no-op (Rust is the only supported backend)
#   --experimental-rust             → legacy alias (no-op)
#
# Swift uninstall removes:
#   - ~/.local/bin/qwen-cua-driver symlink (+ legacy /usr/local/bin/qwen-cua-driver)
#   - /Applications/QwenCuaDriver.app bundle
#   - ~/.cua-driver/ (telemetry id + install marker)
#   - ~/Library/Application Support/Qwen Cua Driver/ (config.json)
#   - ~/Library/Caches/qwen-cua-driver/ (daemon/cache state)
#   - Skill symlinks under ~/.claude/skills/cua-driver, ~/.agents/skills/
#     cua-driver, ~/.openclaw/skills/cua-driver, ~/.config/opencode/
#     skills/cua-driver (only when they point at our app bundle)
#   - Claude MCP registrations in ~/.claude.json (qwen-cua-driver / cua-computer-use)
#
# Rust uninstall removes:
#   Linux:
#     - ~/.local/bin/qwen-cua-driver symlink (only when it resolves to a
#       qwen-cua-driver path — a Swift-driver symlink is left in place)
#     - versioned packages/current symlink under ~/.cua-driver/
#     - telemetry id, preference, and registration markers are preserved by
#       default so a reinstall remains the same pseudonymous installation
#     - ~/.config/systemd/user/qwen-cua-driver.service (if --autostart
#       was used via install-local.sh — stop + disable + remove), plus the
#       legacy qwen-cua-driver-rs.service unit
#     - Skill symlinks under ~/.claude/skills/cua-driver(-rs), ~/.agents/
#       skills/…, ~/.openclaw/skills/…, ~/.config/opencode/skills/…
#   macOS:
#     - /Applications/QwenCuaDriver.app bundle (+ legacy QwenCuaDriverRs.app)
#     - ~/.local/bin/qwen-cua-driver symlink (only when it resolves into
#       /Applications/QwenCuaDriver.app)
#     - runtime payloads under ~/.cua-driver/ and legacy ~/.cua-driver-rs/;
#       telemetry state remains unless --purge is passed
#     - ~/Library/LaunchAgents/com.qwencode.qwen-cua-driver.plist (if --autostart
#       was used via install-local.sh — unload + remove), plus the legacy
#       com.qwencode.qwen-cua-driver-rs.plist LaunchAgent
#     - Skill symlinks under ~/.claude/skills/cua-driver(-rs), etc.
#
# Shared-path safety: /Applications/QwenCuaDriver.app + its ~/.local/bin
# symlink and bundle id are Qwen-owned and distinct from upstream CuaDriver,
# so this uninstaller never targets an upstream installation.
# (~/.cua-driver/packages/, legacy ~/.cua-driver-rs/, QwenCuaDriverRs.app,
# the LaunchAgent/systemd unit, or current Rust telemetry state).
#
# Also scrubs Claude MCP registrations in ~/.claude.json whose executable
# belongs to the release payload removed by this invocation.
#
# Revokes TCC grants on macOS by default (Accessibility + Screen Recording)
# so the next install prompts cleanly under the new signing identity. Pass
# --keep-tcc to preserve grants across uninstall/reinstall.
#
# Usage:
#   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/uninstall.sh)"
#   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/uninstall.sh)" -- --purge
#
# Env overrides (mirror install side):
#   CUA_DRIVER_HOME       Rust package home to remove (default ~/.cua-driver)
#   CUA_DRIVER_RS_HOME    Legacy alias for CUA_DRIVER_HOME
set -euo pipefail

# ----------------------------------------------------------------------
# Flag parsing — same two-pass shape as install.sh so the argv shapes
# stay bit-compatible across install/uninstall and a future Rust-only
# flag flows through without edits.
# ----------------------------------------------------------------------
USE_RUST_BACKEND=1
RESET_TCC=1
PURGE_DATA=0
FORWARDED_ARGS=()
PASSTHROUGH=0
while [[ $# -gt 0 ]]; do
    if [[ "$PASSTHROUGH" == "1" ]]; then
        FORWARDED_ARGS+=("$1"); shift; continue
    fi
    case "$1" in
        --experimental-rust) shift ;;  # legacy alias for default Rust path
        --backend=rust)      shift ;;
        --backend=swift)     shift ;;  # retired Swift (no-op)
        --reset-tcc)         RESET_TCC=1; shift ;;  # legacy/explicit default: revoke TCC grants
        --keep-tcc)          RESET_TCC=0; shift ;;  # preserve TCC grants across reinstall
        --purge)             PURGE_DATA=1; shift ;;  # also delete pseudonymous identity + preference
        --backend=*)
            printf 'error: unknown backend %q; supported: rust\n' "${1#*=}" >&2
            exit 2
            ;;
        --)                  PASSTHROUGH=1; shift ;;  # forward the rest verbatim
        *)                   FORWARDED_ARGS+=("$1"); shift ;;
    esac
done

# Legacy --backend=swift is accepted as a no-op for backward compat.
OS="$(uname -s 2>/dev/null || echo unknown)"
if [[ "$USE_RUST_BACKEND" == "1" ]]; then
    if [[ "$OS" != "Darwin" ]]; then
        printf 'note: detected non-macOS host (%s); uninstalling qwen-cua-driver via the Rust implementation.\n' "$OS" >&2
    else
        printf 'note: uninstalling qwen-cua-driver via the Rust implementation.\n' >&2
    fi
fi

# ----------------------------------------------------------------------
# Shared helpers
# ----------------------------------------------------------------------
log() { printf '==> %s\n' "$*"; }

# TCC revocation is on by default so uninstall leaves the next macOS install
# in a clean promptable state. `--keep-tcc` remains available for users who
# intentionally want Qwen grants to survive uninstall/reinstall.
# When enabled, revoke Accessibility + Screen-Recording + Automation for
# com.qwencode.cua-driver. macOS-only; no-op elsewhere.
maybe_reset_tcc() {
    [[ "$RESET_TCC" == "1" ]] || return 0
    if [[ "$OS" != "Darwin" ]]; then
        log "TCC reset is macOS-only; nothing to revoke on $OS"
        return 0
    fi
    if ! command -v tccutil >/dev/null 2>&1; then
        log "TCC reset: tccutil not found; skipping"
        return 0
    fi
    # `tccutil reset <svc> com.qwencode.cua-driver` resolves the bundle id through
    # LaunchServices. If the bundle isn't registered — or this runs AFTER the
    # app was removed — tccutil fails with -10814 and the grant silently
    # survives. This MUST run while /Applications/QwenCuaDriver.app still exists;
    # force a synchronous LaunchServices registration first so a present-but-
    # not-yet-registered bundle (fresh install race) still resolves.
    local app_bundle="/Applications/QwenCuaDriver.app"
    if [[ -d "$app_bundle" ]]; then
        local lsregister="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"
        if [[ -x "$lsregister" ]]; then
            "$lsregister" -f "$app_bundle" >/dev/null 2>&1 || true
        fi
    else
        log "  warning: QwenCuaDriver.app already removed; TCC reset may not resolve the bundle id"
    fi
    log "revoking TCC grants for com.qwencode.cua-driver"
    for SVC in Accessibility ScreenCapture AppleEvents; do
        if tccutil reset "$SVC" com.qwencode.cua-driver >/dev/null 2>&1; then
            log "  reset $SVC"
        else
            log "  $SVC: nothing to reset (or reset failed)"
        fi
    done
}

# Resolve a symlink target to an absolute path. realpath -e fails when
# the target is missing — we want to inspect dangling symlinks too (a
# leftover from a half-removed install should still be cleaned up), so
# fall back to readlink + manual normalize when realpath errors out.
resolve_link() {
    local link="$1"
    if [[ ! -L "$link" ]]; then
        printf ''; return 0
    fi
    local target
    if target="$(realpath "$link" 2>/dev/null)"; then
        printf '%s' "$target"
        return 0
    fi
    target="$(readlink "$link" 2>/dev/null || true)"
    case "$target" in
        /*) printf '%s' "$target" ;;
        *)  printf '%s/%s' "$(cd -- "$(dirname -- "$link")" && pwd)" "$target" ;;
    esac
}

# Prove command ownership while the selected payloads still exist. Keep the
# heredoc outside command substitution for macOS Bash 3.2.
claude_release_config() {
    if [[ ! -e "$CLAUDE_JSON" && ! -L "$CLAUDE_JSON" ]]; then
        return 0
    fi
    if ! command -v python3 >/dev/null 2>&1; then
        printf 'error: python3 is required to safely inspect Claude MCP ownership before uninstalling a release with %s; install python3 and retry. No release files were removed.\n' "$CLAUDE_JSON" >&2
        return 1
    fi
    python3 - "$CLAUDE_JSON" "$@" <<'PYCLAUDE'
import json
import os
import stat
import sys
import tempfile


def clean():
    path, *payloads = sys.argv[1:]
    try:
        with open(path, "rb") as handle:
            original = handle.read()
        data = json.loads(original.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("top-level value must be a JSON object")
    except Exception as exc:
        raise ValueError(f"could not read Claude config {path}: {exc}") from exc

    # These exact operands also drive rm below. A final symlink is only
    # unlinked; symlinks in its parent directories are traversed by rm.
    roots = set()
    for payload in payloads:
        if not payload:
            continue
        try:
            before = os.lstat(payload)
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(before.st_mode):
            continue
        resolved = os.path.realpath(payload)
        after = os.stat(resolved)
        if resolved == os.path.sep or not os.path.samestat(before, after):
            raise ValueError(f"unsafe release removal operand: {payload}")
        roots.add(resolved)

    def owned(server):
        if not isinstance(server, dict):
            return False
        command = server.get("command")
        if not isinstance(command, str) or not os.path.isabs(command):
            return False
        try:
            # stat ORIGINAL spelling first: missing/../file cannot be repaired
            # into an executable, nor can symlink/.. be collapsed lexically.
            before = os.stat(command)
            if not stat.S_ISREG(before.st_mode) or not os.access(command, os.X_OK):
                return False
            resolved = os.path.realpath(command)
            if not os.path.samestat(before, os.stat(resolved)):
                return False
            return any(os.path.commonpath((resolved, root)) == root for root in roots)
        except (OSError, ValueError):
            return False

    removed, kept, local = [], [], []

    def scrub(servers, scope):
        if not isinstance(servers, dict):
            return
        for name in list(servers):
            server = servers[name]
            if owned(server):
                del servers[name]
                removed.append(f"{scope}:{name}")
            else:
                command = server.get("command") if isinstance(server, dict) else None
                basename = os.path.basename(command) if isinstance(command, str) else ""
                if basename == "qwen-cua-driver-local":
                    local.append(f"{scope}:{name}")
                elif name in ("qwen-cua-driver", "qwen-cua-driver-rs", "cua-computer-use") or basename == "qwen-cua-driver":
                    kept.append(f"{scope}:{name}")

    scrub(data.get("mcpServers"), "user")
    projects = data.get("projects")
    if isinstance(projects, dict):
        for project_name, project in projects.items():
            if isinstance(project, dict):
                scrub(project.get("mcpServers"), f"project:{project_name}")

    if removed:
        directory = os.path.dirname(path) or "."
        fd, backup = tempfile.mkstemp(
            prefix=os.path.basename(path) + ".bak-cua-driver-rs-uninstall-", dir=directory
        )
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(original)
        except Exception:
            os.unlink(backup)
            raise
        fd, temporary = tempfile.mkstemp(prefix=".claude.json.", suffix=".tmp", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, indent=2, ensure_ascii=False)
                handle.write("\n")
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        print("==> removed Claude MCP registration(s): " + ", ".join(removed))
        print(f"==> backed up Claude config to {backup}")
    if local:
        print("==> preserved local Claude MCP registration(s): " + ", ".join(local)
              + "; remove qwen-cua-driver-local with packages/cua-driver/scripts/uninstall-local.sh from the source checkout")
    if kept:
        print("==> preserved unproven Claude MCP registration(s): " + ", ".join(kept)
              + "; inspect the exact entry before removing it manually")


try:
    clean()
except Exception as exc:
    print(f"error: Claude MCP cleanup failed: {exc}", file=sys.stderr)
    raise SystemExit(1)
PYCLAUDE
}

# Resolve parent aliases once so proof and removal use the same paths.
prepare_payload_operand() {
    local payload="$1" parent
    if [[ -z "$payload" ]]; then printf -v "$2" '%s' ""; return 0; fi
    case "$payload" in
        */|.|..|./*|../*|*/./*|*/../*|*/.|*/..)
            printf 'error: unsafe release removal operand: %s\n' "$payload" >&2
            return 1 ;;
    esac
    if [[ -d "$payload" && ! -L "$payload" ]]; then
        if [[ ! -r "$payload" || ! -x "$payload" ]]; then
            printf 'error: inaccessible release removal operand: %s\n' "$payload" >&2
            return 1
        fi
        # A sentinel protects trailing newlines from command substitution.
        payload="$(CDPATH='' cd -- "$payload" && pwd -P && printf '.')" || return 1
        payload="${payload%$'\n.'}"
        if [[ "$payload" == "/" ]]; then
            printf 'error: unsafe release removal operand: /\n' >&2
            return 1
        fi
    elif [[ -L "$payload" ]]; then
        case "$payload" in
            */*) parent="${payload%/*}"; [[ -n "$parent" ]] || parent="/" ;;
            *) parent="." ;;
        esac
        parent="$(CDPATH='' cd -- "$parent" && pwd -P && printf '.')" || return 1
        parent="${parent%$'\n.'}"
        payload="$parent/${payload##*/}"
    fi
    # printf -v avoids another lossy command substitution at the call site.
    printf -v "$2" '%s' "$payload"
}

# ----------------------------------------------------------------------
# Rust uninstall branch (default on Linux + macOS).
# ----------------------------------------------------------------------
if [[ "$USE_RUST_BACKEND" == "1" ]]; then
    USER_BIN_LINK="$HOME/.local/bin/qwen-cua-driver"
    # Canonical bundle path (post-rename — shares bundle id
    # `com.qwencode.cua-driver`). It is distinct from upstream CuaDriver.
    APP_BUNDLE="/Applications/QwenCuaDriver.app"
    # Legacy bundle path from earlier Rust releases that coexisted with
    # Swift under a separate name. Cleaned up if found.
    LEGACY_APP_BUNDLE="/Applications/QwenCuaDriverRs.app"
    # Canonical package home is ~/.cua-driver (renamed from ~/.cua-driver-rs
    # in v0.2.16 / PR #1644). The old name is swept too — uninstall.sh
    # was missed in that rename and kept defaulting to the stale dir, so a
    # current install left nothing matching and the whole uninstall no-op'd.
    HOME_DIR="${CUA_DRIVER_HOME:-${CUA_DRIVER_RS_HOME:-$HOME/.cua-driver}}"
    LEGACY_HOME_DIR="$HOME/.cua-driver-rs"
    # The versioned package store (`packages/releases/*` + `current`) is
    # written only by the Rust install-local / self-updater path — it's the
    # one unambiguous on-disk Rust discriminator now that the .app bundle +
    # bundle id are shared with Swift.
    PACKAGES_DIR="$HOME_DIR/packages"
    LAUNCHAGENT_PLIST="$HOME/Library/LaunchAgents/com.qwencode.qwen-cua-driver.plist"
    LEGACY_LAUNCHAGENT_PLIST="$HOME/Library/LaunchAgents/com.qwencode.qwen-cua-driver-rs.plist"
    SYSTEMD_USER_UNIT="$HOME/.config/systemd/user/qwen-cua-driver.service"
    LEGACY_SYSTEMD_USER_UNIT="$HOME/.config/systemd/user/qwen-cua-driver-rs.service"
    SKILL_PACK_NAME="cua-driver"
    # Pre-rename skill pack name — swept alongside the current one so
    # users who installed under the legacy name end up clean after
    # `uninstall.sh --backend=rust`.
    LEGACY_SKILL_PACK_NAME="cua-driver-rs"

    # Rust-install marker. The Rust bundle path `/Applications/QwenCuaDriver.app`
    # is Qwen-owned. This marker says
    # "there's at least one unambiguously-Rust artifact on disk." We gate
    # every shared-path removal below on it.
    #
    # Markers (any one suffices):
    #   - ~/.cua-driver/packages/ exists (Rust install-local / updater store)
    #   - ~/.cua-driver-rs/ exists (legacy Rust state dir, pre-rename)
    #   - /Applications/QwenCuaDriverRs.app exists (legacy bundle, pre-rename)
    #   - current or legacy LaunchAgent plist / systemd unit exists
    #     (autostart was used)
    #   - current telemetry identity/registration marker exists (release
    #     installs on macOS live in /Applications and have no packages dir)
    RUST_INSTALL_PRESENT=0
    if [[ -d "$PACKAGES_DIR" || -d "$LEGACY_HOME_DIR" || -d "$LEGACY_APP_BUNDLE" || -f "$LAUNCHAGENT_PLIST" || -f "$LEGACY_LAUNCHAGENT_PLIST" || -f "$SYSTEMD_USER_UNIT" || -f "$LEGACY_SYSTEMD_USER_UNIT" || -f "$HOME_DIR/.telemetry_id" || -f "$HOME_DIR/.installation_recorded" ]]; then
        RUST_INSTALL_PRESENT=1
    fi

    # Select executable-bearing removals once; proof and deletion consume the
    # same operands. Empty slots mean this invocation will not remove that tree.
    APP_PAYLOAD="" LEGACY_APP_PAYLOAD="" HOME_PAYLOAD="" LEGACY_HOME_PAYLOAD=""
    if [[ "$OS" == "Darwin" ]]; then
        if [[ -d "$LEGACY_APP_BUNDLE" ]]; then LEGACY_APP_PAYLOAD="$LEGACY_APP_BUNDLE"; fi
        if [[ -d "$APP_BUNDLE" && "$RUST_INSTALL_PRESENT" == "1" ]]; then APP_PAYLOAD="$APP_BUNDLE"; fi
    fi
    if [[ -d "$HOME_DIR" && ( "$RUST_INSTALL_PRESENT" == "1" || "$PURGE_DATA" == "1" ) ]]; then
        if [[ "$PURGE_DATA" == "1" ]]; then HOME_PAYLOAD="$HOME_DIR"; else HOME_PAYLOAD="$PACKAGES_DIR"; fi
    fi
    if [[ -d "$LEGACY_HOME_DIR" ]]; then
        if [[ "$PURGE_DATA" == "1" ]]; then LEGACY_HOME_PAYLOAD="$LEGACY_HOME_DIR"; else LEGACY_HOME_PAYLOAD="$LEGACY_HOME_DIR/packages"; fi
    fi
    prepare_payload_operand "$APP_PAYLOAD" APP_PAYLOAD || exit 1
    prepare_payload_operand "$LEGACY_APP_PAYLOAD" LEGACY_APP_PAYLOAD || exit 1
    prepare_payload_operand "$HOME_PAYLOAD" HOME_PAYLOAD || exit 1
    prepare_payload_operand "$LEGACY_HOME_PAYLOAD" LEGACY_HOME_PAYLOAD || exit 1
    CLAUDE_JSON="$HOME/.claude.json"
    claude_release_config "$APP_PAYLOAD" "$LEGACY_APP_PAYLOAD" "$HOME_PAYLOAD" "$LEGACY_HOME_PAYLOAD" || exit 1

    # --- CLI symlink ---
    # Only remove ~/.local/bin/qwen-cua-driver when it resolves into a
    # cua-driver-rs install. Pre-rename installs at
    # /Applications/QwenCuaDriverRs.app are unambiguously Rust and always
    # removed. Post-rename, the Rust install lives at
    # /Applications/QwenCuaDriver.app — the SAME path the Swift driver
    # uses — so we only remove that link when $RUST_INSTALL_PRESENT.
    if [[ -L "$USER_BIN_LINK" ]]; then
        RESOLVED="$(resolve_link "$USER_BIN_LINK")"
        case "$RESOLVED" in
            *"QwenCuaDriverRs.app"*|*"$HOME_DIR"*|*".cua-driver-rs"*)
                # Unambiguous Rust paths.
                rm -f "$USER_BIN_LINK"
                log "removed $USER_BIN_LINK -> $RESOLVED"
                ;;
            *"/Applications/QwenCuaDriver.app"*)
                # Shared with the Swift driver — require a Rust marker.
                if [[ "$RUST_INSTALL_PRESENT" == "1" ]]; then
                    rm -f "$USER_BIN_LINK"
                    log "removed $USER_BIN_LINK -> $RESOLVED"
                else
                    log "$USER_BIN_LINK -> $RESOLVED (shared with Swift driver and no Rust marker on disk; skipping)"
                fi
                ;;
            *)
                log "$USER_BIN_LINK resolves to $RESOLVED (not a Qwen driver path; skipping)"
                ;;
        esac
    elif [[ -e "$USER_BIN_LINK" ]]; then
        log "$USER_BIN_LINK exists but is not a symlink (skipping; refusing to clobber a real file)"
    else
        log "no CLI symlink at $USER_BIN_LINK (skipping)"
    fi

    # --- Autostart (Linux systemd --user) ---
    # install-local.sh --autostart registers
    # ~/.config/systemd/user/qwen-cua-driver.service. Stop + disable + remove it,
    # plus the pre-rename qwen-cua-driver-rs.service when present, so neither daemon
    # comes back at next logon.
    # systemctl --user no-ops gracefully on a non-systemd host.
    if [[ "$OS" == "Linux" ]]; then
        FOUND_SYSTEMD_USER_UNIT=0
        for SYSTEMD_USER_UNIT_PATH in "$SYSTEMD_USER_UNIT" "$LEGACY_SYSTEMD_USER_UNIT"; do
            if [[ -f "$SYSTEMD_USER_UNIT_PATH" ]]; then
                FOUND_SYSTEMD_USER_UNIT=1
                SYSTEMD_USER_UNIT_NAME="${SYSTEMD_USER_UNIT_PATH##*/}"
                if command -v systemctl >/dev/null 2>&1; then
                    systemctl --user stop "$SYSTEMD_USER_UNIT_NAME" 2>/dev/null || true
                    systemctl --user disable "$SYSTEMD_USER_UNIT_NAME" 2>/dev/null || true
                    log "stopped + disabled systemd --user unit $SYSTEMD_USER_UNIT_NAME"
                fi
                rm -f "$SYSTEMD_USER_UNIT_PATH"
                log "removed $SYSTEMD_USER_UNIT_PATH"
            fi
        done
        if [[ "$FOUND_SYSTEMD_USER_UNIT" == "0" ]]; then
            log "no current or legacy systemd --user unit found (skipping)"
        elif command -v systemctl >/dev/null 2>&1; then
            systemctl --user daemon-reload 2>/dev/null || true
        fi
    fi

    # --- Autostart (macOS LaunchAgent) ---
    # install-local.sh --autostart on macOS registers
    # ~/Library/LaunchAgents/com.qwencode.qwen-cua-driver.plist. Unload (so the
    # running daemon stops) + remove it, plus the pre-rename
    # com.qwencode.qwen-cua-driver-rs.plist when present.
    if [[ "$OS" == "Darwin" ]]; then
        FOUND_LAUNCHAGENT_PLIST=0
        for LAUNCHAGENT_PLIST_PATH in "$LAUNCHAGENT_PLIST" "$LEGACY_LAUNCHAGENT_PLIST"; do
            if [[ -f "$LAUNCHAGENT_PLIST_PATH" ]]; then
                FOUND_LAUNCHAGENT_PLIST=1
                launchctl unload "$LAUNCHAGENT_PLIST_PATH" 2>/dev/null || true
                rm -f "$LAUNCHAGENT_PLIST_PATH"
                log "removed LaunchAgent $LAUNCHAGENT_PLIST_PATH"
            fi
        done
        if [[ "$FOUND_LAUNCHAGENT_PLIST" == "0" ]]; then
            log "no current or legacy LaunchAgent found (skipping)"
        fi
    fi

    # --- Revoke TCC grants BEFORE removing the app ---
    # tccutil resolves com.qwencode.cua-driver through LaunchServices, so the reset
    # only works while /Applications/QwenCuaDriver.app is still installed. Running
    # it here (not at the closing message) is what makes the revoke actually
    # take — otherwise it fails with -10814 and the grant silently survives.
    maybe_reset_tcc

    # --- Selected app bundles (macOS only) ---
    for PAYLOAD in "$LEGACY_APP_PAYLOAD" "$APP_PAYLOAD"; do
        [[ -n "$PAYLOAD" ]] || continue
        SUDO=""
        if [[ ! -w "$(dirname "$PAYLOAD")" ]]; then SUDO="sudo"; fi
        $SUDO rm -rf -- "$PAYLOAD"
        log "removed $PAYLOAD"
    done

    # --- Package home ---
    # A normal uninstall deliberately keeps the pseudonymous installation ID,
    # persisted telemetry preference, and install/release markers. This lets a
    # later reinstall be counted as a returning installation without sending
    # any events while disabled. `--purge` is the explicit identity reset.
    # All removal remains gated on the Rust marker so a mistaken invocation
    # cannot damage a Swift-only Mac's shared ~/.cua-driver state.
    if [[ -n "$HOME_PAYLOAD" ]]; then
        rm -rf -- "$HOME_PAYLOAD"
        if [[ "$PURGE_DATA" == "1" ]]; then
            log "purged $HOME_DIR (including telemetry identity and preference)"
        else
            rm -rf -- "$HOME_DIR/skills"
            rm -f -- "$HOME_DIR/.tcc-signing-identity" "$HOME_DIR/serve.out.log" "$HOME_DIR/serve.err.log"
            log "removed runtime payloads from $HOME_DIR"
            log "preserved telemetry identity, preference, and registration markers"
        fi
    else
        log "no selected release package home at $HOME_DIR (skipping)"
    fi
    if [[ -n "$LEGACY_HOME_PAYLOAD" ]]; then
        rm -rf -- "$LEGACY_HOME_PAYLOAD"
        if [[ "$PURGE_DATA" == "1" ]]; then
            log "purged legacy package home $LEGACY_HOME_DIR"
        else
            rm -rf -- "$LEGACY_HOME_DIR/skills"
            rm -f -- "$LEGACY_HOME_DIR/.tcc-signing-identity" "$LEGACY_HOME_DIR/serve.out.log" "$LEGACY_HOME_DIR/serve.err.log"
            log "removed legacy runtime payloads and preserved legacy telemetry state"
        fi
    fi

    # --- Swift-era macOS data dirs (leave nothing behind) ---
    # The .app bundle + bundle id are shared with the retired Swift driver,
    # so a default (Rust) uninstall already removes the shared bundle. Sweep
    # the two Swift-only support/cache dirs here too so one `uninstall.sh`
    # leaves nothing behind regardless of which backend originally installed
    # — no second `--backend=swift` pass needed. Gated on the Rust marker
    # for the same reason the shared bundle is: a Swift-only Mac that runs
    # the default uninstall by mistake keeps its data.
    if [[ "$OS" == "Darwin" && "$RUST_INSTALL_PRESENT" == "1" ]]; then
        for SWIFT_DATA_DIR in \
            "$HOME/Library/Application Support/Qwen Cua Driver" \
            "$HOME/Library/Caches/qwen-cua-driver"; do
            if [[ -d "$SWIFT_DATA_DIR" ]]; then
                rm -rf "$SWIFT_DATA_DIR"
                log "removed $SWIFT_DATA_DIR"
            fi
        done
    fi

    # --- Agent skill symlinks ---
    # Only remove when the link is a symlink — never clobber a real
    # directory (a dev user with a hand-managed skills dir is safe).
    # The public skill name is shared with upstream Cua, so only remove links
    # whose raw target is inside a Qwen-owned package home.
    if [[ "$RUST_INSTALL_PRESENT" == "1" ]]; then
        for SKILL_LINK in \
            "$HOME/.claude/skills/$SKILL_PACK_NAME" \
            "$HOME/.agents/skills/$SKILL_PACK_NAME" \
            "$HOME/.openclaw/skills/$SKILL_PACK_NAME" \
            "$HOME/.config/opencode/skills/$SKILL_PACK_NAME" \
            "$HOME/.gemini/skills/$SKILL_PACK_NAME" \
            "$HOME/.hermes/skills/$SKILL_PACK_NAME" \
            "$HOME/.claude/skills/$LEGACY_SKILL_PACK_NAME" \
            "$HOME/.agents/skills/$LEGACY_SKILL_PACK_NAME" \
            "$HOME/.openclaw/skills/$LEGACY_SKILL_PACK_NAME" \
            "$HOME/.config/opencode/skills/$LEGACY_SKILL_PACK_NAME" \
            "$HOME/.gemini/skills/$LEGACY_SKILL_PACK_NAME" \
            "$HOME/.hermes/skills/$LEGACY_SKILL_PACK_NAME"; do
            if [[ -L "$SKILL_LINK" ]]; then
                SKILL_TARGET="$(readlink "$SKILL_LINK")"
                case "$SKILL_TARGET" in
                    "$HOME_DIR"/skills/*|"$LEGACY_HOME_DIR"/skills/*)
                        rm -f "$SKILL_LINK"
                        log "removed skill symlink $SKILL_LINK"
                        ;;
                    *)
                        log "$SKILL_LINK points outside Qwen-owned skill homes (skipping)"
                        ;;
                esac
            elif [[ -d "$SKILL_LINK" ]]; then
                log "$SKILL_LINK is a real directory, not a symlink (skipping)"
            else
                log "no skill symlink at $SKILL_LINK (skipping)"
            fi
        done
    else
        log "no Rust install marker; leaving agent skill symlinks untouched"
    fi

    # --- Closing message ---
    # TCC grants were already revoked above, before the app was removed, so
    # the reset could still resolve the bundle id through LaunchServices.
    if [[ "$OS" == "Darwin" ]]; then
        echo ""
        echo "qwen-cua-driver uninstalled."
        if [[ "$PURGE_DATA" == "0" ]]; then
            cat << 'TELEMETRYUNMSG'

Telemetry identity and preference were preserved for a future reinstall.
To delete them too, re-run with --purge:

  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/uninstall.sh)" -- --purge
TELEMETRYUNMSG
        fi
        if [[ "$RESET_TCC" != "1" ]]; then
            cat << 'FINALUNMSG'

TCC grants (Accessibility + Screen Recording) remain in System
Settings > Privacy & Security because uninstall was run with --keep-tcc.
Reset them explicitly if you want a clean re-install flow:

  tccutil reset Accessibility com.qwencode.cua-driver
  tccutil reset ScreenCapture com.qwencode.cua-driver
FINALUNMSG
        fi
    else
        cat << 'FINALUNMSG'

qwen-cua-driver uninstalled.
FINALUNMSG
        if [[ "$PURGE_DATA" == "0" ]]; then
            cat << 'TELEMETRYUNMSG'

Telemetry identity and preference were preserved for a future reinstall.
To delete them too, re-run with --purge:

  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/uninstall.sh)" -- --purge
TELEMETRYUNMSG
        fi
    fi
    exit 0
fi

USER_BIN_LINK="$HOME/.local/bin/qwen-cua-driver"
SYSTEM_BIN_LINK="/usr/local/bin/qwen-cua-driver"
APP_BUNDLE="/Applications/QwenCuaDriver.app"
USER_DATA="$HOME/.cua-driver"
CONFIG_DIR="$HOME/Library/Application Support/Qwen Cua Driver"
CACHE_DIR="$HOME/Library/Caches/qwen-cua-driver"
# Legacy — remove if present from older installs.
LEGACY_UPDATE_SCRIPT="/usr/local/bin/qwen-cua-driver-update"
LEGACY_UPDATER_PLIST="$HOME/Library/LaunchAgents/com.qwencode.qwen_cua_driver_updater.plist"

# CLI symlinks. Try the user-bin first (no sudo), then the legacy
# /usr/local/bin path (needs sudo on default macOS).
for BIN_LINK in "$USER_BIN_LINK" "$SYSTEM_BIN_LINK"; do
    if [[ -L "$BIN_LINK" ]] || [[ -e "$BIN_LINK" ]]; then
        SUDO=""
        [[ ! -w "$(dirname "$BIN_LINK")" ]] && SUDO="sudo"
        $SUDO rm -f "$BIN_LINK"
        log "removed $BIN_LINK"
    fi
done

# Legacy update script + LaunchAgent (present in installs before 0.0.6).
if [[ -f "$LEGACY_UPDATE_SCRIPT" ]]; then
    SUDO=""; [[ ! -w "$(dirname "$LEGACY_UPDATE_SCRIPT")" ]] && SUDO="sudo"
    $SUDO rm -f "$LEGACY_UPDATE_SCRIPT"
    log "removed legacy $LEGACY_UPDATE_SCRIPT"
fi
if [[ -f "$LEGACY_UPDATER_PLIST" ]]; then
    launchctl unload "$LEGACY_UPDATER_PLIST" 2>/dev/null || true
    rm -f "$LEGACY_UPDATER_PLIST"
    log "removed legacy $LEGACY_UPDATER_PLIST"
fi

# .app bundle (in /Applications, usually writable by the user).
if [[ -d "$APP_BUNDLE" ]]; then
    SUDO=""
    if [[ ! -w "$(dirname "$APP_BUNDLE")" ]]; then
        SUDO="sudo"
    fi
    $SUDO rm -rf "$APP_BUNDLE"
    log "removed $APP_BUNDLE"
else
    log "no app bundle at $APP_BUNDLE (skipping)"
fi

# User-data directory (telemetry id + install marker).
if [[ -d "$USER_DATA" ]]; then
    rm -rf "$USER_DATA"
    log "removed $USER_DATA"
else
    log "no user data at $USER_DATA (skipping)"
fi

# Persisted config.
if [[ -d "$CONFIG_DIR" ]]; then
    rm -rf "$CONFIG_DIR"
    log "removed $CONFIG_DIR"
else
    log "no config at $CONFIG_DIR (skipping)"
fi

# Cache / daemon state.
if [[ -d "$CACHE_DIR" ]]; then
    rm -rf "$CACHE_DIR"
    log "removed $CACHE_DIR"
else
    log "no cache at $CACHE_DIR (skipping)"
fi

# Agent skill symlinks (Claude Code + Codex). Only remove when the link
# is ours — a dev user pointing the symlink at a working copy of the
# repo keeps theirs untouched.
SKILL_TARGET_EXPECTED="$APP_BUNDLE/Contents/Resources/Skills/cua-driver"
for SKILL_LINK in \
    "$HOME/.claude/skills/cua-driver" \
    "$HOME/.agents/skills/cua-driver" \
    "$HOME/.openclaw/skills/cua-driver" \
    "$HOME/.config/opencode/skills/cua-driver" \
    "$HOME/.gemini/skills/cua-driver" \
    "$HOME/.hermes/skills/cua-driver"; do
    if [[ -L "$SKILL_LINK" ]] && [[ "$(readlink "$SKILL_LINK")" == "$SKILL_TARGET_EXPECTED" ]]; then
        rm -f "$SKILL_LINK"
        log "removed $SKILL_LINK"
    else
        log "no install-created skill symlink at $SKILL_LINK (skipping)"
    fi
done

# Claude Code MCP registrations. `claude mcp remove` only removes from
# the current project / user scopes, while ~/.claude.json can also
# contain stale project entries for other directories. Scrub only
# registrations explicitly named qwen-cua-driver or whose command points at
# a qwen-cua-driver binary, so unrelated servers named "computer-use" are
# left alone.
CLAUDE_JSON="$HOME/.claude.json"
if [[ -f "$CLAUDE_JSON" ]] && command -v python3 >/dev/null 2>&1; then
    PY_OUTPUT="$(
        CLAUDE_JSON="$CLAUDE_JSON" python3 <<'PY'
import json
import os
import shutil
import sys
import tempfile
import time

path = os.environ["CLAUDE_JSON"]

try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception as exc:
    print(f"could not read Claude config {path}: {exc}", file=sys.stderr)
    raise SystemExit(0)

removed = []

def text_parts(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [item for item in value if isinstance(item, str)]
    return []

def invokes_cua_driver(server):
    if not isinstance(server, dict):
        return False
    parts = []
    parts.extend(text_parts(server.get("command")))
    parts.extend(text_parts(server.get("args")))
    joined = " ".join(parts)
    return "qwen-cua-driver" in joined or "QwenCuaDriver.app" in joined

def should_remove(name, server):
    return name == "qwen-cua-driver" or invokes_cua_driver(server)

def scrub_servers(servers, scope):
    if not isinstance(servers, dict):
        return
    for name in list(servers.keys()):
        if should_remove(name, servers[name]):
            del servers[name]
            removed.append(f"{scope}:{name}")

scrub_servers(data.get("mcpServers"), "user")

projects = data.get("projects")
if isinstance(projects, dict):
    for project in projects.values():
        if isinstance(project, dict):
            scrub_servers(project.get("mcpServers"), "project")

if not removed:
    raise SystemExit(0)

backup = f"{path}.bak-cua-driver-uninstall-{int(time.time())}"
shutil.copy2(path, backup)

directory = os.path.dirname(path) or "."
fd, tmp_path = tempfile.mkstemp(
    prefix=".claude.json.",
    suffix=".tmp",
    dir=directory,
    text=True,
)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp_path, path)
except Exception:
    try:
        os.unlink(tmp_path)
    except OSError:
        pass
    raise

print(f"removed Claude MCP registration(s): {', '.join(removed)}")
print(f"backed up Claude config to {backup}")
PY
    )"
    if [[ -n "$PY_OUTPUT" ]]; then
        while IFS= read -r line; do
            log "$line"
        done <<< "$PY_OUTPUT"
    else
        log "no Claude MCP registrations for qwen-cua-driver found in $CLAUDE_JSON"
    fi
else
    log "no Claude config cleanup via python3 (missing $CLAUDE_JSON or python3)"
fi

# Best-effort CLI cleanup for the active Claude project. This covers
# .mcp.json / current-working-directory scopes when present and is
# harmless when the entries were already removed above.
if command -v claude >/dev/null 2>&1; then
    for SERVER in qwen-cua-driver cua-computer-use; do
        for SCOPE in local project user; do
            if claude mcp remove "$SERVER" -s "$SCOPE" >/dev/null 2>&1; then
                log "removed Claude MCP server $SERVER from $SCOPE scope"
            fi
        done
    done
else
    log "claude CLI not found (skipping Claude MCP CLI cleanup)"
fi

maybe_reset_tcc

echo ""
echo "qwen-cua-driver uninstalled."
if [[ "$RESET_TCC" != "1" ]]; then
    cat << 'FINALUNMSG'

TCC grants (Accessibility + Screen Recording) remain in System
Settings > Privacy & Security because uninstall was run with --keep-tcc.
Reset them explicitly if you want a clean re-install flow:

  tccutil reset Accessibility com.qwencode.cua-driver
  tccutil reset ScreenCapture com.qwencode.cua-driver
FINALUNMSG
fi
