#!/usr/bin/env bash
set -euo pipefail

# Run a command with OPENAI_API_KEY and OPENAI_BASE_URL routed through the
# local review-openai-proxy.cjs boundary so the child process (and any nested
# Docker sandbox) never observes the real upstream API key.

if [[ "$#" -lt 1 ]]; then
  echo '::error::run-with-openai-proxy.sh requires a command to execute.' >&2
  exit 2
fi

if [[ -z "${UPSTREAM_OPENAI_API_KEY:-}" ]]; then
  echo '::error::UPSTREAM_OPENAI_API_KEY is required.' >&2
  exit 1
fi

if [[ -z "${UPSTREAM_OPENAI_BASE_URL:-}" ]]; then
  echo '::error::UPSTREAM_OPENAI_BASE_URL is required.' >&2
  exit 1
fi

proxy_script="${OPENAI_PROXY_SCRIPT:-.github/scripts/ci/review-openai-proxy.cjs}"
proxy_mode="${OPENAI_PROXY_MODE:-loopback}"

case "${proxy_mode}" in
  loopback)
    bind_host="${OPENAI_PROXY_BIND_HOST:-127.0.0.1}"
    # Defaults to the bound address: the health check probes bind_host, so a
    # child handed a different host passes startup and then cannot connect.
    client_host="${OPENAI_PROXY_CLIENT_HOST:-${bind_host}}"
    ;;
  docker-bridge)
    bind_host="${OPENAI_PROXY_BIND_HOST:-}"
    if [[ -z "${bind_host}" ]]; then
      bind_host="$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)"
    fi
    if [[ -z "${bind_host}" ]]; then
      echo '::error::Could not determine Docker bridge gateway IP for model proxy.' >&2
      exit 1
    fi
    client_host="${OPENAI_PROXY_CLIENT_HOST:-host.docker.internal}"
    ;;
  *)
    echo "::error::Unsupported OPENAI_PROXY_MODE: ${proxy_mode}" >&2
    exit 1
    ;;
esac

umask 077
proxy_state="$(mktemp -d "${TMPDIR:-/tmp}/qwen-openai-proxy.XXXXXX")"
proxy_key="${proxy_state}/key"
proxy_port_file="${proxy_state}/port"
proxy_pid=''

cleanup() {
  if [[ -n "${proxy_pid}" ]]; then
    kill "${proxy_pid}" 2>/dev/null || true
    wait "${proxy_pid}" 2>/dev/null || true
  fi
  rm -rf -- "${proxy_state}"
}
trap cleanup EXIT INT TERM

printf '%s' "${UPSTREAM_OPENAI_API_KEY}" > "${proxy_key}"
unset UPSTREAM_OPENAI_API_KEY

upstream_base_url="${UPSTREAM_OPENAI_BASE_URL}"
unset UPSTREAM_OPENAI_BASE_URL

proxy_token="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

existing_no_proxy="${NO_PROXY:-${no_proxy:-}}"
proxy_no_proxy="${existing_no_proxy:+${existing_no_proxy},}127.0.0.1,localhost,::1,${bind_host}"

NODE_USE_ENV_PROXY=1 \
  PROXY_TOKEN="${proxy_token}" \
  UPSTREAM_API_KEY_FILE="${proxy_key}" \
  UPSTREAM_BASE_URL="${upstream_base_url}" \
  OPENAI_PROXY_BIND_HOST="${bind_host}" \
  OPENAI_PROXY_PORT=0 \
  OPENAI_PROXY_PORT_FILE="${proxy_port_file}" \
  NO_PROXY="${proxy_no_proxy}" \
  no_proxy="${proxy_no_proxy}" \
  node "${proxy_script}" &
proxy_pid="$!"

for _ in {1..40}; do
  if [[ -s "${proxy_port_file}" ]]; then
    break
  fi
  if ! kill -0 "${proxy_pid}" 2>/dev/null; then
    echo '::error::Model proxy exited before publishing a listening port.' >&2
    exit 1
  fi
  sleep 0.25
done

proxy_port="$(cat "${proxy_port_file}" 2>/dev/null || true)"
if [[ -z "${proxy_port}" ]]; then
  echo '::error::Model proxy did not publish a listening port.' >&2
  exit 1
fi

health="$(curl --max-time 5 --noproxy '*' -fsS "http://${bind_host}:${proxy_port}/__health" || true)"
if [[ "${health}" != 'ok' ]]; then
  echo '::error::Model proxy health check failed.' >&2
  exit 1
fi

rm -f -- "${proxy_key}"

base_no_proxy="${NO_PROXY:-${no_proxy:-127.0.0.1,localhost,::1}}"
case ",${base_no_proxy}," in
  *",${client_host},"*) ;;
  *) base_no_proxy="${base_no_proxy},${client_host}" ;;
esac

export OPENAI_API_KEY="${proxy_token}"
export OPENAI_BASE_URL="http://${client_host}:${proxy_port}"
export NO_PROXY="${base_no_proxy}"
export no_proxy="${base_no_proxy}"

"$@"
