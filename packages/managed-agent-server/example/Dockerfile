FROM maven:3.9.11-eclipse-temurin-21 AS java-build
WORKDIR /repo
COPY . .
RUN --mount=type=cache,target=/maven \
    mvn --batch-mode --no-transfer-progress -Dmaven.repo.local=/maven \
      -f packages/sdk-java/qwencode/pom.xml -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install && \
    mvn --batch-mode --no-transfer-progress -Dmaven.repo.local=/maven \
      -f packages/managed-agent-server/pom.xml \
      -pl :qwen-managed-agent-spring-boot-starter,:qwen-managed-agent-runtime-local,:qwen-managed-agent-runtime-external -am \
      -Dmaven.test.skip=true install && \
    mvn --batch-mode --no-transfer-progress -Dmaven.repo.local=/maven \
      -f packages/managed-agent-server/example/pom.xml -DskipTests package && \
    cp packages/managed-agent-server/example/target/qwen-managed-agent-example-*-exec.jar /tmp/example.jar

FROM node:22-trixie AS node-build
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=qwen-managed-example-pnpm,target=/pnpm/store \
    corepack enable && \
    QWEN_SKIP_PREPARE=1 npm_config_registry="${NPM_REGISTRY}" \
      corepack pnpm install --frozen-lockfile --store-dir=/pnpm/store && \
    npm run build -- --cli-only && npm run bundle && \
    npx esbuild packages/managed-agent-server/verification/example-e2e/model-server.mjs \
      --bundle --platform=node --format=esm --outfile=/tmp/example-model.mjs && \
    npx esbuild packages/managed-agent-server/verification/example-e2e/fixtures/external-worker.mjs \
      --bundle --platform=node --format=esm --outfile=/tmp/external-worker.mjs && \
    npx esbuild packages/managed-agent-server/verification/example-e2e/fixtures/external-provider-proxy.mjs \
      --bundle --platform=node --format=esm --outfile=/tmp/external-provider-proxy.mjs && \
    bash packages/managed-agent-server/verification/example-e2e/prepare-source-archives.sh \
      /tmp/source-archives

FROM node:22-trixie
COPY --from=java-build /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk \
    PATH=/opt/java/openjdk/bin:${PATH}
WORKDIR /app
COPY --from=java-build /tmp/example.jar /app/example.jar
COPY --from=node-build /repo/dist /app/dist
COPY --from=node-build /tmp/example-model.mjs /app/example-model.mjs
COPY --from=node-build /tmp/external-worker.mjs /app/external-worker.mjs
COPY --from=node-build /tmp/external-provider-proxy.mjs /app/external-provider-proxy.mjs
COPY --from=node-build /tmp/source-archives /app/source-archives
COPY packages/managed-agent-server/example/harness-settings.json /app/harness/settings.json
RUN mkdir -p /var/lib/qwen-managed-agent/runtime \
      /var/lib/qwen-managed-agent/workspace \
      /var/lib/qwen-managed-agent/bootstrap \
      /var/lib/qwen-managed-agent/legacy \
      /var/lib/qwen-managed-agent/harness-runtime && \
    chown -R node:node /var/lib/qwen-managed-agent /app/harness && \
    chmod 0700 /var/lib/qwen-managed-agent/workspace /var/lib/qwen-managed-agent/bootstrap
ENV QWEN_HOME=/app/harness \
    QWEN_RUNTIME_DIR=/var/lib/qwen-managed-agent/harness-runtime \
    TMPDIR=/var/lib/qwen-managed-agent/harness-runtime
USER node
