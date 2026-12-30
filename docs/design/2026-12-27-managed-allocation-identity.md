# S4.3a: Managed Runtime allocation identity

[English](2026-12-27-managed-allocation-identity.md) | [简体中文](2026-12-27-managed-allocation-identity.zh-CN.md)

## Scope

Test only. The [admission proposal](2026-12-26-managed-provider-admission.md) distinguishes reuse from reassignment. `ensureBinding` saves the handle and attested lease and confirms a live binding on reuse. `acquire` can reuse a session directly. For a shared external Workspace, `retryFirstLease` observes the blocked placement or returns if already published. Existing blocked-retry tests check identity and provider calls, but do not trace normal acquisition from provider to storage to transport.

## Acceptance

Extend `RuntimeExternalWorkspaceDrainTest` with its synthetic provider and H2 repositories. Acquire twice for one Runtime Session, acquire another on the same shared Workspace, then retry the published first lease. Expect one ensure, one provision, one attestation and two transport acquisitions using the original lease. Compare the provider handle and seed with stored values and check both sessions against the same binding ID and generation. Reload the active binding after reuse.

A replacement is a separate allocation; this test does not require identity continuity across retirement. It changes no sharing, recovery or ownership rules and establishes neither physical isolation nor provider admission. Evidence policy remains open.
