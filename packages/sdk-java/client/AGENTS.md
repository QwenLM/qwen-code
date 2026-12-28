# ACP Java SDK (`com.alibaba:acp-sdk`)

These instructions apply to this directory and its descendants. They supplement
the [repository AGENTS.md](../../../AGENTS.md).

## Compatibility and Architecture

- This package targets **Java 8** (`maven.compiler.source=1.8`,
  `maven.compiler.target=1.8`). Never introduce Java 9+ language features or
  standard-library APIs.
- Core components implement the Agent Client Protocol (ACP) over JSON-RPC 2.0:
  `AcpClient` (connection and capability negotiation), `Session` (conversation,
  filesystem, terminal, tool-call, and permission flows), `Transport` (stdio/HTTP
  transports), and schema-derived protocol message definitions.
- Prefer existing dependencies (SLF4J API, Apache Commons Lang3/IO, FastJSON2)
  over adding new runtime libraries. Use [README.md](README.md) for API overview
  and usage examples.

## Build and Verification

Run focused unit tests and Checkstyle ([checkstyle.xml](checkstyle.xml)) from
this directory:

```bash
mvn -Dtest=ChangedClassTest test
mvn checkstyle:check
```
