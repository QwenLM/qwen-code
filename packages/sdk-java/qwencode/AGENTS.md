# Qwen Code Java SDK (`com.alibaba:qwencode-sdk`)

These instructions apply to this directory and its descendants. They supplement
the [repository AGENTS.md](../../../AGENTS.md).

## Compatibility and Architecture

- This package targets **Java 11** (`maven.compiler.release=11`; Java 8 users
  remain on `0.0.3-alpha`). Even when building on JDK 21 for downstream modules,
  never introduce Java 12+ language syntax or standard-library APIs here.
- Keep the recommended daemon transport in `com.alibaba.qwen.code.daemon` (REST
  and SSE against `qwen serve`, thread-scoped sessions by default, fail-closed
  handling without a reliable prompt terminal, and periodic heartbeats)
  independent of the experimental stdio API in `com.alibaba.qwen.code.cli`
  (process transport, DTOs, sessions, and global executor).
- Both [checkstyle.xml](checkstyle.xml) (this module's Checkstyle rules and
  Managed Agent's `runtimebroker` rules) and
  [qwen-code-checks.xml](qwen-code-checks.xml) (consumed by
  `packages/managed-agent-server`) live here; changes to either affect
  downstream Checkstyle gates.
- Use [README.md](README.md) for API usage, reliability semantics, and alpha
  limitations, [RELEASE.md](RELEASE.md) for release procedures, and
  [java-daemon-sdk-alpha.md](../../../docs/design/java-daemon-sdk-alpha.md) for
  the daemon transport design.

## Build and Verification

Run focused unit tests and Checkstyle from this directory:

```bash
mvn -Dtest=ChangedClassTest test
mvn checkstyle:check
```

When `packages/managed-agent-server` consumes changes from this SDK, install the
updated artifact into the task's isolated `-Dmaven.repo.local` repository and
verify affected downstream consumers under
[managed-agent-server/AGENTS.md](../../managed-agent-server/AGENTS.md):

```bash
mvn -DskipTests -Dgpg.skip=true -Dmaven.javadoc.skip=true install
```
