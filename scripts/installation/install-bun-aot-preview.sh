#!/usr/bin/env sh
# Install an opt-in Bun AOT preview archive into a separate prefix.
# Does not touch PATH, shell profiles, ~/.qwen, or an existing Node/npm
# installation. Run with --rollback to restore the previous AOT preview build,
# or remove qwen-code (and qwen-code.previous) inside the install directory
# and keep using your existing `qwen` command.
#
# Usage:
#   install-bun-aot-preview.sh --tag bun-aot-preview-v0.30.8 [--target TARGET] [--dir DIR]
#   install-bun-aot-preview.sh --archive FILE [--sha256 HEX] [--target TARGET] [--dir DIR]
#   install-bun-aot-preview.sh --rollback [--dir DIR]

set -eu

REPO="QwenLM/qwen-code"
OSS_BASE="https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code"
GITHUB_BASE="https://github.com/${REPO}/releases/download"

fail() {
    printf 'error: %s\n' "$1" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Install the opt-in Bun AOT preview flavor (qwen-code-*-bun-aot-preview.tar.gz)
into a separate directory without modifying PATH, shell profiles, or your
existing Node.js installation.

Options:
  --tag TAG        Release tag, e.g. bun-aot-preview-v0.30.8 or
                   v0.30.8-preview.0. Required unless --archive or --rollback.
  --target TARGET  linux-x64 | linux-arm64 | darwin-arm64. Defaults to, and
                   must match, the current platform: the preview is activated
                   and smoke-tested here. Opt-in previews cover Linux x64,
                   Linux arm64 (glibc), and signed/notarized macOS arm64.
                   Windows remains on Node.js.
  --dir DIR        Install directory. Defaults to ~/.qwen-aot-preview.
  --archive FILE   Install a local archive instead of downloading one.
  --sha256 HEX     Verify --archive against this 64-char SHA-256 hex digest.
                   Without --sha256, --archive skips checksum verification.
  --rollback       Restore the previous AOT preview preserved in DIR.
  -h, --help       Show this help.
EOF
}

tag=""
target=""
dir="${HOME}/.qwen-aot-preview"
archive=""
expected_sha256=""
rollback=0

while [ $# -gt 0 ]; do
    case "$1" in
        --tag)
            [ $# -ge 2 ] || fail "--tag requires a value"
            tag="$2"
            shift 2
            ;;
        --target)
            [ $# -ge 2 ] || fail "--target requires a value"
            target="$2"
            shift 2
            ;;
        --dir)
            [ $# -ge 2 ] || fail "--dir requires a value"
            dir="$2"
            shift 2
            ;;
        --archive)
            [ $# -ge 2 ] || fail "--archive requires a value"
            archive="$2"
            shift 2
            ;;
        --sha256)
            # An empty value would otherwise reach the no-checksum path below
            # and silently skip archive verification.
            [ $# -ge 2 ] && [ -n "$2" ] || fail "--sha256 requires a value"
            expected_sha256="$2"
            shift 2
            ;;
        --rollback)
            rollback=1
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            usage >&2
            fail "unknown argument: $1"
            ;;
    esac
done

detect_host_target() {
    host_os=$(uname -s)
    host_arch=$(uname -m)
    case "${host_os}" in
        Darwin) host_os_norm="darwin" ;;
        Linux) host_os_norm="linux" ;;
        *) host_os_norm="" ;;
    esac
    case "${host_arch}" in
        x86_64 | amd64) host_arch_norm="x64" ;;
        arm64 | aarch64) host_arch_norm="arm64" ;;
        *) host_arch_norm="" ;;
    esac
    if [ -n "${host_os_norm}" ] && [ -n "${host_arch_norm}" ]; then
        host_target="${host_os_norm}-${host_arch_norm}"
    else
        host_target=""
    fi
}

check_linux_glibc() {
    if command -v getconf >/dev/null 2>&1; then
        libc_info=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
        case "${libc_info}" in
            glibc*) return 0 ;;
        esac
    fi
    if command -v ldd >/dev/null 2>&1; then
        ldd_info=$(ldd --version 2>&1 || true)
        if printf '%s\n' "${ldd_info}" | grep -qiE 'glibc|gnu libc'; then
            return 0
        fi
    fi
    fail "Bun AOT preview on Linux requires glibc (non-glibc/musl detected; keep using the Node.js CLI)"
}

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | cut -d' ' -f1
    else
        fail "neither sha256sum nor shasum is available"
    fi
}

manifest_field() {
    awk -v key="$1" '
        {
            if (match($0, "\"" key "\"[[:space:]]*:[[:space:]]*\"[^\"]*\"")) {
                seg = substr($0, RSTART, RLENGTH)
                sub("^[^\"]*\"[^\"]*\"[[:space:]]*:[[:space:]]*\"", "", seg)
                sub("\"$", "", seg)
                print seg
                exit
            }
        }
    ' "$2"
}

validate_aot_tree() {
    tree_dir="$1"
    req_target="$2"
    req_version="$3"

    for file in manifest.json lib/package.json lib/cli.js lib/cli-entry.js; do
        [ -f "${tree_dir}/${file}" ] && [ ! -L "${tree_dir}/${file}" ] &&
            [ -s "${tree_dir}/${file}" ] || fail "AOT preview archive is missing ${file}"
    done
    for file in bin/qwen lib/qwen-aot bun/bin/bun; do
        [ -f "${tree_dir}/${file}" ] && [ ! -L "${tree_dir}/${file}" ] &&
            [ -s "${tree_dir}/${file}" ] && [ -x "${tree_dir}/${file}" ] ||
            fail "AOT preview archive is missing executable ${file}"
    done

    m_name=$(manifest_field name "${tree_dir}/manifest.json")
    m_runtime=$(manifest_field runtime "${tree_dir}/manifest.json")
    m_flavor=$(manifest_field flavor "${tree_dir}/manifest.json")
    m_target=$(manifest_field target "${tree_dir}/manifest.json")
    m_version=$(manifest_field version "${tree_dir}/manifest.json")

    [ "${m_name}" = "@qwen-code/qwen-code" ] ||
        fail "unexpected manifest name: ${m_name:-<missing>}"
    [ "${m_runtime}" = "bun" ] && [ "${m_flavor}" = "bun-aot-preview" ] ||
        fail "archive flavor mismatch: expected runtime=bun flavor=bun-aot-preview, got runtime=${m_runtime:-<missing>} flavor=${m_flavor:-<missing>}"
    [ "${m_target}" = "${req_target}" ] ||
        fail "archive target mismatch: expected ${req_target}, got ${m_target:-<missing>}"
    [ -n "${m_version}" ] || fail "manifest is missing version"
    if [ -n "${req_version}" ] && [ "${m_version}" != "${req_version}" ]; then
        fail "archive version mismatch: expected ${req_version}, got ${m_version}"
    fi
}

# The flavor field is what separates this preview from a classic Node.js
# standalone tree, whose manifest carries no flavor at all.
require_preview_tree() {
    tree_dir="$1"
    label="$2"
    [ -f "${tree_dir}/manifest.json" ] && [ ! -L "${tree_dir}/manifest.json" ] &&
        [ "$(manifest_field flavor "${tree_dir}/manifest.json")" = "bun-aot-preview" ] ||
        fail "${label} is not a Bun AOT preview tree; refusing to move or delete it: ${tree_dir}"
}

run_smoke_version() {
    cli_bin="$1"
    smoke_home="${work}/smoke-home"
    mkdir -p "${smoke_home}"
    if command -v timeout >/dev/null 2>&1; then
        timeout 15 env -i HOME="${smoke_home}" PATH="/usr/bin:/bin" "${cli_bin}" --version 2>"${work}/smoke.err"
    else
        env -i HOME="${smoke_home}" PATH="/usr/bin:/bin" "${cli_bin}" --version 2>"${work}/smoke.err"
    fi
}

work=$(mktemp -d)
stage=""
locked=""
cleanup() {
    status=$?
    if [ -n "${stage}" ]; then
        if [ -d "${stage}/previous" ]; then
            printf 'error: previous AOT preview preserved at %s/previous\n' "${stage}" >&2
        elif [ -d "${stage}/replaced" ]; then
            printf 'error: replaced AOT preview preserved at %s/replaced\n' "${stage}" >&2
        else
            rm -rf "${stage}" || printf 'warning: could not remove %s\n' "${stage}" >&2
        fi
    fi
    if [ -n "${locked}" ]; then
        rmdir "${locked}" || printf 'warning: could not remove %s\n' "${locked}" >&2
    fi
    rm -rf "${work}" || printf 'warning: could not remove %s\n' "${work}" >&2
    exit "${status}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# A kill between the two activation renames leaves no live qwen-code, the
# displaced build under a staging directory and the lock still held. That is
# indistinguishable from an operation still running, so report it rather than
# clear the lock or move anything.
report_interrupted_activation() {
    if [ -e "${dir}/qwen-code" ]; then
        return 0
    fi
    for kept in "${dir}"/.qwen-aot-stage.*/previous "${dir}"/.qwen-aot-stage.*/replaced; do
        [ -d "${kept}" ] || continue
        printf 'note: %s/qwen-code is missing and a displaced build is at %s\n' "${dir}" "${kept}" >&2
        printf 'note: if no operation is running, this activation was interrupted; restore it with:\n' >&2
        printf "  mv '%s' '%s/qwen-code' && rmdir '%s'\n" "${kept}" "${dir}" "${lock}" >&2
    done
}

acquire_lock() {
    mkdir -p "${dir}"
    lock="${dir}/.qwen-aot-preview.lock"
    if ! mkdir "${lock}" 2>/dev/null; then
        report_interrupted_activation
        fail "another AOT preview operation is in progress: ${lock}"
    fi
    locked="${lock}"
    [ ! -L "${dir}/qwen-code" ] || fail "preview destination must not be a symlink"
    if [ -e "${dir}/qwen-code" ] && [ ! -d "${dir}/qwen-code" ]; then
        fail "preview destination must be a directory"
    fi
    [ ! -L "${dir}/qwen-code.previous" ] || fail "rollback snapshot must not be a symlink"
    if [ -e "${dir}/qwen-code.previous" ] && [ ! -d "${dir}/qwen-code.previous" ]; then
        fail "rollback snapshot must be a directory"
    fi
    if [ -d "${dir}/qwen-code" ]; then
        require_preview_tree "${dir}/qwen-code" "existing installation at ${dir}/qwen-code"
    fi
    if [ -d "${dir}/qwen-code.previous" ]; then
        require_preview_tree "${dir}/qwen-code.previous" "rollback snapshot at ${dir}/qwen-code.previous"
    fi
}

detect_host_target

if [ "${rollback}" -eq 1 ]; then
    [ -z "${tag}" ] && [ -z "${archive}" ] && [ -z "${expected_sha256}" ] && [ -z "${target}" ] ||
        fail "--rollback cannot be combined with --tag, --archive, --sha256, or --target"
    case "${host_target}" in
        linux-x64 | linux-arm64 | darwin-arm64) ;;
        *) fail "unsupported platform: ${host_os} ${host_arch} (--rollback restores a preview built for linux-x64, linux-arm64, or darwin-arm64; keep using the Node.js CLI)" ;;
    esac
    if [ "${host_os}" = "Linux" ]; then
        check_linux_glibc
    fi
    acquire_lock
    if [ -e "${dir}/.qwen-aot-rollback-stale" ]; then
        stale_kept=$(cat "${dir}/.qwen-aot-rollback-stale" 2>/dev/null || true)
        fail "rollback aborted: ${dir}/qwen-code.previous is stale after a failed snapshot rotation${stale_kept:+ (the displaced previous build was left at ${stale_kept})}; current installation left unchanged"
    fi
    [ -d "${dir}/qwen-code.previous" ] ||
        fail "no previous AOT preview found at ${dir}/qwen-code.previous"
    validate_aot_tree "${dir}/qwen-code.previous" "${host_target}" ""
    actual_version=$(run_smoke_version "${dir}/qwen-code.previous/bin/qwen") || {
        err_detail=$(cat "${work}/smoke.err" 2>/dev/null || true)
        fail "rollback aborted: preserved bin/qwen --version exited non-zero${err_detail:+ (${err_detail})}; current installation left unchanged"
    }
    actual_version=$(printf '%s' "${actual_version}" | tr -d '\r\n')
    [ "${actual_version}" = "${m_version}" ] ||
        fail "rollback aborted: preserved bin/qwen --version reported '${actual_version}', expected '${m_version}'; current installation left unchanged"
    stage=$(mktemp -d "${dir}/.qwen-aot-stage.XXXXXX")
    trap '' INT TERM
    if [ -d "${dir}/qwen-code" ]; then
        mv "${dir}/qwen-code" "${stage}/replaced" || fail "failed to move current AOT preview aside"
    fi
    if ! mv "${dir}/qwen-code.previous" "${dir}/qwen-code"; then
        if [ -d "${stage}/replaced" ] && [ ! -e "${dir}/qwen-code" ]; then
            mv "${stage}/replaced" "${dir}/qwen-code" ||
                fail "failed to restore AOT preview; replaced build preserved at ${stage}/replaced"
        fi
        fail "failed to activate previous AOT preview"
    fi
    trap 'exit 130' INT
    trap 'exit 143' TERM
    rm -rf "${stage}/replaced"
    printf 'rolled back: %s/qwen-code (version %s)\n' "${dir}" "${m_version}"
    printf "run: '%s/qwen-code/bin/qwen'\n" "${dir}"
    exit 0
fi

if [ -n "${tag}" ] && [ -n "${archive}" ]; then
    fail "pass --tag or --archive, not both"
fi
if [ -n "${expected_sha256}" ] && [ -z "${archive}" ]; then
    fail "--sha256 can only be used with --archive"
fi
if [ -n "${expected_sha256}" ]; then
    case "${expected_sha256}" in
        *[!0-9a-fA-F]*) fail "--sha256 must be a 64-character hex digest" ;;
    esac
    [ "${#expected_sha256}" -eq 64 ] || fail "--sha256 must be a 64-character hex digest"
fi

tag_shape="--tag must look like bun-aot-preview-v0.30.8 or v0.30.8-preview.0 (required unless --archive)"
matches() { printf '%s' "$1" | grep -qE -- "$2"; }

# Contract shared with .github/workflows/bun-aot-preview-release.yml: a tag is
# bun-aot-preview-v<version>[-r<revision>], and <version> never ends in
# -r<digits> because that suffix is reserved for the revision. Without the
# reservation one tag would have two readings.
expected_version=""
if [ -n "${tag}" ]; then
    case "${tag}" in
        *[!0-9A-Za-z.-]* | *..*)
            fail "${tag_shape}"
            ;;
        bun-aot-preview-v*)
            expected_version="${tag#bun-aot-preview-v}"
            if matches "${expected_version}" '-r[1-9][0-9]*$'; then
                expected_version="${expected_version%-r*}"
            fi
            matches "${expected_version}" '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' ||
                fail "${tag_shape}"
            if matches "${expected_version}" '-r[0-9]*$'; then
                fail "--tag revision suffix must be a positive integer (e.g. -r2), and a package version must not end in -r<digits>"
            fi
            ;;
        v[0-9]*)
            expected_version="${tag#v}"
            ;;
        *)
            fail "${tag_shape}"
            ;;
    esac
elif [ -z "${archive}" ]; then
    fail "${tag_shape}"
fi

if [ -z "${target}" ]; then
    [ -n "${host_os_norm}" ] ||
        fail "unsupported platform: ${host_os} (Bun AOT preview supports Linux x64/arm64 glibc and local macOS arm64; keep using the Node.js CLI)"
    [ -n "${host_arch_norm}" ] ||
        fail "unsupported architecture: ${host_arch} (Bun AOT preview supports linux-x64, linux-arm64, and darwin-arm64; keep using the Node.js CLI)"
    target="${host_target}"
fi

case "${target}" in
    linux-x64 | linux-arm64 | darwin-arm64) ;;
    *) fail "unsupported --target: ${target} (Bun AOT preview supports linux-x64, linux-arm64, and darwin-arm64; keep using the Node.js CLI)" ;;
esac

[ "${target}" = "${host_target}" ] ||
    fail "--target ${target} does not match this host (${host_target:-unknown}); the preview is activated and smoke-tested locally, so install the archive built for this platform"

if [ "${host_os}" = "Linux" ]; then
    check_linux_glibc
fi

archive_name="qwen-code-${target}-bun-aot-preview.tar.gz"

fetch() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --connect-timeout 15 --max-time 600 "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
        wget -q "$1" -O "$2"
    else
        fail "neither curl nor wget is available"
    fi
}

if [ -n "${archive}" ]; then
    [ -f "${archive}" ] || fail "--archive file not found: ${archive}"
    if [ -n "${expected_sha256}" ]; then
        actual=$(sha256_of "${archive}")
        expected_lc=$(printf '%s' "${expected_sha256}" | tr 'A-F' 'a-f')
        actual_lc=$(printf '%s' "${actual}" | tr 'A-F' 'a-f')
        [ "${actual_lc}" = "${expected_lc}" ] ||
            fail "SHA256 mismatch for ${archive}: expected ${expected_lc}, got ${actual_lc}"
    else
        printf 'warning: --archive given without --sha256; skipping SHA256 verification\n' >&2
    fi
    archive_path="${archive}"
else
    download_release_from() {
        src_base="$1/${tag}"
        rm -f "${work}/SHA256SUMS" "${work}/${archive_name}"
        fetch "${src_base}/SHA256SUMS" "${work}/SHA256SUMS" || return 1
        fetch "${src_base}/${archive_name}" "${work}/${archive_name}" || {
            rm -f "${work}/SHA256SUMS" "${work}/${archive_name}"
            return 1
        }
    }

    if ! download_release_from "${OSS_BASE}"; then
        download_release_from "${GITHUB_BASE}" ||
            fail "download failed: ${GITHUB_BASE}/${tag}/${archive_name} (was ${tag} published with the Bun AOT preview archive?)"
    fi

    expected=$(awk -v n="${archive_name}" '$2 == n || $2 == "*" n { print $1 }' "${work}/SHA256SUMS")
    [ -n "${expected}" ] || fail "${archive_name} is not listed in the release SHA256SUMS"
    expected_lc=$(printf '%s' "${expected}" | tr 'A-F' 'a-f')
    actual_lc=$(sha256_of "${work}/${archive_name}" | tr 'A-F' 'a-f')
    [ "${actual_lc}" = "${expected_lc}" ] ||
        fail "SHA256 mismatch for ${archive_name}: expected ${expected_lc}, got ${actual_lc}"
    archive_path="${work}/${archive_name}"
fi

acquire_lock
stage=$(mktemp -d "${dir}/.qwen-aot-stage.XXXXXX")

tar -tzf "${archive_path}" > "${work}/entries" || fail "failed to inspect AOT preview archive"
[ -s "${work}/entries" ] || fail "AOT preview archive is empty"
while IFS= read -r entry; do
    while [ "${entry#./}" != "${entry}" ]; do entry=${entry#./}; done
    case "${entry}" in
        qwen-code | qwen-code/ | qwen-code/*) ;;
        *) fail "archive entry is outside qwen-code: ${entry}" ;;
    esac
    case "${entry}" in
        *\\* | */../* | */.. | */./* | */.) fail "unsafe AOT preview archive path: ${entry}" ;;
    esac
done < "${work}/entries"
tar -tvzf "${archive_path}" > "${work}/types" || fail "failed to inspect AOT preview archive types"
awk 'substr($1,1,1) != "-" && substr($1,1,1) != "d" { exit 1 }' "${work}/types" ||
    fail "AOT preview archive contains a link or special entry"

tar -xzf "${archive_path}" -C "${stage}" || fail "failed to extract AOT preview archive"
validate_aot_tree "${stage}/qwen-code" "${target}" "${expected_version}"

actual_version=$(run_smoke_version "${stage}/qwen-code/bin/qwen") || {
    err_detail=$(cat "${work}/smoke.err" 2>/dev/null || true)
    fail "smoke test failed: staged bin/qwen --version exited non-zero${err_detail:+ (${err_detail})}"
}
actual_version=$(printf '%s' "${actual_version}" | tr -d '\r\n')
[ "${actual_version}" = "${m_version}" ] ||
    fail "smoke test failed: bin/qwen --version reported '${actual_version}', expected '${m_version}'"

# Keep the existing preview until activation succeeds, then retain it at
# qwen-code.previous so --rollback can restore it cleanly.
trap '' INT TERM
if [ -d "${dir}/qwen-code" ]; then
    mv "${dir}/qwen-code" "${stage}/previous" || fail "failed to preserve previous AOT preview"
fi
if ! mv "${stage}/qwen-code" "${dir}/"; then
    if [ -d "${stage}/previous" ] && [ ! -e "${dir}/qwen-code" ]; then
        mv "${stage}/previous" "${dir}/qwen-code" ||
            fail "failed to restore previous AOT preview; preserved at ${stage}/previous"
    fi
    fail "failed to activate AOT preview"
fi
snapshot_stale=""
if [ -d "${stage}/previous" ]; then
    # Move the superseded snapshot aside inside the staging dir before
    # falling back to rm -rf; if rotation still fails, persist a stale marker
    # so a later --rollback refuses to skip the displaced build.
    if [ -e "${dir}/qwen-code.previous" ]; then
        mv "${dir}/qwen-code.previous" "${stage}/superseded" 2>/dev/null ||
            rm -rf "${dir}/qwen-code.previous" 2>/dev/null || true
    fi
    if [ -e "${dir}/qwen-code.previous" ] ||
        ! mv "${stage}/previous" "${dir}/qwen-code.previous"; then
        if ! printf '%s\n' "${stage}/previous" > "${dir}/.qwen-aot-rollback-stale"; then
            trap 'exit 130' INT
            trap 'exit 143' TERM
            fail "installed ${dir}/qwen-code (version ${m_version}), but could not rotate ${dir}/qwen-code.previous or record ${dir}/.qwen-aot-rollback-stale; remove ${dir}/qwen-code.previous before running --rollback (displaced build preserved at ${stage}/previous)"
        fi
        printf 'warning: could not preserve the previous build at %s/qwen-code.previous; it stays at %s/previous\n' "${dir}" "${stage}" >&2
        snapshot_stale=1
    else
        rm -f "${dir}/.qwen-aot-rollback-stale" || true
    fi
fi
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'installed: %s/qwen-code (version %s)\n' "${dir}" "${m_version}"
printf "run: '%s/qwen-code/bin/qwen'\n" "${dir}"
if [ -d "${dir}/qwen-code.previous" ] && [ -z "${snapshot_stale}" ]; then
    printf "rollback: '%s' --rollback --dir '%s'\n" "$0" "${dir}"
fi
