# Spring host deployment evidence (S4.5)

[English](managed-spring-deployment-evidence.md) | [简体中文](managed-spring-deployment-evidence.zh-CN.md)

## Gap and trust boundary

Before this wiring, Spring had no explicit contract connecting the [allocation](managed-deployment-evidence.md), [dispatch](managed-dispatch-evidence.md) and [recovery](managed-recovery-evidence.md) checks to a concrete deployment. Only a trusted Java host may register a typed singleton `DeploymentEvidenceHost`. It guarantees one fixed provider, pool, deployment revision, policy revision and workload trust across all routes and reusable bindings. Neither provider kind nor configuration proves this. Do not opt in mixed deployments. Drain before changing scope.

## Wiring

Before publishing the embedded Broker, `RuntimeBrokerConfiguration` rejects shared security profiles, then binds the scope once on its own service and hands the initially closed gate to the host callback. This check also covers the standard Spring Boot starter, where `BrokerSecurity` is not imported. The host verifies issuers, adjusts deadlines for skew, restores version floors across restarts, coordinates replicas and keeps publishing or withdrawing via `replace`. Absence preserves defaults. Ambiguity (even with a primary), invalid input or setup failure aborts startup; close an unpublished Broker on failure. No service, polling, request I/O, protocol, schema or Provider SPI changes.

## Acceptance and limits

Synthetic Spring tests must show default warm-up, initial refusal, admission after publication, refusal after withdrawal and continued cleanup. Reject duplicate or broken wiring. Keep existing startup checks for omitted and `trusted-local` profiles; `enterprise` and `untrusted-saas` remain disabled even with a host. Real deployment verification and isolation certification remain separate.
