# Managed startup admission (S1)

[English](2026-12-26-managed-s1-admission.md) | [简体中文](2026-12-26-managed-s1-admission.zh-CN.md)

## Problem and decision

Java sees a loopback proxy even when the public listener is remote. Selecting `trusted-local` declares one trusted host and trust domain; it does not prove isolation. Without `qwen.managed-agent.security.profile` retain existing checks. Reject empty, unknown, `enterprise` and `untrusted-saas` values without echoing input. Shared deployments need isolation and authentication guarantees not supplied here.

## Startup boundary

For both Managed modes, `packages/serve` reads `QWEN_MANAGED_AGENT_SECURITY_PROFILE` before provisioning. Require literal loopback, reject extra ingress via Channels or Worker Gateway, and check the bound socket before announcing readiness. Pass a fixed launcher declaration and profile to Java, requiring a packaged Spring config import so older runtimes fail closed. The shared Harness is unchanged.

In `packages/managed-agent-server`, require the launcher declaration, managed-local Spring environment, signed authentication without insecure override, loopback listeners and no separate management port. Keep existing key validation. Operators control the process environment and must prevent external forwarding. This is not launcher identity verification, sandboxing or a change to APIs, identity or Providers.

## Acceptance and follow-up

Use synthetic launch fixtures to check both modes, missing and invalid settings, redaction, listener mismatch, Java binding and rejection without the declaration. Verify generated references. Independent attestation and shared profiles remain out of scope.
