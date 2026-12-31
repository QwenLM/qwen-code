#!/usr/bin/env sh
# Install an opt-in Bun AOT preview archive into a separate prefix.
# Does not touch PATH, shell profiles, ~/.qwen, or an existing Node/npm
# installation. Run with --rollback to restore the previous AOT preview build,
# or remove qwen-code (and qwen-code.previous) inside the install directory
# and keep using your existing `qwen` command.
#
# Usage:
#   install-bun-aot-preview.sh [--tag bun-aot-preview-v0.35.0] [--target TARGET] [--dir DIR]
#   install-bun-aot-preview.sh --archive FILE [--sha256 HEX] [--target TARGET] [--dir DIR]
#   install-bun-aot-preview.sh --rollback [--dir DIR]

set -eu

REPO="QwenLM/qwen-code"
OSS_BASE="https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code"
GITHUB_BASE="https://github.com/${REPO}/releases/download"
GITHUB_RELEASES_API_URL="https://api.github.com/repos/${REPO}/releases?per_page=100"
AOT_FEED_MAX_PAGES=3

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
  --tag TAG        Release tag, e.g. bun-aot-preview-v0.35.0 or
                   v0.35.0-preview.0. When omitted (without --archive or
                   --rollback), resolves the latest published
                   bun-aot-preview-v* release for this platform.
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
            # An empty value must fail closed rather than falling through to
            # automatic latest-tag resolution.
            [ $# -ge 2 ] && [ -n "$2" ] || fail "--tag requires a value"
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

tag_shape="--tag must look like bun-aot-preview-v0.35.0 or v0.35.0-preview.0"
matches() { printf '%s' "$1" | grep -qE -- "$2"; }

# Contract shared with .github/workflows/bun-aot-preview-release.yml: a tag is
# bun-aot-preview-v<version>[-r<revision>], and <version> never ends in
# -r<digits> because that suffix is reserved for the revision. Without the
# reservation one tag would have two readings.
expected_version=""
validate_tag() {
    check_tag="$1"
    case "${check_tag}" in
        *[!0-9A-Za-z.-]* | *..*)
            fail "${tag_shape}"
            ;;
        bun-aot-preview-v*)
            expected_version="${check_tag#bun-aot-preview-v}"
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
            expected_version="${check_tag#v}"
            ;;
        *)
            fail "${tag_shape}"
            ;;
    esac
}

if [ -n "${tag}" ]; then
    validate_tag "${tag}"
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

fetch_api_page() {
    api_url="$1"
    out_body="$2"
    out_headers="$3"
    rm -f "${out_body}" "${out_headers}"
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --proto '=https' --max-redirs 5 --connect-timeout 15 --max-time 30 \
            -H 'Accept: application/vnd.github+json' \
            -H 'User-Agent: qwen-code' \
            -H 'X-GitHub-Api-Version: 2022-11-28' \
            -D "${out_headers}" "${api_url}" -o "${out_body}"
    elif command -v wget >/dev/null 2>&1; then
        wget -q --timeout=30 --max-redirect=5 \
            --header='Accept: application/vnd.github+json' \
            --header='User-Agent: qwen-code' \
            --header='X-GitHub-Api-Version: 2022-11-28' \
            -S "${api_url}" -O "${out_body}" 2>"${out_headers}"
    else
        fail "neither curl nor wget is available"
    fi
}

extract_next_api_page_url() {
    hdr_file="$1"
    [ -f "${hdr_file}" ] || return 0
    link_line=$(LC_ALL=C awk '
        {
            sub(/\r$/, "")
            line = $0
            if (line ~ /^[[:space:]]*HTTP\/[0-9]/) {
                last = ""
                next
            }
            if (tolower(line) ~ /^[[:space:]]*link:[[:space:]]*/) {
                sub(/^[[:space:]]*[Ll][Ii][Nn][Kk]:[[:space:]]*/, "", line)
                last = line
            }
        }
        END {
            if (last != "") print last
        }
    ' "${hdr_file}")
    [ -n "${link_line}" ] || return 0
    next_url=$(printf '%s\n' "${link_line}" | LC_ALL=C awk '
        {
            n = split($0, parts, ",")
            for (k = 1; k <= n; k++) {
                p = parts[k]
                if (match(p, /<[^>]+>[[:space:]]*;/)) {
                    url = substr(p, RSTART + 1, RLENGTH - 1)
                    sub(/>[[:space:]]*;$/, "", url)
                    params = substr(p, RSTART + RLENGTH)
                    m = split(params, ps, ";")
                    for (j = 1; j <= m; j++) {
                        pr = ps[j]
                        gsub(/^[[:space:]]+|[[:space:]]+$/, "", pr)
                        if (tolower(pr) ~ /^rel="?next"?$/) {
                            print url
                            exit 0
                        }
                    }
                }
            }
        }
    ')
    case "${next_url}" in
        "" | *@* | *[[:space:]]* | *\"* | *\<* | *\>*)
            return 0
            ;;
    esac
    if matches "${next_url}" '^https://api\.github\.com(/repos/'"${REPO}"'/releases|/repositories/[0-9]+/releases)(\?[0-9A-Za-z._~%!$&()*+;=:/-]*)?$'; then
        printf '%s' "${next_url}"
    fi
}

extract_aot_release_candidates() {
    json_file="$1"
    req_archive="$2"
    LC_ALL=C awk -v target_archive="${req_archive}" '
        function clear_non_scalar_field() {
            if (depth == 2 && stack[1] == "[" && stack[2] == "{" && expect_key[2] == 0) {
                if (cur_key[2] == "tag_name") rel_tag = ""
                else if (cur_key[2] == "draft") rel_draft = ""
            } else if (depth == 4 && in_assets && stack[3] == "[" && stack[4] == "{" && expect_key[4] == 0) {
                if (cur_key[4] == "name") asset_name = ""
                else if (cur_key[4] == "state") {
                    has_asset_state = 1
                    asset_state = "invalid"
                }
            }
        }
        function ends_in_escape(text) {
            if (match(text, /\\+$/) == 0) return 0
            return RLENGTH % 2
        }
        BEGIN {
            depth = 0
            root_seen = 0
            root_is_array = 0
            in_assets = 0
            err = 0
        }
        {
            # Split on the quote delimiter so string values are stepped over whole
            # instead of one character at a time: substr() re-measures its source
            # string on every call, which makes a per-character scan of a
            # multi-megabyte release feed quadratic on the awk shipped with macOS.
            nseg = split($0, seg, "\"")
            s = 1
            while (s <= nseg) {
                line = seg[s]
                n = length(line)
                i = 1
                while (i <= n) {
                    c = substr(line, i, 1)
                    if (c == " " || c == "\t" || c == "\r" || c == "\n") {
                        i++
                        continue
                    }
                    if (depth == 0 && root_seen) {
                        err = 1
                        exit 2
                    }
                    if (c == "{") {
                        if (!root_seen) root_seen = 1
                        clear_non_scalar_field()
                        depth++
                        stack[depth] = "{"
                        expect_key[depth] = 1
                        cur_key[depth] = ""
                        if (depth == 2 && stack[1] == "[") {
                            rel_tag = ""
                            rel_draft = ""
                            has_archive = 0
                            has_sums = 0
                        } else if (depth == 4 && in_assets && stack[3] == "[") {
                            asset_name = ""
                            asset_state = ""
                            has_asset_state = 0
                        }
                        i++
                        continue
                    }
                    if (c == "}") {
                        if (depth <= 0 || stack[depth] != "{") {
                            err = 1
                            exit 2
                        }
                        if (depth == 4 && in_assets && stack[3] == "[") {
                            if (!has_asset_state || asset_state == "uploaded") {
                                if (asset_name == target_archive) has_archive = 1
                                if (asset_name == "SHA256SUMS") has_sums = 1
                            }
                        } else if (depth == 2 && stack[1] == "[") {
                            if (rel_draft != "true" && has_archive && has_sums && rel_tag != "") {
                                print rel_tag
                            }
                        }
                        depth--
                        if (depth > 0 && stack[depth] == "{") cur_key[depth] = ""
                        i++
                        continue
                    }
                    if (c == "[") {
                        if (!root_seen) {
                            root_seen = 1
                            root_is_array = 1
                        }
                        if (depth == 2 && stack[1] == "[" && stack[2] == "{" && expect_key[2] == 0 && cur_key[2] == "assets") {
                            in_assets = 1
                        } else {
                            clear_non_scalar_field()
                        }
                        depth++
                        stack[depth] = "["
                        expect_key[depth] = 0
                        cur_key[depth] = ""
                        i++
                        continue
                    }
                    if (c == "]") {
                        if (depth <= 0 || stack[depth] != "[") {
                            err = 1
                            exit 2
                        }
                        if (depth == 3 && in_assets) in_assets = 0
                        depth--
                        if (depth > 0 && stack[depth] == "{") cur_key[depth] = ""
                        i++
                        continue
                    }
                    if (c == ":") {
                        if (depth > 0 && stack[depth] == "{") expect_key[depth] = 0
                        i++
                        continue
                    }
                    if (c == ",") {
                        if (depth > 0 && stack[depth] == "{") {
                            expect_key[depth] = 1
                            cur_key[depth] = ""
                        }
                        i++
                        continue
                    }
                    if (!root_seen) {
                        err = 1
                        exit 2
                    }
                    tok = ""
                    while (i <= n) {
                        ch = substr(line, i, 1)
                        if (ch == " " || ch == "\t" || ch == "\r" || ch == "\n" || ch == "," || ch == "}" || ch == "]" || ch == ":") break
                        tok = tok ch
                        i++
                    }
                    if (depth == 2 && stack[1] == "[" && stack[2] == "{" && expect_key[2] == 0) {
                        if (cur_key[2] == "draft") rel_draft = tok
                        else if (cur_key[2] == "tag_name") rel_tag = ""
                    } else if (depth == 4 && in_assets && stack[3] == "[" && stack[4] == "{" && expect_key[4] == 0) {
                        if (cur_key[4] == "name") asset_name = ""
                        else if (cur_key[4] == "state") {
                            has_asset_state = 1
                            asset_state = tok
                        }
                    }
                    if (depth > 0 && stack[depth] == "{") cur_key[depth] = ""
                }
                s++
                if (s > nseg) break
                if (depth == 0) {
                    err = 1
                    exit 2
                }
                e = s
                while (e <= nseg && ends_in_escape(seg[e])) e++
                if (e >= nseg) {
                    err = 1
                    exit 2
                }
                need = 0
                if (depth == 2 && stack[1] == "[" && stack[2] == "{") {
                    if (expect_key[2] == 1 || cur_key[2] == "tag_name") need = 1
                } else if (depth == 4 && in_assets && stack[3] == "[" && stack[4] == "{") {
                    if (expect_key[4] == 1 || cur_key[4] == "name" || cur_key[4] == "state") need = 1
                }
                val = ""
                had_esc = 0
                if (need) {
                    k = s
                    while (k <= e) {
                        if (index(seg[k], "\\") > 0) had_esc = 1
                        val = val seg[k]
                        if (k < e) val = val "\""
                        k++
                    }
                }
                if (depth > 0 && stack[depth] == "{") {
                    if (expect_key[depth] == 1) {
                        cur_key[depth] = (need && !had_esc) ? val : ""
                    } else {
                        if (depth == 2 && stack[1] == "[") {
                            if (cur_key[2] == "tag_name") rel_tag = had_esc ? "" : val
                            else if (cur_key[2] == "draft") rel_draft = ""
                        } else if (depth == 4 && in_assets && stack[3] == "[") {
                            if (cur_key[4] == "name") asset_name = had_esc ? "" : val
                            else if (cur_key[4] == "state") {
                                has_asset_state = 1
                                asset_state = had_esc ? "" : val
                            }
                        }
                        cur_key[depth] = ""
                    }
                }
                s = e + 1
            }
        }
        END {
            if (err || !root_is_array || depth != 0) exit 2
        }
    ' "${json_file}"
}

select_latest_aot_tag() {
    candidates_file="$1"
    LC_ALL=C awk '
        function parse_tag(raw, out,    rest, rev_str, ver, dash, core, pre, cparts, pparts, np, k) {
            if (raw !~ /^bun-aot-preview-v/) return 0
            if (raw ~ /[^0-9A-Za-z.-]/ || raw ~ /\.\./) return 0
            rest = substr(raw, 18)
            rev_str = "0"
            ver = rest
            if (match(rest, /-r[1-9][0-9]*$/)) {
                rev_str = substr(rest, RSTART + 2)
                ver = substr(rest, 1, RSTART - 1)
            }
            if (ver ~ /-r[0-9]*$/) return 0
            dash = index(ver, "-")
            if (dash > 0) {
                core = substr(ver, 1, dash - 1)
                pre = substr(ver, dash + 1)
                if (pre == "") return 0
                np = split(pre, pparts, ".")
                for (k = 1; k <= np; k++) {
                    if (pparts[k] !~ /^[0-9A-Za-z-]+$/) return 0
                    if (pparts[k] ~ /^[0-9]+$/ && pparts[k] !~ /^(0|[1-9][0-9]*)$/) return 0
                }
            } else {
                core = ver
                pre = ""
            }
            if (core !~ /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/) return 0
            split(core, cparts, ".")
            out["tag"] = raw
            out["maj"] = cparts[1] + 0
            out["min"] = cparts[2] + 0
            out["pat"] = cparts[3] + 0
            out["pre"] = pre
            out["rev"] = rev_str + 0
            return 1
        }
        function cmp_pre(a, b,    pa, pb, na, nb, limit, k, a_num, b_num) {
            if (a == "" && b == "") return 0
            if (a == "") return 1
            if (b == "") return -1
            na = split(a, pa, ".")
            nb = split(b, pb, ".")
            limit = (na < nb) ? na : nb
            for (k = 1; k <= limit; k++) {
                if (pa[k] == pb[k]) continue
                a_num = (pa[k] ~ /^[0-9]+$/)
                b_num = (pb[k] ~ /^[0-9]+$/)
                if (a_num && b_num) return (pa[k] + 0 > pb[k] + 0) ? 1 : -1
                if (a_num && !b_num) return -1
                if (!a_num && b_num) return 1
                return (pa[k] > pb[k]) ? 1 : -1
            }
            if (na != nb) return (na > nb) ? 1 : -1
            return 0
        }
        function cmp_tags(a, b,    pc) {
            if (a["maj"] != b["maj"]) return (a["maj"] > b["maj"]) ? 1 : -1
            if (a["min"] != b["min"]) return (a["min"] > b["min"]) ? 1 : -1
            if (a["pat"] != b["pat"]) return (a["pat"] > b["pat"]) ? 1 : -1
            pc = cmp_pre(a["pre"], b["pre"])
            if (pc != 0) return pc
            if (a["rev"] != b["rev"]) return (a["rev"] > b["rev"]) ? 1 : -1
            return 0
        }
        {
            if (!parse_tag($0, cur)) next
            if (!has_best || cmp_tags(cur, best) > 0) {
                best["tag"] = cur["tag"]
                best["maj"] = cur["maj"]
                best["min"] = cur["min"]
                best["pat"] = cur["pat"]
                best["pre"] = cur["pre"]
                best["rev"] = cur["rev"]
                has_best = 1
            }
        }
        END {
            if (has_best) print best["tag"]
        }
    ' "${candidates_file}"
}

resolve_latest_aot_tag() {
    api_url="${GITHUB_RELEASES_API_URL}"
    page=0
    : > "${work}/aot-candidates"
    while [ "${page}" -lt "${AOT_FEED_MAX_PAGES}" ] && [ -n "${api_url}" ]; do
        page=$((page + 1))
        fetch_api_page "${api_url}" "${work}/releases-page.json" "${work}/releases-page.headers" ||
            fail "failed to query latest Bun AOT preview release from ${api_url}; pass --tag <tag> explicitly (e.g. --tag bun-aot-preview-v0.35.0)"
        extract_aot_release_candidates "${work}/releases-page.json" "${archive_name}" >> "${work}/aot-candidates" ||
            fail "invalid GitHub releases response from ${api_url}; pass --tag <tag> explicitly"
        api_url=$(extract_next_api_page_url "${work}/releases-page.headers")
    done
    resolved_tag=$(select_latest_aot_tag "${work}/aot-candidates")
    [ -n "${resolved_tag}" ] ||
        fail "no published Bun AOT preview release found for ${target} (checked ${page} GitHub Releases page(s)); pass --tag <tag> explicitly"
    case "${resolved_tag}" in
        bun-aot-preview-v*) ;;
        *) fail "resolved unexpected release tag: ${resolved_tag}" ;;
    esac
    tag="${resolved_tag}"
    validate_tag "${tag}"
    printf 'resolved: %s\n' "${tag}"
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
    if [ -z "${tag}" ]; then
        resolve_latest_aot_tag
    fi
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
