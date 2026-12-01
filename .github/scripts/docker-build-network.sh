#!/usr/bin/env bash
# shellcheck shell=bash
# Sourced by run-e2e-tests.sh and run-release-docker-integration.sh.
# Forwards build-time npm/corepack registry mirrors and container-reachable
# HTTP(S) proxy settings into `BUILD_SANDBOX_FLAGS` so `docker build` does not
# lose host runner network configuration on mainland ECS hosts.
#
# Why both mirror and proxy:
# - Runner-configured domestic npm mirrors (e.g. registry.npmmirror.com) carry
#   the bulk of the ~2,100 cold packages over domestic CDN with zero proxy
#   egress load, while Dockerfile falls back to the default registry if a mirror
#   fails (e.g. sync lag on a freshly published package).
# - Container-reachable HTTP(S)_PROXY covers non-mirror fetches (nodejs.org
#   headers for node-gyp, registry.npmjs.org attestation/fallback paths) using
#   Docker's predefined build-time ARGs, which never persist into the runtime
#   image ENV or `docker history`.

_docker_build_lowercase() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

_docker_build_is_loopback_host() {
  local host
  host="$(_docker_build_lowercase "$1")"
  # Reject integer-form or leading-zero octal IPv4 literals (e.g. 2130706433 or
  # 0177.0.0.1) that resolvers can interpret as 127.0.0.1.
  local digits_re='^[0-9]+$'
  local ipv4_like_re='^[0-9.]+$'
  if [[ "${host}" =~ ${digits_re} ]]; then
    return 0
  fi
  if [[ "${host}" =~ ${ipv4_like_re} ]]; then
    case ".${host}" in
      *.0[0-9]*)
        return 0
        ;;
      *) ;;
    esac
  fi
  case "${host}" in
    localhost | localhost. | *.localhost | *.localhost. | 127.* | 0.0.0.0 | ::1 | 0:0:0:0:0:0:0:1 | ::)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Extract a validated, lowercase host from an http(s) URL without userinfo or
# shell/glob metacharacters. Mode "proxy" forbids paths; mode "registry" allows
# a safe URL path prefix.
_docker_build_extract_url_host() {
  local mode="$1"
  local url="$2"
  local url_re authority host port port_re host_re

  if [[ "${mode}" == 'proxy' ]]; then
    url_re='^https?://[A-Za-z0-9._:-]+/?$'
  else
    url_re='^https?://[A-Za-z0-9._:-]+(/[A-Za-z0-9._/-]*)?$'
  fi
  if [[ ! "${url}" =~ ${url_re} ]]; then
    return 1
  fi

  authority="${url#http://}"
  if [[ "${authority}" == "${url}" ]]; then
    authority="${url#https://}"
  fi
  authority="${authority%%/*}"
  if [[ -z "${authority}" ]]; then
    return 1
  fi

  if [[ "${authority}" == *:*:* ]]; then
    # Multiple colons without brackets cannot be a valid host:port literal.
    return 1
  fi

  host="${authority%%:*}"
  if [[ "${authority}" == *:* ]]; then
    port="${authority#*:}"
    port_re='^[0-9]{1,5}$'
    if [[ ! "${port}" =~ ${port_re} ]] || ((10#${port} < 1 || 10#${port} > 65535)); then
      return 1
    fi
  fi

  host_re='^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'
  if [[ ! "${host}" =~ ${host_re} ]]; then
    return 1
  fi

  _docker_build_lowercase "${host}"
}

_docker_build_is_default_npm_registry() {
  local url="$1"
  local host rest
  host="$(_docker_build_extract_url_host registry "${url}")" || return 1
  if [[ "${host}" != 'registry.npmjs.org' ]]; then
    return 1
  fi
  rest="${url#http://}"
  if [[ "${rest}" == "${url}" ]]; then
    rest="${url#https://}"
  fi
  if [[ "${rest}" == */* ]]; then
    rest="/${rest#*/}"
  else
    rest=''
  fi
  while [[ "${rest}" == */ ]]; do
    rest="${rest%/}"
  done
  [[ -z "${rest}" ]]
}

_docker_build_select_registry_url() {
  local candidate host
  for candidate in "$@"; do
    [[ -z "${candidate}" ]] && continue
    host="$(_docker_build_extract_url_host registry "${candidate}")" || continue
    if _docker_build_is_loopback_host "${host}"; then
      continue
    fi
    if _docker_build_is_default_npm_registry "${candidate}"; then
      return 0
    fi
    printf '%s' "${candidate}"
    return 0
  done
}

_docker_build_select_proxy_url() {
  local candidate clean host
  for candidate in "$@"; do
    [[ -z "${candidate}" ]] && continue
    host="$(_docker_build_extract_url_host proxy "${candidate}")" || continue
    if _docker_build_is_loopback_host "${host}"; then
      continue
    fi
    clean="${candidate%/}"
    printf '%s' "${clean}"
    return 0
  done
}

_docker_build_extract_apt_mirror_host() {
  local raw="${APT_MIRROR:-}"
  local token value host
  local -a tokens=()
  if [[ -z "${raw}" && -n "${BUILD_SANDBOX_FLAGS:-}" ]]; then
    local prev=''
    IFS=' ' read -r -a tokens <<< "${BUILD_SANDBOX_FLAGS}"
    for token in "${tokens[@]+"${tokens[@]}"}"; do
      if [[ "${prev}" == '--build-arg' && "${token}" == APT_MIRROR=* ]]; then
        raw="${token#APT_MIRROR=}"
      fi
      prev="${token}"
    done
  fi
  [[ -z "${raw}" ]] && return 0
  value="${raw#http://}"
  value="${value#https://}"
  value="${value%%/*}"
  host="${value%%:*}"
  if [[ "${host}" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
    _docker_build_lowercase "${host}"
  fi
}

_docker_build_normalize_no_proxy() {
  local raw_csv="$1"
  shift
  local merged="localhost,127.0.0.1,::1"
  if [[ -n "${raw_csv}" ]]; then
    merged="${merged},${raw_csv}"
  fi
  local extra
  for extra in "$@"; do
    if [[ -n "${extra}" ]]; then
      merged="${merged},${extra}"
    fi
  done

  local item_re='^[A-Za-z0-9._:/-]+$'
  local out=''
  local raw_item item
  local -a raw_items=()
  # Use `read -r -a` instead of unquoted word-splitting so entries like `*` or
  # `*.aliyuncs.com` never trigger pathname expansion (globbing).
  IFS=',' read -r -a raw_items <<< "${merged}"
  for raw_item in "${raw_items[@]+"${raw_items[@]}"}"; do
    # Strip surrounding whitespace.
    item="${raw_item#"${raw_item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    [[ -z "${item}" ]] && continue
    # Normalize `*.domain` to `.domain` (RFC/curl/undici standard; avoids bash glob `*`).
    if [[ "${item}" == \*.* ]]; then
      item="${item#\*}"
    fi
    # Normalize bracketed IPv6 literals like `[::1]` to `::1` (avoids bash glob `[]`).
    if [[ "${item}" == \[*\] ]]; then
      item="${item#\[}"
      item="${item%\]}"
    fi
    if [[ ! "${item}" =~ ${item_re} ]]; then
      continue
    fi
    item="$(_docker_build_lowercase "${item}")"
    case ",${out}," in
      *",${item},"*) ;;
      *)
        if [[ -z "${out}" ]]; then
          out="${item}"
        else
          out="${out},${item}"
        fi
        ;;
    esac
  done
  printf '%s' "${out}"
}

_docker_build_append_flag() {
  local flag="$1"
  if [[ -n "${BUILD_SANDBOX_FLAGS:-}" ]]; then
    BUILD_SANDBOX_FLAGS="${BUILD_SANDBOX_FLAGS} ${flag}"
  else
    BUILD_SANDBOX_FLAGS="${flag}"
  fi
}

apply_docker_build_network() {
  local npm_registry corepack_registry
  local npm_host='' corepack_host='' apt_host=''
  local http_proxy_url https_proxy_url
  local raw_no_proxy merged_no_proxy
  local -a extra_no_proxy=()

  npm_registry="$(_docker_build_select_registry_url "${NPM_CONFIG_REGISTRY:-}" "${npm_config_registry:-}")"
  if [[ -n "${COREPACK_NPM_REGISTRY:-}" ]]; then
    corepack_registry="$(_docker_build_select_registry_url "${COREPACK_NPM_REGISTRY}")"
  else
    corepack_registry="${npm_registry}"
  fi

  if [[ -n "${npm_registry}" ]]; then
    _docker_build_append_flag "--build-arg NPM_CONFIG_REGISTRY=${npm_registry}"
    npm_host="$(_docker_build_extract_url_host registry "${npm_registry}")" || npm_host=''
    echo "npm build registry: ${npm_registry} (configured by runner; falls back to default)"
  fi
  if [[ -n "${corepack_registry}" ]]; then
    _docker_build_append_flag "--build-arg COREPACK_NPM_REGISTRY=${corepack_registry}"
    corepack_host="$(_docker_build_extract_url_host registry "${corepack_registry}")" || corepack_host=''
    if [[ "${corepack_registry}" != "${npm_registry}" ]]; then
      echo "corepack build registry: ${corepack_registry} (configured by runner; falls back to default)"
    fi
  fi

  http_proxy_url="$(_docker_build_select_proxy_url "${HTTP_PROXY:-}" "${http_proxy:-}")"
  https_proxy_url="$(_docker_build_select_proxy_url "${HTTPS_PROXY:-}" "${https_proxy:-}")"

  if [[ -n "${http_proxy_url}" || -n "${https_proxy_url}" ]]; then
    apt_host="$(_docker_build_extract_apt_mirror_host)"
    if [[ -n "${apt_host}" ]]; then
      extra_no_proxy+=("${apt_host}")
    fi
    if [[ "${npm_host}" == 'registry.npmmirror.com' || "${corepack_host}" == 'registry.npmmirror.com' ]]; then
      # registry.npmmirror.com 302-redirects tarballs to cdn.npmmirror.com; keep
      # the entire npmmirror.com suffix direct so bulk package downloads never
      # traverse the egress proxy.
      extra_no_proxy+=('registry.npmmirror.com' '.npmmirror.com')
    fi

    raw_no_proxy="${NO_PROXY:-}"
    if [[ -n "${no_proxy:-}" ]]; then
      if [[ -n "${raw_no_proxy}" ]]; then
        raw_no_proxy="${raw_no_proxy},${no_proxy}"
      else
        raw_no_proxy="${no_proxy}"
      fi
    fi
    merged_no_proxy="$(_docker_build_normalize_no_proxy "${raw_no_proxy}" "${extra_no_proxy[@]+"${extra_no_proxy[@]}"}")"

    if [[ -n "${http_proxy_url}" ]]; then
      _docker_build_append_flag "--build-arg HTTP_PROXY=${http_proxy_url}"
      _docker_build_append_flag "--build-arg http_proxy=${http_proxy_url}"
    fi
    if [[ -n "${https_proxy_url}" ]]; then
      _docker_build_append_flag "--build-arg HTTPS_PROXY=${https_proxy_url}"
      _docker_build_append_flag "--build-arg https_proxy=${https_proxy_url}"
    fi
    if [[ -n "${merged_no_proxy}" ]]; then
      _docker_build_append_flag "--build-arg NO_PROXY=${merged_no_proxy}"
      _docker_build_append_flag "--build-arg no_proxy=${merged_no_proxy}"
    fi
    echo "docker build proxy: http=${http_proxy_url:-unset} https=${https_proxy_url:-unset} no_proxy=${merged_no_proxy}"
  elif [[ -n "${HTTP_PROXY:-}${http_proxy:-}${HTTPS_PROXY:-}${https_proxy:-}" ]]; then
    echo "docker build proxy: skipped host proxy (loopback or unsupported URL)"
  fi

  if [[ -n "${BUILD_SANDBOX_FLAGS:-}" ]]; then
    export BUILD_SANDBOX_FLAGS
  fi
}
