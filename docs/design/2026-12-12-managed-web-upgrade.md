# Managed Web Shell upgrades

[English](2026-12-12-managed-web-upgrade.md) | [简体中文](2026-12-12-managed-web-upgrade.zh-CN.md)

Status: landed in #20226; follow-up #20377 centralizes the abort kill/teardown and the suites' process.kill guards.

## Scope

Targets a single Linux systemd deployment. The daemon updater targets the wrong process. A Managed Web Shell control instead checks the highest operator-approved staged release and confirms downtime for all tenants. No remote downloads, Kubernetes, automatic downgrade or tenant privileges.

Only a trusted host setting `enableDeploymentUpgrade={true}` on `ManagedAgentWebShell` or `WebShell`, or literal `true` in the same-origin `/managed/boot` response, opts in. Both layouts mount the control whenever the flag is on and `hostSessionOnly` is off, even in non-interactive views: a transient panel switch must not unmount a running upgrade and lose its completion report. Non-interactive views pass `actionsEnabled={false}`, which disables the check and apply buttons while polling and result reporting continue. Otherwise neither layout mounts the control or probes upgrade status. Disabling it stops polling, not an accepted job. This is not authorization.

## Boundary and recovery

The reverse proxy authorizes deployment administrators independently of session identity. It forwards only status and apply to a dedicated systemd Unix socket outside the control plane. The distribution runner runs fixed hooks and the existing upgrade command. Preflight must reject incompatible schema, configuration or Harness before drain. Keep the management path reachable during maintenance. Persist progress outside the release directory; interruption requires operator recovery, never automatic replay.

## Acceptance

Test missing authorization, stale targets, concurrent clicks, polling across control plane restart and a failed verification blocking traffic. On a disposable host check backups, historical sessions and a real turn before reopening ingress. See the distribution systemd guide for setup. Site-specific hooks remain the operator's responsibility.
