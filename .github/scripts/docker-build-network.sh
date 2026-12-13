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
#   fails with a registry/network fetch error.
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
  local ipv6_zero_re='^[0:]+$'
  local ipv6_loop_re='^[0:]+:0*1$'
  if [[ "${host}" == *:* ]]; then
    if [[ "${host}" =~ ${ipv6_zero_re} || "${host}" =~ ${ipv6_loop_re} ]]; then
      return 0
    fi
  fi
  case "${host}" in
    localhost | localhost. | *.localhost | *.localhost. | 127.* | 0.0.0.0 | ::ffff:127.* | ::ffff:0.0.0.0 | ::ffff:7f*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Validate and normalize an http(s) URL (case-insensitive scheme; scheme-less
# host[:port] accepted for mode "proxy" and normalized to http://). Rejects
# userinfo (`@`) and shell/glob metacharacters outside bracketed IPv6 literals.
# Sets `_DOCKER_BUILD_PARSED_URL`, `_DOCKER_BUILD_PARSED_HOST`, and on failure
# `_DOCKER_BUILD_REJECT_REASON` (`userinfo` or `unsupported`).
_docker_build_parse_url() {
  local mode="$1"
  local raw="$2"
  local normalized scheme rest authority host port after_bracket
  local url_re port_re host_re ipv6_re

  _DOCKER_BUILD_PARSED_URL=''
  _DOCKER_BUILD_PARSED_HOST=''
  _DOCKER_BUILD_REJECT_REASON=''

  if [[ "${raw}" == *@* ]]; then
    _DOCKER_BUILD_REJECT_REASON='userinfo'
    return 1
  fi

  if [[ "${raw}" == *://* ]]; then
    scheme="$(_docker_build_lowercase "${raw%%://*}")"
    rest="${raw#*://}"
    if [[ "${scheme}" != 'http' && "${scheme}" != 'https' ]]; then
      _DOCKER_BUILD_REJECT_REASON='unsupported'
      return 1
    fi
    normalized="${scheme}://${rest}"
  elif [[ "${mode}" == 'proxy' ]]; then
    normalized="http://${raw}"
  else
    _DOCKER_BUILD_REJECT_REASON='unsupported'
    return 1
  fi

  if [[ "${mode}" == 'proxy' ]]; then
    url_re='^https?://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?/?$'
  else
    url_re='^https?://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?(/[A-Za-z0-9._/-]*)?$'
  fi
  if [[ ! "${normalized}" =~ ${url_re} ]]; then
    _DOCKER_BUILD_REJECT_REASON='unsupported'
    return 1
  fi

  rest="${normalized#*://}"
  authority="${rest%%/*}"
  if [[ -z "${authority}" ]]; then
    _DOCKER_BUILD_REJECT_REASON='unsupported'
    return 1
  fi

  port=''
  if [[ "${authority}" == \[* ]]; then
    host="${authority#\[}"
    host="${host%%\]*}"
    after_bracket="${authority#*\]}"
    ipv6_re='^[0-9A-Fa-f:.]+$'
    if [[ -z "${host}" || "${host}" != *:* || ! "${host}" =~ ${ipv6_re} ]]; then
      _DOCKER_BUILD_REJECT_REASON='unsupported'
      return 1
    fi
    if [[ -n "${after_bracket}" ]]; then
      if [[ "${after_bracket}" != :* ]]; then
        _DOCKER_BUILD_REJECT_REASON='unsupported'
        return 1
      fi
      port="${after_bracket#:}"
    fi
  else
    if [[ "${authority}" == *:*:* ]]; then
      _DOCKER_BUILD_REJECT_REASON='unsupported'
      return 1
    fi
    host="${authority%%:*}"
    if [[ "${authority}" == *:* ]]; then
      port="${authority#*:}"
    fi
    host_re='^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$'
    if [[ ! "${host}" =~ ${host_re} ]]; then
      _DOCKER_BUILD_REJECT_REASON='unsupported'
      return 1
    fi
  fi

  if [[ -n "${port}" ]]; then
    port_re='^[0-9]{1,5}$'
    if [[ ! "${port}" =~ ${port_re} ]] || ((10#${port} < 1 || 10#${port} > 65535)); then
      _DOCKER_BUILD_REJECT_REASON='unsupported'
      return 1
    fi
  fi

  if [[ "${mode}" == 'proxy' ]]; then
    normalized="${normalized%/}"
  fi

  _DOCKER_BUILD_PARSED_URL="${normalized}"
  _DOCKER_BUILD_PARSED_HOST="$(_docker_build_lowercase "${host}")"
  return 0
}

_docker_build_is_default_npm_registry() {
  local normalized="$1"
  local host="$2"
  local rest
  if [[ "${host}" != 'registry.npmjs.org' ]]; then
    return 1
  fi
  rest="${normalized#*://}"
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

_docker_build_record_reason() {
  local current="$1"
  local reasons="$2"
  local part
  local -a parts=()
  [[ -z "${reasons}" ]] && {
    printf '%s' "${current}"
    return 0
  }
  IFS=',' read -r -a parts <<< "${reasons}"
  for part in "${parts[@]+"${parts[@]}"}"; do
    [[ -z "${part}" ]] && continue
    case ",${current}," in
      *",${part},"*) ;;
      *)
        if [[ -z "${current}" ]]; then
          current="${part}"
        else
          current="${current},${part}"
        fi
        ;;
    esac
  done
  printf '%s' "${current}"
}

# Selects the highest-precedence usable mirror URL. An explicit higher-precedence
# default (`https://registry.npmjs.org`) intentionally stops the search so an
# operator can override a lower-case runner `.env` mirror back to the default.
# Sets `_DOCKER_BUILD_SELECTED_URL`, `_DOCKER_BUILD_SELECTED_HOST`, and
# `_DOCKER_BUILD_SKIP_REASONS`.
_docker_build_select_registry_url() {
  local candidate
  _DOCKER_BUILD_SELECTED_URL=''
  _DOCKER_BUILD_SELECTED_HOST=''
  _DOCKER_BUILD_SKIP_REASONS=''

  for candidate in "$@"; do
    [[ -z "${candidate}" ]] && continue
    if ! _docker_build_parse_url registry "${candidate}"; then
      _DOCKER_BUILD_SKIP_REASONS="$(_docker_build_record_reason "${_DOCKER_BUILD_SKIP_REASONS}" "${_DOCKER_BUILD_REJECT_REASON}")"
      continue
    fi
    if _docker_build_is_loopback_host "${_DOCKER_BUILD_PARSED_HOST}"; then
      _DOCKER_BUILD_SKIP_REASONS="$(_docker_build_record_reason "${_DOCKER_BUILD_SKIP_REASONS}" 'loopback')"
      continue
    fi
    if _docker_build_is_default_npm_registry "${_DOCKER_BUILD_PARSED_URL}" "${_DOCKER_BUILD_PARSED_HOST}"; then
      return 0
    fi
    _DOCKER_BUILD_SELECTED_URL="${_DOCKER_BUILD_PARSED_URL}"
    _DOCKER_BUILD_SELECTED_HOST="${_DOCKER_BUILD_PARSED_HOST}"
    return 0
  done
}

# Sets `_DOCKER_BUILD_SELECTED_URL`, `_DOCKER_BUILD_SELECTED_HOST`, and
# `_DOCKER_BUILD_SKIP_REASONS`.
_docker_build_select_proxy_url() {
  local candidate
  _DOCKER_BUILD_SELECTED_URL=''
  _DOCKER_BUILD_SELECTED_HOST=''
  _DOCKER_BUILD_SKIP_REASONS=''

  for candidate in "$@"; do
    [[ -z "${candidate}" ]] && continue
    if ! _docker_build_parse_url proxy "${candidate}"; then
      _DOCKER_BUILD_SKIP_REASONS="$(_docker_build_record_reason "${_DOCKER_BUILD_SKIP_REASONS}" "${_DOCKER_BUILD_REJECT_REASON}")"
      continue
    fi
    if _docker_build_is_loopback_host "${_DOCKER_BUILD_PARSED_HOST}"; then
      _DOCKER_BUILD_SKIP_REASONS="$(_docker_build_record_reason "${_DOCKER_BUILD_SKIP_REASONS}" 'loopback')"
      continue
    fi
    _DOCKER_BUILD_SELECTED_URL="${_DOCKER_BUILD_PARSED_URL}"
    _DOCKER_BUILD_SELECTED_HOST="${_DOCKER_BUILD_PARSED_HOST}"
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

_docker_build_no_proxy_has_bypass_all() {
  local raw_csv="$1"
  local raw_item item
  local -a raw_items=()
  [[ -z "${raw_csv}" ]] && return 1
  IFS=',' read -r -a raw_items <<< "${raw_csv}"
  for raw_item in "${raw_items[@]+"${raw_items[@]}"}"; do
    item="${raw_item#"${raw_item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    if [[ "${item}" == '*' ]]; then
      return 0
    fi
  done
  return 1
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
  local ipv6_host_re='^[0-9a-f:.]+$'
  local seen=''
  local out=''
  local raw_item item emitted
  local -a raw_items=()
  # Use `read -r -a` instead of unquoted word-splitting so wildcard entries such
  # as `*.aliyuncs.com` never trigger pathname expansion (globbing).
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
    # Strip brackets for validation and deduplication, then re-bracket bare IPv6
    # host literals on emit: Node's `URL.hostname` keeps IPv6 literals bracketed,
    # so npm's `@npmcli/agent` only matches bracketed IPv6 entries in NO_PROXY.
    # `_docker_build_append_build_arg` single-quotes values containing `[`/`]`.
    if [[ "${item}" == \[*\] ]]; then
      item="${item#\[}"
      item="${item%\]}"
    fi
    if [[ ! "${item}" =~ ${item_re} ]]; then
      continue
    fi
    item="$(_docker_build_lowercase "${item}")"
    if [[ "${item}" == *:*:* && "${item}" != */* && "${item}" =~ ${ipv6_host_re} ]]; then
      emitted="[${item}]"
    else
      emitted="${item}"
    fi
    case ",${seen}," in
      *",${item},"*) ;;
      *)
        if [[ -z "${seen}" ]]; then
          seen="${item}"
          out="${emitted}"
        else
          seen="${seen},${item}"
          out="${out},${emitted}"
        fi
        ;;
    esac
  done
  printf '%s' "${out}"
}

_docker_build_append_build_arg() {
  local key="$1"
  local value="$2"
  local flag
  # Bracketed IPv6 literals contain `[`/`]`, which bash would treat as a
  # character-class glob when `scripts/build_sandbox.js` interpolates
  # `BUILD_SANDBOX_FLAGS` into a shell string. Values are pre-validated to
  # contain no single quotes or whitespace.
  if [[ "${value}" == *\[* || "${value}" == *\]* ]]; then
    flag="--build-arg '${key}=${value}'"
  else
    flag="--build-arg ${key}=${value}"
  fi
  if [[ -n "${BUILD_SANDBOX_FLAGS:-}" ]]; then
    BUILD_SANDBOX_FLAGS="${BUILD_SANDBOX_FLAGS} ${flag}"
  else
    BUILD_SANDBOX_FLAGS="${flag}"
  fi
}

apply_docker_build_network() {
  local npm_registry='' corepack_registry=''
  local npm_host='' corepack_host='' apt_host=''
  local npm_skip_reasons='' corepack_skip_reasons=''
  local http_proxy_url='' https_proxy_url=''
  local http_skip_reasons='' https_skip_reasons='' proxy_skip_reasons=''
  local raw_no_proxy='' merged_no_proxy=''
  local -a extra_no_proxy=()

  _docker_build_select_registry_url "${NPM_CONFIG_REGISTRY:-}" "${npm_config_registry:-}"
  npm_registry="${_DOCKER_BUILD_SELECTED_URL}"
  npm_host="${_DOCKER_BUILD_SELECTED_HOST}"
  npm_skip_reasons="${_DOCKER_BUILD_SKIP_REASONS}"

  if [[ -n "${COREPACK_NPM_REGISTRY:-}" ]]; then
    _docker_build_select_registry_url "${COREPACK_NPM_REGISTRY}"
    corepack_registry="${_DOCKER_BUILD_SELECTED_URL}"
    corepack_host="${_DOCKER_BUILD_SELECTED_HOST}"
    corepack_skip_reasons="${_DOCKER_BUILD_SKIP_REASONS}"
  else
    corepack_registry="${npm_registry}"
    corepack_host="${npm_host}"
  fi

  if [[ -n "${npm_registry}" ]]; then
    _docker_build_append_build_arg 'NPM_CONFIG_REGISTRY' "${npm_registry}"
    echo "npm build registry: ${npm_registry} (configured by runner; falls back to default on fetch errors)"
  elif [[ -n "${npm_skip_reasons}" ]]; then
    echo "npm build registry: skipped configured registry (reason: ${npm_skip_reasons})"
  fi

  if [[ -n "${corepack_registry}" ]]; then
    _docker_build_append_build_arg 'COREPACK_NPM_REGISTRY' "${corepack_registry}"
    if [[ "${corepack_registry}" != "${npm_registry}" ]]; then
      echo "corepack build registry: ${corepack_registry} (configured by runner; falls back to default)"
    fi
  elif [[ -n "${corepack_skip_reasons}" ]]; then
    echo "corepack build registry: skipped configured registry (reason: ${corepack_skip_reasons})"
  fi

  _docker_build_select_proxy_url "${HTTP_PROXY:-}" "${http_proxy:-}"
  http_proxy_url="${_DOCKER_BUILD_SELECTED_URL}"
  http_skip_reasons="${_DOCKER_BUILD_SKIP_REASONS}"

  _docker_build_select_proxy_url "${HTTPS_PROXY:-}" "${https_proxy:-}"
  https_proxy_url="${_DOCKER_BUILD_SELECTED_URL}"
  https_skip_reasons="${_DOCKER_BUILD_SKIP_REASONS}"

  raw_no_proxy="${NO_PROXY:-}"
  if [[ -n "${no_proxy:-}" ]]; then
    if [[ -n "${raw_no_proxy}" ]]; then
      raw_no_proxy="${raw_no_proxy},${no_proxy}"
    else
      raw_no_proxy="${no_proxy}"
    fi
  fi

  if [[ -n "${http_proxy_url}" || -n "${https_proxy_url}" ]]; then
    if _docker_build_no_proxy_has_bypass_all "${raw_no_proxy}"; then
      echo "docker build proxy: skipped (host NO_PROXY declares bypass-all)"
    else
      apt_host="$(_docker_build_extract_apt_mirror_host)"
      if [[ -n "${apt_host}" ]]; then
        extra_no_proxy+=("${apt_host}")
      fi
      # Exclude any selected mirror host so bulk package downloads stay direct
      # (registry.npmjs.org is never selected here, so fallback stays proxied).
      if [[ -n "${npm_host}" ]]; then
        extra_no_proxy+=("${npm_host}")
      fi
      if [[ -n "${corepack_host}" && "${corepack_host}" != "${npm_host}" ]]; then
        extra_no_proxy+=("${corepack_host}")
      fi
      if [[ "${npm_host}" == 'registry.npmmirror.com' || "${corepack_host}" == 'registry.npmmirror.com' ]]; then
        # registry.npmmirror.com 302-redirects tarballs to cdn.npmmirror.com; keep
        # the entire npmmirror.com suffix direct so bulk package downloads never
        # traverse the egress proxy.
        extra_no_proxy+=('.npmmirror.com')
      fi

      merged_no_proxy="$(_docker_build_normalize_no_proxy "${raw_no_proxy}" "${extra_no_proxy[@]+"${extra_no_proxy[@]}"}")"

      if [[ -n "${http_proxy_url}" ]]; then
        _docker_build_append_build_arg 'HTTP_PROXY' "${http_proxy_url}"
        _docker_build_append_build_arg 'http_proxy' "${http_proxy_url}"
      fi
      if [[ -n "${https_proxy_url}" ]]; then
        _docker_build_append_build_arg 'HTTPS_PROXY' "${https_proxy_url}"
        _docker_build_append_build_arg 'https_proxy' "${https_proxy_url}"
      fi
      if [[ -n "${merged_no_proxy}" ]]; then
        _docker_build_append_build_arg 'NO_PROXY' "${merged_no_proxy}"
        _docker_build_append_build_arg 'no_proxy' "${merged_no_proxy}"
      fi
      local partial_skip=''
      if [[ -z "${http_proxy_url}" && -n "${http_skip_reasons}" ]]; then
        partial_skip="http=${http_skip_reasons}"
      fi
      if [[ -z "${https_proxy_url}" && -n "${https_skip_reasons}" ]]; then
        partial_skip="${partial_skip:+${partial_skip} }https=${https_skip_reasons}"
      fi
      if [[ -n "${partial_skip}" ]]; then
        echo "docker build proxy: http=${http_proxy_url:-unset} https=${https_proxy_url:-unset} no_proxy=${merged_no_proxy} (skipped: ${partial_skip})"
      else
        echo "docker build proxy: http=${http_proxy_url:-unset} https=${https_proxy_url:-unset} no_proxy=${merged_no_proxy}"
      fi
    fi
  elif [[ -n "${HTTP_PROXY:-}${http_proxy:-}${HTTPS_PROXY:-}${https_proxy:-}" ]]; then
    proxy_skip_reasons="$(_docker_build_record_reason "${http_skip_reasons}" "${https_skip_reasons}")"
    if [[ -n "${proxy_skip_reasons}" ]]; then
      echo "docker build proxy: skipped host proxy (reason: ${proxy_skip_reasons})"
    else
      echo "docker build proxy: skipped host proxy (reason: unsupported)"
    fi
  fi

  if [[ -n "${BUILD_SANDBOX_FLAGS:-}" ]]; then
    export BUILD_SANDBOX_FLAGS
  fi
}
