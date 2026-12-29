# Strict Watch and Fix: daemon integration

[English](strict-watch-driver.md) | [简体中文](strict-watch-driver.zh-CN.md)

## Problem and scope

A quiet PR can bypass event-driven repairs. A successful self-review is not evidence of real verification. Strict is an opt-in watch policy, not an approval mode or permission to merge.

## Design

- Advertise `strictSupported` through the fleet snapshot only with an active central driver and enabled audit pipeline. Reject unsupported Strict starts rather than running ordinary watches.
- Resolve `strict` from the active watch matching the PR and session, not from PR text or a browser preference. Pass it through the drain to the audit pipeline even on quiet ticks. Preserve ordinary repair and closeout behavior.
- Surface the independent audit stages and bounded `realEnv` evidence with the target HEAD. Missing evidence, an unavailable environment, or a changed HEAD cannot establish readiness. Evidence is a verifier report, not an attestation of arbitrary commands.

## Acceptance and risks

Exercise disabled and enabled HTTP paths, an idle first HEAD, repeated observations, stale evidence and owner mismatches. Preserve Ask/Auto permissions and the legacy payload when disabled. A missing binding or disabled daemon service cannot provide independent verification. No open protocol questions.
