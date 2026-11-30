# Copyright 2026 Qwen Team
# SPDX-License-Identifier: Apache-2.0
#
# Production golden rootfs recipe for NIC-less `/verify-pr` microVMs.
# Build this OCI image in a trusted pipeline (pinning both the base image
# digest and the CLI version for reproducibility), then convert it offline to a
# sanitized read-only ext4 golden image (without loop mounting).
#
# Multi-target profiles (under BuildKit / DOCKER_BUILDKIT=1 the final stage
# `standard` is the default target; on the classic builder pass `--target standard`):
#   --target standard  Node 22 + Git + Python 3 + qwen CLI (default under BuildKit)
#   --target java      standard + Temurin JDK 21 + Apache Maven 3.9.11
#   --target browser   standard + Debian Chromium + fonts (+ optional Playwright)
#   --target full      java + browser combined
#
# Example:
#   docker build -f scripts/verify-pr-vm-rootfs.Dockerfile \
#     --target java \
#     --build-arg BASE_IMAGE=node:22-bookworm@sha256:<pinned-digest> \
#     --build-arg QWEN_CLI_SPEC=@qwen-code/qwen-code@<pinned-version> \
#     -t qwen-verify-golden:java21 .
#   node scripts/verify-pr-vm-image.mjs build-golden \
#     --profile java \
#     --from-docker-image qwen-verify-golden:java21 \
#     --out <approved-root>/golden-java21.ext4 \
#     --manifest-out <approved-root>/golden-java21.manifest.json \
#     --approved-root <approved-root>

ARG BASE_IMAGE=node:22-bookworm
FROM ${BASE_IMAGE} AS base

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
    /root/.m2 \
    /root/.mavenrc \
    /root/.java \
    /root/.keystore \
    /root/.pki/nssdb \
    /home/node/.npm \
    /home/node/.qwen \
    /home/node/.ssh \
    /home/node/.npmrc \
    /home/node/.gitconfig \
    /home/node/.m2 \
    /home/node/.mavenrc \
    /home/node/.java \
    /home/node/.keystore \
    /home/node/.pki/nssdb \
    /tmp/* \
    /var/tmp/*

# ---------------------------------------------------------------------------
# Java profile: Temurin JDK 21 + Apache Maven 3.9.11 (matches sdk-java.yml)
# ---------------------------------------------------------------------------
FROM base AS java

ARG JDK_RELEASE_TAG=jdk-21.0.13.1%2B2
ARG JDK_VERSION_TAG=21.0.13.1_2
ARG JDK_SHA256_X64=bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e
ARG JDK_SHA256_AARCH64=8c72816a6b308842d5ed1f13e5826b69c567da4784f7238d7e800efa71fe54b1
ARG JDK_DOWNLOAD_URL=
ARG JDK_SHA256=
ARG MAVEN_VERSION=3.9.11
ARG MAVEN_SHA512=bcfe4fe305c962ace56ac7b5fc7a08b87d5abd8b7e89027ab251069faebee516b0ded8961445d6d91ec1985dfe30f8153268843c89aa392733d1a3ec956c9978
ARG MAVEN_DOWNLOAD_URL=

ENV JAVA_HOME=/opt/java/openjdk
ENV MAVEN_HOME=/opt/maven

RUN set -eu; \
    ARCH="$(dpkg --print-architecture)"; \
    case "${ARCH}" in \
      amd64) ADOPTIUM_ARCH="x64"; DEFAULT_JDK_SHA256="${JDK_SHA256_X64}" ;; \
      arm64) ADOPTIUM_ARCH="aarch64"; DEFAULT_JDK_SHA256="${JDK_SHA256_AARCH64}" ;; \
      *) echo "unsupported architecture for java profile: ${ARCH}" >&2; exit 1 ;; \
    esac; \
    if [ -n "${JDK_DOWNLOAD_URL}" ]; then \
      JDK_URL="${JDK_DOWNLOAD_URL}"; \
      EXPECTED_JDK_SHA256="${JDK_SHA256:?pin JDK_SHA256 when overriding JDK_DOWNLOAD_URL}"; \
    else \
      JDK_URL="https://github.com/adoptium/temurin21-binaries/releases/download/${JDK_RELEASE_TAG}/OpenJDK21U-jdk_${ADOPTIUM_ARCH}_linux_hotspot_${JDK_VERSION_TAG}.tar.gz"; \
      EXPECTED_JDK_SHA256="${JDK_SHA256:-${DEFAULT_JDK_SHA256}}"; \
      : "${EXPECTED_JDK_SHA256:?pin JDK tarball SHA-256 checksum}"; \
    fi; \
    MVN_URL="${MAVEN_DOWNLOAD_URL:-https://archive.apache.org/dist/maven/maven-3/${MAVEN_VERSION}/binaries/apache-maven-${MAVEN_VERSION}-bin.tar.gz}"; \
    EXPECTED_MAVEN_SHA512="${MAVEN_SHA512:?pin MAVEN_SHA512 checksum}"; \
    mkdir -p /opt/java/openjdk /opt/maven; \
    curl -fsSL --retry 3 --retry-delay 2 "${JDK_URL}" -o /tmp/jdk.tar.gz; \
    echo "${EXPECTED_JDK_SHA256}  /tmp/jdk.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/jdk.tar.gz -C /opt/java/openjdk --strip-components=1; \
    rm -f /tmp/jdk.tar.gz; \
    curl -fsSL --retry 3 --retry-delay 2 "${MVN_URL}" -o /tmp/maven.tar.gz; \
    echo "${EXPECTED_MAVEN_SHA512}  /tmp/maven.tar.gz" | sha512sum -c -; \
    tar -xzf /tmp/maven.tar.gz -C /opt/maven --strip-components=1; \
    rm -f /tmp/maven.tar.gz; \
    ln -sf /opt/java/openjdk/bin/java /usr/local/bin/java; \
    ln -sf /opt/java/openjdk/bin/javac /usr/local/bin/javac; \
    ln -sf /opt/java/openjdk/bin/jar /usr/local/bin/jar; \
    ln -sf /opt/maven/bin/mvn /usr/local/bin/mvn; \
    java -version; \
    javac -version; \
    mvn -version; \
    rm -rf /opt/maven/conf/settings.xml /usr/share/maven/conf/settings.xml /root/.m2 /root/.mavenrc /root/.java /root/.keystore /root/.pki/nssdb /home/node/.m2 /home/node/.mavenrc /home/node/.java /home/node/.keystore /home/node/.pki/nssdb /tmp/* /var/tmp/*

# ---------------------------------------------------------------------------
# Browser profile: Debian Bookworm Chromium + fonts (+ optional Playwright)
# ---------------------------------------------------------------------------
FROM base AS browser

ARG NPM_REGISTRY=
ARG PLAYWRIGHT_VERSION=

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      chromium \
      fonts-dejavu-core \
      fonts-liberation \
      fonts-noto-color-emoji; \
    rm -rf /var/lib/apt/lists/*; \
    if [ -n "${PLAYWRIGHT_VERSION}" ]; then \
      mkdir -p /opt/ms-playwright; \
      NPM_CONFIG_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}" \
      PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
        npx --yes "playwright@${PLAYWRIGHT_VERSION}" install chromium; \
      chmod -R a+rX /opt/ms-playwright; \
      PW_HSHELL="$(find /opt/ms-playwright -path '*/chromium_headless_shell-*/chrome-linux*/headless_shell' -type f | head -n 1)"; \
      if [ -n "${PW_HSHELL}" ]; then \
        timeout 20 "${PW_HSHELL}" --no-sandbox --disable-gpu --dump-dom 'data:text/html,<h1>PW_OK</h1>' | grep -q 'PW_OK'; \
      fi; \
    fi; \
    chromium --version; \
    rm -rf /etc/machine-id /var/lib/dbus/machine-id /root/.npm /root/.cache /root/.config/chromium /root/.config/google-chrome /root/.pki/nssdb /home/node/.npm /home/node/.cache /home/node/.config/chromium /home/node/.config/google-chrome /home/node/.pki/nssdb /tmp/* /var/tmp/*

# ---------------------------------------------------------------------------
# Full profile: Java + Browser combined for cross-stack PRs
# ---------------------------------------------------------------------------
FROM java AS full

ARG NPM_REGISTRY=
ARG PLAYWRIGHT_VERSION=

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      chromium \
      fonts-dejavu-core \
      fonts-liberation \
      fonts-noto-color-emoji; \
    rm -rf /var/lib/apt/lists/*; \
    if [ -n "${PLAYWRIGHT_VERSION}" ]; then \
      mkdir -p /opt/ms-playwright; \
      NPM_CONFIG_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}" \
      PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
        npx --yes "playwright@${PLAYWRIGHT_VERSION}" install chromium; \
      chmod -R a+rX /opt/ms-playwright; \
      PW_HSHELL="$(find /opt/ms-playwright -path '*/chromium_headless_shell-*/chrome-linux*/headless_shell' -type f | head -n 1)"; \
      if [ -n "${PW_HSHELL}" ]; then \
        timeout 20 "${PW_HSHELL}" --no-sandbox --disable-gpu --dump-dom 'data:text/html,<h1>PW_OK</h1>' | grep -q 'PW_OK'; \
      fi; \
    fi; \
    java -version; \
    mvn -version; \
    chromium --version; \
    rm -rf /etc/machine-id /var/lib/dbus/machine-id /opt/maven/conf/settings.xml /usr/share/maven/conf/settings.xml /root/.npm /root/.cache /root/.config/chromium /root/.config/google-chrome /root/.m2 /root/.mavenrc /root/.java /root/.keystore /root/.pki/nssdb /home/node/.npm /home/node/.cache /home/node/.config/chromium /home/node/.config/google-chrome /home/node/.m2 /home/node/.mavenrc /home/node/.java /home/node/.keystore /home/node/.pki/nssdb /tmp/* /var/tmp/*

# Keep `standard` as the final default stage so `docker build` without
# `--target` builds only the minimal Node 22 + qwen CLI rootfs.
FROM base AS standard
