#!/usr/bin/env sh
# Install a beta of the new Qwen Code CLI, a single executable, into a
# directory of its own: DIR/current is the installed version and DIR/previous
# the one before it. Does not touch PATH, shell profiles or an existing `qwen`.
#
# Usage:
#   install-qwen-next.sh --tag qwen-next-v1.0.0-beta.1 [--dir DIR]
#   install-qwen-next.sh --archive FILE --sha256 HEX [--dir DIR]
#   install-qwen-next.sh --rollback [--dir DIR]

set -eu

REPO="QwenLM/qwen-code"

fail() {
    printf 'error: %s\n' "$1" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Install a beta of the new Qwen Code CLI into a separate directory, without
modifying PATH, shell profiles or an existing `qwen`.

Options:
  --tag TAG        Release to download, e.g. qwen-next-v1.0.0-beta.1. It is
                   checked against the SHA256SUMS of the release.
  --archive FILE   Install a local archive instead. Needs --sha256.
  --sha256 HEX     SHA-256 of the archive.
  --dir DIR        Install directory. Defaults to ~/.qwen-next.
  --rollback       Swap the installed version with the previous one.
  -h, --help       Show this help.

Platforms: macOS arm64; Linux x64 and arm64 with glibc.
Stop a running `qwen daemon` or `qwen serve` before you upgrade or roll back.
EOF
}

tag=""
archive=""
sha256=""
dir=""
rollback=0

while [ $# -gt 0 ]; do
    case "$1" in
        --tag | --archive | --sha256 | --dir)
            [ $# -ge 2 ] && [ -n "$2" ] || fail "$1 requires a value"
            case "$1" in
                --tag) tag="$2" ;;
                --archive) archive="$2" ;;
                --sha256) sha256="$2" ;;
                --dir) dir="$2" ;;
            esac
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

# Newlines count as text: grep alone would accept any one matching line.
matches() { printf '%s' "$1" | tr '\n' ' ' | LC_ALL=C grep -qE -- "$2"; }
VERSION_SHAPE='1\.0\.0-beta\.(0|[1-9][0-9]*)'

expected_version=""
if [ "${rollback}" -eq 1 ]; then
    [ -z "${tag}${archive}${sha256}" ] ||
        fail "--rollback can only be combined with --dir"
elif [ -n "${tag}" ]; then
    [ -z "${archive}${sha256}" ] ||
        fail "--tag cannot be combined with --archive or --sha256"
    matches "${tag}" "^qwen-next-v${VERSION_SHAPE}\$" ||
        fail "--tag must look like qwen-next-v1.0.0-beta.1"
    expected_version="${tag#qwen-next-v}"
elif [ -n "${archive}" ]; then
    [ -n "${sha256}" ] || fail "--archive requires --sha256"
    matches "${sha256}" '^[0-9a-fA-F]{64}$' ||
        fail "--sha256 must be a 64-character hex digest"
    [ -f "${archive}" ] || fail "--archive file not found: ${archive}"
else
    usage >&2
    fail "pass --tag, --archive or --rollback"
fi

if [ -z "${dir}" ]; then
    dir="${HOME:?HOME is not set; pass --dir}/.qwen-next"
fi

case "$(uname -s) $(uname -m)" in
    "Darwin arm64") target="darwin-arm64" ;;
    "Linux x86_64" | "Linux amd64") target="linux-x64" ;;
    "Linux aarch64" | "Linux arm64") target="linux-arm64" ;;
    *) fail "unsupported platform: $(uname -s) $(uname -m) (supported: macOS arm64, Linux x64 and arm64)" ;;
esac
if [ "$(uname -s)" = "Linux" ] &&
    ! getconf GNU_LIBC_VERSION 2>/dev/null | grep -q '^glibc' &&
    ! ldd --version 2>&1 | grep -qiE 'glibc|gnu libc'; then
    fail "glibc is required; musl is not supported"
fi

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | cut -d' ' -f1
    else
        fail "neither sha256sum nor shasum is available"
    fi
}

fetch() {
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --connect-timeout 15 --max-time 1800 "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
        wget -q "$1" -O "$2"
    else
        fail "neither curl nor wget is available"
    fi
}

# Sets `version` to what the executable reports. It unpacks its native files to
# TMPDIR, so it gets one that is removed afterwards.
check_version() {
    rm -rf "${work:?}/home"
    mkdir "${work}/home"
    limit=""
    # -k: after the switch the executable inherits an ignored TERM.
    if command -v timeout >/dev/null 2>&1; then
        limit="timeout -k 5 60"
    elif command -v perl >/dev/null 2>&1; then
        # macOS has no timeout. The alarm outlives exec, and is not ignored.
        limit="perl -e alarm(60);exec(@ARGV)"
    fi
    # shellcheck disable=SC2086 # empty or several words
    version=$(${limit} env -i HOME="${work}/home" TMPDIR="${work}/home" \
        PATH=/usr/bin:/bin "$1" --version 2>"${work}/version.err") || {
        printf 'error: %s --version failed\n' "$1" >&2
        cat "${work}/version.err" >&2
        return 1
    }
    if [ -n "$2" ] && [ "${version}" != "$2" ]; then
        printf 'error: %s --version printed "%s", expected "%s"\n' "$1" "${version}" "$2" >&2
        return 1
    fi
    matches "${version}" "^${VERSION_SHAPE}\$" || {
        printf 'error: %s --version printed "%s"\n' "$1" "${version}" >&2
        return 1
    }
}

work=$(mktemp -d)
stage=""
lock=""
keep_stage=0
cleanup() {
    status=$?
    trap - EXIT
    # Neither a second signal nor a file that cannot be removed may keep the
    # lock.
    trap '' HUP INT TERM
    set +e
    rm -rf "${work}"
    if [ -n "${stage}" ] && [ "${keep_stage}" -eq 0 ]; then rm -rf "${stage}"; fi
    if [ -n "${lock}" ]; then rmdir "${lock}"; fi
    exit "${status}"
}
exit_on_signals() {
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
}
trap cleanup EXIT
exit_on_signals

if [ "${rollback}" -eq 0 ]; then
    package="${work}/package.tar.gz"
    if [ -n "${tag}" ]; then
        name="qwen-${target}.tar.gz"
        url="https://github.com/${REPO}/releases/download/${tag}"
        archive="${url}/${name}"
        printf 'downloading %s\n' "${archive}"
        fetch "${url}/SHA256SUMS" "${work}/SHA256SUMS" ||
            fail "download failed: ${url}/SHA256SUMS"
        sha256=$(awk -v n="${name}" '$2 == n || $2 == "*" n { print $1 }' "${work}/SHA256SUMS")
        matches "${sha256}" '^[0-9a-fA-F]{64}$' ||
            fail "SHA256SUMS of ${tag} does not list ${name} exactly once"
        fetch "${archive}" "${package}" || fail "download failed: ${archive}"
    else
        # A copy, so that what is checked is what gets installed.
        cp -- "${archive}" "${package}" || fail "cannot read ${archive}"
    fi
    actual=$(sha256_of "${package}")
    wanted=$(printf '%s' "${sha256}" | tr 'A-F' 'a-f')
    [ "${actual}" = "${wanted}" ] ||
        fail "SHA256 mismatch for ${archive}: expected ${wanted}, got ${actual:-none}"

    tar -tzf "${package}" >"${work}/entries" || fail "cannot read ${archive}"
    [ "$(LC_ALL=C sort "${work}/entries")" = "$(printf '%s\n' LICENSE THIRD_PARTY_NOTICES.txt qwen)" ] ||
        fail "unexpected contents in ${archive}"
    tar -tvzf "${package}" | awk 'substr($0, 1, 1) != "-" { exit 1 }' ||
        fail "${archive} contains something other than regular files"
fi

mkdir -p -- "${dir}"
# With CDPATH set, cd may go elsewhere and prints where.
dir=$(CDPATH='' cd -- "${dir}" && pwd)
# A signal between the two would leave a lock that cleanup does not know of.
trap '' HUP INT TERM
if ! mkdir "${dir}/.lock" 2>/dev/null; then
    [ -d "${dir}/.lock" ] || fail "cannot write to ${dir}"
    fail "another installation is running in ${dir}; if none is, remove ${dir}/.lock"
fi
lock="${dir}/.lock"
exit_on_signals
is_version() {
    [ ! -L "$1" ] &&
        [ -f "$1/qwen" ] && [ ! -L "$1/qwen" ] &&
        [ -f "$1/LICENSE" ] && [ ! -L "$1/LICENSE" ] &&
        [ -f "$1/THIRD_PARTY_NOTICES.txt" ] && [ ! -L "$1/THIRD_PARTY_NOTICES.txt" ]
}
for slot in current previous; do
    if [ -e "${dir}/${slot}" ] || [ -L "${dir}/${slot}" ]; then
        is_version "${dir}/${slot}" ||
            fail "${dir}/${slot} was not created by this script; choose another --dir"
    fi
done
# What a killed run left behind. It may hold the only copy of `previous`.
undone_install=""
for stale in "${dir}"/.qwen-next-stage.*; do
    [ ! -L "${stale}" ] && [ -f "${stale}/.created-by-install-qwen-next" ] || continue
    # The version to activate is still there, `incoming` for an upgrade and
    # `previous` for a rollback: undo the moves that were made, so that
    # repeating the command does what it was meant to do.
    if [ -e "${stale}/incoming" ]; then undone_install=1; fi
    if [ -e "${stale}/incoming" ] || is_version "${stale}/previous"; then
        if [ -e "${dir}/previous" ] && [ ! -e "${dir}/current" ]; then
            mv "${dir}/previous" "${dir}/current" || fail "cannot move ${dir}/previous"
        fi
    fi
    if is_version "${stale}/previous" && [ ! -e "${dir}/previous" ]; then
        mv "${stale}/previous" "${dir}/previous" || fail "cannot move ${stale}/previous"
    fi
    rm -rf "${stale}"
done
# After an upgrade that was killed, this is what --rollback is for.
if [ "${rollback}" -eq 1 ] && [ -n "${undone_install}" ] && [ -d "${dir}/current" ]; then
    printf 'undid an upgrade that was interrupted; run: %s\n' "${dir}/current/qwen"
    exit 0
fi
stage=$(mktemp -d "${dir}/.qwen-next-stage.XXXXXX")
# Only a directory with this file is removed by a later run.
: >"${stage}/.created-by-install-qwen-next"
incoming="${stage}/incoming"

if [ "${rollback}" -eq 1 ]; then
    [ -d "${dir}/previous" ] || fail "there is no previous version in ${dir}"
    incoming="${stage}/previous"
    check_version "${dir}/previous/qwen" "" ||
        fail "the previous version does not run; nothing was changed"
else
    mkdir "${incoming}"
    # -o: as root, tar would give the files to the user id of the build machine.
    tar -xzof "${package}" -C "${incoming}" || fail "cannot extract ${archive}"
    check_version "${incoming}/qwen" "${expected_version}" ||
        fail "the new version does not run; nothing was changed"
fi
expected_version="${version}"

# The installed version moves to `previous` before the new one takes its place,
# so after a crash in between, --rollback brings it back.
trap '' HUP INT TERM
restore() {
    keep_stage=1
    if [ -n "${activated}" ]; then
        mv "${dir}/current" "${incoming}" || fail "$1; could not undo it, see ${dir}"
    fi
    if [ -n "${had_current}" ]; then
        mv "${dir}/previous" "${dir}/current" || fail "$1; could not undo it, see ${dir}"
    fi
    if [ -d "${stage}/previous" ]; then
        mv "${stage}/previous" "${dir}/previous" || fail "$1; could not undo it, see ${stage}"
    fi
    keep_stage=0
    fail "$1; everything was put back"
}

had_current=""
activated=""
# Without an installed version, an install leaves the one before it in place.
if [ -d "${dir}/previous" ] && { [ "${rollback}" -eq 1 ] || [ -d "${dir}/current" ]; }; then
    mv "${dir}/previous" "${stage}/previous" || fail "cannot move ${dir}/previous"
fi
if [ -d "${dir}/current" ]; then
    mv "${dir}/current" "${dir}/previous" || restore "cannot move ${dir}/current"
    had_current=1
fi
mv "${incoming}" "${dir}/current" || restore "cannot activate ${expected_version}"
activated=1
check_version "${dir}/current/qwen" "${expected_version}" ||
    restore "${expected_version} does not run from ${dir}/current"

printf 'installed %s; run: %s\n' "${expected_version}" "${dir}/current/qwen"
if [ -d "${dir}/previous" ]; then
    printf 'the version before it is in %s; --rollback brings it back\n' "${dir}/previous"
fi
