# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0
#
# Production golden rootfs recipe for NIC-less `/verify-pr` microVMs.
# Build this OCI image in a trusted pipeline (pinning both the base image
# digest and the CLI version for reproducibility), then convert it offline to a
# sanitized read-only ext4 golden image (without loop mounting) via:
#
#   docker build -f scripts/verify-pr-vm-rootfs.Dockerfile \
#     --build-arg BASE_IMAGE=node:22-bookworm@sha256:<pinned-digest> \
#     --build-arg QWEN_CLI_SPEC=@qwen-code/qwen-code@<pinned-version> \
#     -t qwen-verify-golden:node22 .
#   node scripts/verify-pr-vm-image.mjs build-golden \
#     --from-docker-image qwen-verify-golden:node22 \
#     --out <approved-root>/golden-node22.ext4 \
#     --manifest-out <approved-root>/golden-node22.manifest.json \
#     --approved-root <approved-root>

ARG BASE_IMAGE=node:22-bookworm
FROM ${BASE_IMAGE}

ARG QWEN_CLI_SPEC=@qwen-code/qwen-code@latest
ARG APT_MIRROR=
ARG NPM_REGISTRY=

ENV DEBIAN_FRONTEND=noninteractive

RUN if [ -n "${APT_MIRROR}" ]; then \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        if [ -f "$f" ]; then \
          sed -i "s|https\\?://deb\\.debian\\.org/debian|${APT_MIRROR}|g" "$f"; \
        fi; \
      done; \
    fi \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    busybox-static \
    ca-certificates \
    iproute2 \
    jq \
    unzip \
    zip \
  && rm -rf /var/lib/apt/lists/*

# Ensure PID-1 clean poweroff/reboot helpers exist even without sysvinit/systemd.
RUN if [ ! -e /sbin/poweroff ]; then ln -s /bin/busybox /sbin/poweroff; fi \
  && if [ ! -e /sbin/reboot ]; then ln -s /bin/busybox /sbin/reboot; fi

# Install the released Qwen Code CLI globally and verify runtime tool presence.
RUN NPM_FLAGS=""; \
    if [ -n "${NPM_REGISTRY}" ]; then NPM_FLAGS="--registry=${NPM_REGISTRY}"; fi; \
    npm install -g ${NPM_FLAGS} "${QWEN_CLI_SPEC}" \
  && npm cache clean --force \
  && node --version \
  && git --version \
  && python3 --version \
  && qwen --version

# Prepare standard guest mountpoints and scrub persistent identity / caches (D8).
RUN mkdir -p /opt/qwen /opt/poc /work \
  && chmod 0700 /work \
  && rm -rf \
    /etc/machine-id \
    /var/lib/dbus/machine-id \
    /etc/ssh/ssh_host_* \
    /var/lib/systemd/random-seed \
    /var/lib/urandom/random-seed \
    /root/.npm \
    /root/.qwen \
    /root/.ssh \
    /root/.npmrc \
    /root/.gitconfig \
    /home/node/.npm \
    /home/node/.qwen \
    /home/node/.ssh \
    /home/node/.npmrc \
    /home/node/.gitconfig \
    /tmp/* \
    /var/tmp/*
