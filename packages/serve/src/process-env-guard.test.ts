/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

const scannedRoots = [
  path.join(repoRoot, 'packages', 'serve', 'src'),
  path.join(repoRoot, 'packages', 'acp-bridge', 'src'),
];

interface ProcessEnvAllowance {
  readonly reason: string;
  readonly accesses: Readonly<Record<string, number>>;
}

function normalizeAllowances(
  entries: ReadonlyArray<readonly [string, ProcessEnvAllowance]>,
): ReadonlyMap<string, ProcessEnvAllowance> {
  return new Map(
    entries.map(([file, allowance]) => [path.normalize(file), allowance]),
  );
}

const allowedProcessEnvAccesses = normalizeAllowances([
  [
    'packages/serve/src/aux-model-setting-write.ts',
    {
      reason:
        'The managed allowlist setting-write gate builds the model registry ' +
        'under the managed model policy with the env baseUrl layer a session ' +
        'Config hands over, so a write refused here is refused identically ' +
        'at the next startup (issue #12805).',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/hooks-management-contract.ts',
    {
      reason:
        'The read-only hooks health probe resolves a bare executable name through the daemon host PATH to report a missing command. It never spawns the hook and reads no other environment key.',
      accesses: {
        'key:PATH': 1,
      },
    },
  ],
  [
    'packages/serve/src/memory-import.ts',
    {
      reason:
        'Import refuses process-global legacy memory path overrides because native memory readers still consume them, even if a runtime overlay clears them.',
      accesses: {
        'computed:key': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-deliverable-publisher.ts',
    {
      reason:
        'Session deliverables are a deployment-owned capability: the record_artifact opt-in and the per-deliverable content byte cap are process-scoped defaults, each read only as the fallback when the Workspace supplies no explicit value, and the cap is clamped to MANAGED_DELIVERABLE_MAX_TOTAL_BYTES.',
      accesses: {
        'key:QWEN_MANAGED_AGENT_DELIVERABLE_MAX_CONTENT_BYTES': 1,
        'key:QWEN_MANAGED_AGENT_RECORD_ARTIFACT_ENABLED': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-contract.ts',
    {
      reason:
        'The Hosted lifecycle v2 profile advertisement, pool instance identity and work-poll opt-in are process-scoped deployment contracts fixed when the daemon contract is created.',
      accesses: {
        'computed:HOSTED_LIFECYCLE_V2_PROFILES_ENV': 1,
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-health.ts',
    {
      reason:
        'The listener-less Hosted Harness health file path (QWEN_HOSTED_HARNESS_HEALTH_FILE / QWEN_RUNTIME_DIR) is a process-scoped deployment setting; callers may omit the environment argument.',
      accesses: {
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-model.ts',
    {
      reason:
        'Dynamic host-catalog gateway resolution reads the process-scoped deployment gateway credentials, base URL, and timeout environment variables when synthesizing a modelConfiguration for an unlisted catalog model.',
      accesses: {
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-profile.ts',
    {
      reason:
        'The Hosted work-poll startup and drain checks read the process-scoped work URL, pool instance identity, resident Session and Turn limits, recovery-image rollout mode, and drain timeout; pull-mode and drain helpers default their env argument to process.env.',
      accesses: {
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        'computed:HOSTED_RECOVERY_IMAGE_ENV': 1,
        'computed:name': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
        whole: 2,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-work-poll.ts',
    {
      reason:
        'Whether work polling can send the process-level Harness token over remote HTTP is part of the deployment configuration.',
      accesses: { 'key:QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP': 1 },
    },
  ],
  [
    'packages/serve/src/hosted-loop-session.ts',
    {
      reason:
        'The loop arming gate is a process-scoped deployment contract fixed when the Harness starts; it gates arming only and defaults off until the acceptance evidence lands. The fire-time resolver also reads QWEN_HOME to locate the user-owned global loop.md, mirroring the interactive resolver’s QWEN_HOME-aware home candidate.',
      accesses: {
        'key:QWEN_MANAGED_AGENT_LOOP_ENABLED': 1,
        'key:QWEN_HOME': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-session/session-open.ts',
    {
      reason:
        'The packaged load-reply-lost fault arm sets QWEN_E2E_DROP_LOAD_REPLY=<sessionId> on the replacement Harness so the bridge loses exactly the first load attach reply for that Session. Test-only, read once per registration and fires once.',
      accesses: {
        'key:QWEN_E2E_DROP_LOAD_REPLY': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-session/session-suspension.ts',
    {
      reason:
        'Packaged idle-suspension acceptance sets QWEN_E2E_IDLE_SUSPEND_MS to observe suspension without waiting out the production idle period. Read once per registration and only accepts a value below the production constant.',
      accesses: {
        'key:QWEN_E2E_IDLE_SUSPEND_MS': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-harness-session/turn.ts',
    {
      reason:
        'The packaged finished-before-commit fault arm sets QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT=<sessionId> on the Harness generation that must crash, so the turn holds after its stream Finished marker is durable but before the assistant output commits. The before-first-attempt arm sets QWEN_E2E_CRASH_BEFORE_MODEL_ATTEMPT=<sessionId> the same way, so the turn holds before its first model attempt. Test-only, read once.',
      accesses: {
        'key:QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT': 1,
        'key:QWEN_E2E_CRASH_BEFORE_MODEL_ATTEMPT': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-settings-cache.ts',
    {
      reason:
        'Hosted Harness settings caching validates the process-scoped settings root overrides (QWEN_HOME, QWEN_RUNTIME_DIR, QWEN_CODE_SYSTEM_SETTINGS_PATH, QWEN_CODE_SYSTEM_DEFAULTS_PATH) and snapshots any $VAR/${VAR} placeholders referenced in the loaded system/user settings, mirroring loadSettings() which resolves placeholders against the daemon process environment.',
      accesses: {
        'computed:name': 2,
        'key:QWEN_CODE_SYSTEM_DEFAULTS_PATH': 1,
        'key:QWEN_CODE_SYSTEM_SETTINGS_PATH': 1,
        'key:QWEN_HOME': 1,
        'key:QWEN_RUNTIME_DIR': 1,
      },
    },
  ],
  [
    'packages/serve/src/hosted-workspace-tool-turn.ts',
    {
      reason:
        'The packaged A3 mixed-sibling fault arm sets QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL=<sessionId> on the single replacement generation that must crash, so the turn holds the first sibling approval it asks (the pending sibling after an earlier decided one) once its durable wait is committed. Test-gated, never set in production; read once and fires once.',
      accesses: {
        'key:QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL': 1,
      },
    },
  ],
  [
    'packages/serve/src/workspace-recovery-worker.ts',
    {
      reason:
        'The private offline migration worker pins deployment-owned QWEN_HOME and its retained file-history volume before validating recovery evidence.',
      accesses: { 'key:QWEN_HOME': 2 },
    },
  ],
  [
    'packages/serve/src/workspace-runtime-storage.ts',
    {
      reason:
        'Snapshot registration uses each runtime effective environment. Only a runtime explicitly declared parent-process falls back to the daemon process environment when no effective environment is available.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/workspace-git-clone.ts',
    {
      reason:
        'Git clone spawning strips repository-locating and host-configuration variables from a copy of the process environment and resolves the Windows taskkill path from the process-scoped OS root.',
      accesses: { whole: 1, 'key:SystemRoot': 1 },
    },
  ],
  [
    'packages/serve/src/managed-git/changes/changes.ts',
    {
      reason:
        'Session changes resolves git via host PATH without inheriting credentials or Git configuration from the host environment.',
      accesses: { 'key:PATH': 1, 'key:SYSTEMROOT': 1 },
    },
  ],
  [
    'packages/serve/src/managed-git/refs/refs.ts',
    {
      reason:
        'Refs worker resolves git via host PATH plus SYSTEMROOT on Windows without inheriting credentials or Git configuration from the host environment.',
      accesses: { 'key:PATH': 1, 'key:SYSTEMROOT': 1 },
    },
  ],
  [
    'packages/serve/src/managed-git/clone/worker.ts',
    {
      reason:
        'The one-shot Clone worker receives the reserved checkout directory device and inode from its supervisor at launch, reads each once to bind the socket protocol, and spawns git with an explicitly rebuilt environment that never inherits them.',
      accesses: { 'key:QWEN_CLONE_DEVICE': 1, 'key:QWEN_CLONE_INODE': 1 },
    },
  ],
  [
    'packages/serve/src/workspace-git-read.ts',
    {
      reason:
        'The read-only Workspace Git runner passes only host PATH (plus Windows SYSTEMROOT when set) from its process environment to git subprocesses, with a scrubbed env (dev-null HOME and XDG, C locale, global config and optional locks disabled), for git executable lookup and OS startup without forwarding deployment credentials.',
      accesses: { 'key:PATH': 1, 'key:SYSTEMROOT': 2 },
    },
  ],
  [
    'packages/acp-bridge/src/session/session-control-plane.ts',
    {
      reason: 'The ACP bridge debug switch is process-scoped.',
      accesses: { 'key:QWEN_SERVE_DEBUG': 1 },
    },
  ],
  [
    'packages/acp-bridge/src/channel/process-registry.ts',
    {
      reason:
        'Windows process-tree cleanup resolves the trusted System32 taskkill path from the process-scoped OS root.',
      accesses: { 'key:SystemRoot': 1 },
    },
  ],
  [
    'packages/acp-bridge/src/channel/spawnChannel.ts',
    {
      reason:
        'Standalone channel spawning keeps a process-environment compatibility fallback.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/acp-bridge/src/utils/workspacePaths.ts',
    {
      reason:
        'Whether the daemon runs inside a container sandbox is process-scoped: ' +
        'the sandbox launcher marks the whole process via the SANDBOX env, and ' +
        'workspace canonicalization uses it to map Windows-shaped host paths ' +
        'to their bind-mount location (#7139).',
      accesses: { 'key:SANDBOX': 1 },
    },
  ],
  [
    'packages/serve/src/acp-http-enabled.ts',
    {
      reason:
        'Embedded callers may omit the daemon-level environment argument.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/acp-http/index.ts',
    {
      reason:
        'Embedded ACP mounts may omit the daemon-level environment argument.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/channel-worker-supervisor.ts',
    {
      reason:
        'The process-global channel supervisor needs a base environment for child workers.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/daemon-logger.ts',
    {
      reason: 'Daemon log and runtime locations are process-scoped.',
      accesses: {
        'key:QWEN_DAEMON_LOG_FILE': 1,
        'key:QWEN_RUNTIME_DIR': 1,
      },
    },
  ],
  [
    'packages/serve/src/daemon-discovery.ts',
    {
      reason:
        'Embedded callers may omit the daemon-level environment argument.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/debug-mode.ts',
    {
      reason: 'Serve debug logging is process-scoped.',
      accesses: { 'key:QWEN_SERVE_DEBUG': 1 },
    },
  ],
  [
    'packages/serve/src/env-snapshot.ts',
    {
      reason:
        'The daemon snapshots its process environment before applying workspace overlays.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/fast-path-settings.ts',
    {
      reason:
        'Fast-path settings initialize daemon bootstrap compatibility state.',
      accesses: {
        'computed:key': 4,
        'key:CLOUD_SHELL': 1,
        'key:GOOGLE_CLOUD_PROJECT': 2,
        'key:QWEN_CODE_TRUSTED_FOLDERS_PATH': 1,
        'key:QWEN_HOME': 3,
        whole: 4,
      },
    },
  ],
  [
    'packages/serve/src/fast-path.ts',
    {
      reason:
        'The fast-path entry point initializes process-level daemon defaults.',
      accesses: { whole: 2 },
    },
  ],
  [
    'packages/serve/src/fs/audit.ts',
    {
      reason: 'Filesystem audit redaction is a daemon-wide logging policy.',
      accesses: { 'key:QWEN_AUDIT_RAW_PATHS': 1 },
    },
  ],
  [
    'packages/serve/src/local-path-open.ts',
    {
      reason:
        'Local-open availability probes process-scoped host session state ' +
        '(SSH markers, display server, Windows session name, terminal ' +
        'emulators on PATH), so embedded callers may omit the environment ' +
        'argument; the win32 terminal fallback inherits the daemon ' +
        'environment to hand the target directory to PowerShell via one ' +
        'added variable.',
      accesses: { whole: 4 },
    },
  ],
  [
    'packages/serve/src/managed-context-worker.ts',
    {
      reason:
        'Managed Runtime startup selects its deployment-owned MCP and Hook manifests and the delegated cgroup root for process isolation from the process environment; definitions are then scoped by tenant and workspace. Extension preflight and Shell children copy only the target Runtime environment allowlist through managedExtensionEnvironment, with settings from the selected extension.',
      accesses: {
        whole: 1,
        'key:QWEN_MANAGED_HOOK_CGROUP_ROOT': 2,
        'key:QWEN_MANAGED_HOOK_CONFIG': 1,
        'key:QWEN_MANAGED_MCP_CONFIG': 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-csi-file-worker.ts',
    {
      reason:
        'The Kubernetes Downward API supplies Pod identity for the dedicated file worker process; startup freezes that identity for its one immutable Session, independently of workspace environment overlays.',
      accesses: {
        'key:QWEN_NODE_NAME': 1,
        'key:QWEN_POD_NAMESPACE': 1,
        'key:QWEN_POD_UID': 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-csi-worker.ts',
    {
      reason:
        'The Kubernetes Downward API supplies the current Pod identity to the single-Pod CSI worker process; attestation, drain and ACK routes capture it at registration rather than from workspace environment overlays.',
      accesses: {
        'key:QWEN_NODE_NAME': 3,
        'key:QWEN_POD_NAMESPACE': 3,
        'key:QWEN_POD_UID': 3,
      },
    },
  ],
  [
    'packages/serve/src/managed-hook-runtime.ts',
    {
      reason:
        'Hook commands use the Runtime host PATH and Windows SystemRoot for executable lookup and OS startup, the deployment-owned cgroup root for process-tree isolation, and the deployment-owned switch that lets HTTP Hooks reach private networks; HOME and USERPROFILE come from the verified Session directory. Extension Hooks pass the target Runtime environment through managedExtensionEnvironment to copy only its allowlist.',
      accesses: {
        whole: 1,
        'key:PATH': 1,
        'key:QWEN_MANAGED_HOOK_ALLOW_PRIVATE_NETWORK': 1,
        'key:QWEN_MANAGED_HOOK_CGROUP_ROOT': 1,
        'key:SystemRoot': 2,
      },
    },
  ],
  [
    'packages/serve/src/managed-local-database.ts',
    {
      reason:
        'The foreground Managed launcher resolves deployment-owned QWEN_MANAGED_LOCAL_DB_* overrides and operator-scoped managed.database.passwordEnv variables from its process environment at startup before any Workspace exists; callers may pass deps.env explicitly.',
      accesses: {
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-local-recovery.ts',
    {
      reason:
        'The adoption marker lock verifies the owner process start time with ps under the inherited environment with C locale overrides.',
      accesses: {
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-local-update.ts',
    {
      reason:
        'The Managed update planner reads the deployment-scoped QWEN_MANAGED_LOCAL_RUNTIME_DIR override to validate explicit runtime ownership and bind adoption-consent markers to the operator path.',
      accesses: {
        'key:QWEN_MANAGED_LOCAL_RUNTIME_DIR': 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-local-runtime.ts',
    {
      reason:
        'The foreground Managed launcher resolves its version-matched runtime and Java from deployment-owned process settings before any Workspace exists, checks DEV to decide whether to append source-checkout hints to diagnostics, and reads QWEN_MANAGED_LOCAL_STRICT_RUNTIME to disable compatible cache fallback.',
      accesses: {
        'key:DEV': 1,
        'key:JAVA_HOME': 1,
        'key:PATH': 1,
        'key:QWEN_MANAGED_LOCAL_RUNTIME_DIR': 1,
        'key:QWEN_MANAGED_LOCAL_STRICT_RUNTIME': 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-local-state.ts',
    {
      reason:
        'Opening the launcher-owned Managed local state directory locates git via host PATH with an otherwise scrubbed environment to verify that an ambient $HOME/.git or ~/.qwen/.git repository does not track the private data directory.',
      accesses: {
        'key:PATH': 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-local-serve.ts',
    {
      reason:
        'The foreground Managed launcher starts its private Java and Hosted Harness processes from its own deployment environment, before any Workspace environment is resolved, derives the Hosted Harness OTEL_SERVICE_NAME from the launcher deployment env, and inspects deployment-level QWEN_MANAGED_AGENT_AOT when choosing whether to enable Spring AOT. It also reads the deployment-owned QWEN_SERVER_TOKEN override for the fused front-door bearer token without forwarding it to the private Java or Hosted Harness children, and scrubs configured database credential variables from the launcher environment before spawning children and restores them on shutdown. The launcher also resolves the opt-in worker-gateway deployment configuration from that same environment before any destructive local-storage reset and again after opening state, and scrubs worker-gateway variables from child-process environments. At startup it also reads QWEN_MANAGED_AGENT_SECURITY_PROFILE and enumerates process.env keys to reject non-canonical spellings and shared security profiles. Before opening state, the launcher reads QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB for operator consent to use the shared MySQL catalog with a development or unpinned custom runtime. It also reads opt-in deployment-level QWEN_TEAM_CHAT_PORT and QWEN_TEAM_CHAT_MODEL when --team is enabled to configure the isolated loopback text-only chat client. It also consumes the one-shot QWEN_MANAGED_UPDATE_RECOVERY handoff before preflight and copies the remaining process environment when relaunching the previous installation after a preflight failure.',
      accesses: {
        'computed:name': 3,
        'key:OTEL_SERVICE_NAME': 2,
        'key:QWEN_HOSTED_HARNESS_OTEL_SERVICE_NAME': 1,
        'key:QWEN_MANAGED_LOCAL_ALLOW_SHARED_DB': 1,
        'key:QWEN_MANAGED_UPDATE_RECOVERY': 2,
        'key:QWEN_SERVER_TOKEN': 1,
        'key:QWEN_TEAM_CHAT_MODEL': 1,
        'key:QWEN_TEAM_CHAT_PORT': 1,
        whole: 7,
      },
    },
  ],
  [
    'packages/serve/src/managed-mcp-runtime.ts',
    {
      reason:
        'MCP stdio children use the Runtime host PATH and Windows SystemRoot for executable lookup and OS startup; their remaining environment comes from the verified workspace directory and deployment-owned definition. Extension MCP children pass the target Runtime environment through managedExtensionEnvironment to copy only its allowlist and the selected extension settings.',
      accesses: { 'key:PATH': 1, 'key:SystemRoot': 2, whole: 1 },
    },
  ],
  [
    'packages/serve/src/managed-runtime-bootstrap.ts',
    {
      reason:
        'The one-shot SSH bootstrap copies a fixed allowlist from its host process into a detached worker without forwarding credentials or Node loader overrides.',
      accesses: { 'computed:key': 2 },
    },
  ],
  [
    'packages/serve/src/managed/ssh-worktree.ts',
    {
      reason:
        'Remote SSH worktree git subprocesses run with a cleared environment that inherits only PATH from the bootstrap process (plus a private HOME, an empty global config, hooks/fsmonitor disabled and a fixed locale), so repository-controlled hooks/filters cannot read deployment or agent environment variables; PATH is read once to locate the git executable.',
      accesses: { 'key:PATH': 1 },
    },
  ],
  [
    'packages/serve/src/managed-runtime-ssh-worker.ts',
    {
      reason:
        'The dedicated SSH worker removes launch-only QWEN_MANAGED variables and Node loader overrides before executing workspace tools.',
      accesses: { 'computed:key': 1, whole: 1 },
    },
  ],
  [
    'packages/serve/src/managed-runtime-attestation-worker.ts',
    {
      reason:
        'The Runtime worker scrubs the loader variables that only started its own process, so the commands it runs do not inherit them, and passes its environment to the terminal host that spawns PTY sessions. It also reads the QWEN_MANAGED_RUNTIME_OBSERVATION gate that decides whether the worker owns background observation, and the operator opt-in QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV allowlist validated before forwarding non-secret variables to managed extension children.',
      accesses: {
        'key:QWEN_MANAGED_RUNTIME_OBSERVATION': 1,
        'key:QWEN_MANAGED_RUNTIME_PASSTHROUGH_ENV': 1,
        whole: 2,
      },
    },
  ],
  [
    'packages/serve/src/managed-workspace-github-identity.ts',
    {
      reason:
        'The one-shot identity worker uses PATH to find Git and HOME to apply the same global url.*.insteadOf rules as workspace-token list requests.',
      accesses: { 'key:HOME': 1, 'key:PATH': 1 },
    },
  ],
  [
    'packages/serve/src/managed-workspace-github.ts',
    {
      reason:
        'The shared Workspace GitHub worker defaults its env argument to process.env so local_gh mode passes the daemon ambient environment through to gh; token mode instead builds an isolated env from a safe passthrough subset and never reads the whole environment for the token path.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/session-agents/adapters/claude-cli.ts',
    {
      reason:
        "A session agent runs the user's own Claude Code CLI as a child process, so it inherits the daemon process environment (with nested-Claude markers scrubbed).",
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/session-agents/adapters/codex-app-server.ts',
    {
      reason:
        "A session agent runs the user's own Codex CLI as a child process, so it inherits the daemon process environment (CODEX_HOME, auth).",
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/session-agents/program-probe.ts',
    {
      reason:
        'Probing which agent CLIs are installed reads the process PATH and the QWEN_AGENT_*_PATH overrides of the daemon process.',
      accesses: { whole: 2 },
    },
  ],
  [
    'packages/serve/src/session-agents/orchestrator.ts',
    {
      reason:
        'The session_send MCP child re-runs this CLI; its entry point is process-scoped, mirroring managed-runtime-session-worker.',
      accesses: { 'key:QWEN_CLI_ENTRY': 1 },
    },
  ],
  [
    'packages/serve/src/managed-runtime-ledger.ts',
    {
      reason:
        'The worker keeps its Shell process groups in a ledger the host named in the launch environment — read once and scrubbed so its own commands never inherit the path; its process-table queries read a full environment ' +
        'only to force the ps locale, and its Windows stop path resolves taskkill from the process-scoped OS root.',
      accesses: {
        'computed:MANAGED_RUNTIME_LEDGER_ENV': 2,
        'key:SystemRoot': 1,
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/managed-runtime-session-worker.ts',
    {
      reason:
        "A Managed session's host starts its Runtime worker from its own CLI entry and process environment, as a Legacy host's commands inherit it.",
      accesses: { 'key:QWEN_CLI_ENTRY': 1, whole: 3 },
    },
  ],
  [
    'packages/serve/src/__tests__/create-parent-worktree-fixture.ts',
    {
      reason:
        "The fixture builds a fake WorkspaceRuntime's effectiveEnv from the test process environment with QWEN_HOME overridden to a temp directory so settings lookups during session restore stay isolated; unlike the *.test.ts files that import it, this helper is inside the scanned roots.",
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/__tests__/hosted-workspace-tool-turn-fixture.ts',
    {
      reason:
        'The fixture sizes its approval wait budget from the runner name, as the *.test.ts monolith it was extracted from did; unlike that file, this one is inside the scanned roots.',
      accesses: { 'key:RUNNER_NAME': 1 },
    },
  ],
  [
    'packages/serve/src/__tests__/managed-runtime-session-worker-fixture.ts',
    {
      reason:
        'The fixture launches a real Runtime worker CLI child and builds its environment from a snapshot of the test process environment minus VITEST_*; unlike the *.test.ts cases it was extracted from, this file is inside the scanned roots.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/__tests__/server-session-fixture.ts',
    {
      reason:
        'Session list and transcript tests isolate QWEN_RUNTIME_DIR per test and restore or delete it during teardown.',
      accesses: { 'key:QWEN_RUNTIME_DIR': 4 },
    },
  ],
  [
    'packages/serve/src/__tests__/server-test-fixture.ts',
    {
      reason:
        'The serve fixture saves and overrides QWEN_HOME and QWEN_RUNTIME_DIR for suite isolation, then restores or deletes each key during teardown.',
      accesses: {
        'key:QWEN_HOME': 2,
        'key:QWEN_RUNTIME_DIR': 2,
        'computed:key': 2,
      },
    },
  ],
  [
    'packages/serve/src/server/__tests__/worktree-retention-fixture.ts',
    {
      reason:
        'The fixture drives real git with a cleared environment that inherits only PATH, as the *.test.ts case it was extracted from did; unlike that file, this one is inside the scanned roots.',
      accesses: { 'key:PATH': 1 },
    },
  ],
  [
    'packages/serve/src/server/__tests__/worktree-retention-mocks.ts',
    {
      reason:
        'The mock clones a bare object store with real git under a cleared environment that inherits only PATH; unlike the *.test.ts case it was extracted from, this file is inside the scanned roots.',
      accesses: { 'key:PATH': 1 },
    },
  ],
  [
    'packages/serve/src/managed-runtime-tool-executor.ts',
    {
      reason:
        'The background Shell environment copies a fixed allowlist of inherited shell variables (PATH, HOME, locale, TMPDIR, USER, SHELL) from the Runtime worker process, matching what a Legacy host hands its commands; secrets are never copied by name.',
      accesses: { 'computed:key': 1 },
    },
  ],
  [
    'packages/serve/src/native-directory-picker.ts',
    {
      reason:
        'Picker availability probes process-scoped host session state ' +
        '(SSH markers, display server, Windows session name), so embedded ' +
        'callers may omit the environment argument.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/pem-certificate-blocks.ts',
    {
      reason:
        'The certificate-loader oracle child inherits the daemon process environment so it uses the same OpenSSL configuration as channel workers, while stripping NODE_OPTIONS that can alter eval input or corrupt its protocol.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/remote-oauth/config.ts',
    {
      reason:
        'OAuth configuration resolves clientSecretEnv variables from the process environment when embedded callers omit the environment argument; the serve bootstrap passes its frozen base environment explicitly.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/run-qwen-serve.ts',
    {
      reason:
        'The serve entry point owns daemon bootstrap, feature flags, child-process defaults, and the launch-env loader scrub. ' +
        'NODE_EXTRA_CA_CERTS is read from the daemon process environment on purpose: it is the trust store Node itself ' +
        'already loaded for this process, so the worker TLS trust-gap check has to consult the same value to know whether ' +
        "an operator has already supplied the issuing CA. Read once into a local: the check now needs the file's " +
        'contents, not just the path, and a second read could see a different value. The whole-object read copies the ' +
        'daemon environment into the TLS trust probe child. NODE_TLS_REJECT_UNAUTHORIZED is read to skip the ' +
        'worker TLS trust check when it disables verification: workers inherit the variable unscrubbed and dial ' +
        'via fetch, which honors it, so the strict probe would flag an outage that never happens. ' +
        'The Hosted Harness capability digest is a process-scoped deployment contract fixed at daemon bootstrap. ' +
        'One more whole-object read resolves serve.sessionPrWatch: its two environment overrides are boot-time operator ' +
        'contracts, read once beside the settings they override rather than per tick. ' +
        'QWEN_CODE_MANAGED_RUNTIME is the Managed Agent attribution marker: the serve entry reads the ' +
        "launcher's previous value once, stamps '1' for the Hosted Harness profile under a refcount so co-resident " +
        'embedded daemons restore the ambient value only at last close (delete when unset), and releases the same ' +
        'refcount on startup failure — four accesses: read, stamp, restore-delete, restore-write. The inherit-drop ' +
        'for other profiles applies to the per-daemon base env copy, not process.env. ' +
        'QWEN_HOSTED_HARNESS_INSTANCE_ID is read once to log the process-scoped pool instance identity on pull-only startup. ' +
        'The whole-object read passed to the reload result filter applies the Managed launcher child-env exclusions after env overrides reload. ' +
        'One more whole-object read hands the loaded daemon environment to snapshotGeneratedUiModelEnv, which copies it ' +
        'minus workspace-sourced keys so a project .env cannot redirect the usage model endpoint or inject credentials.',
      accesses: {
        'computed:EXTERNAL_TOOL_GUARD_TOKEN_ENV': 1,
        'computed:HOSTED_HARNESS_CAPABILITY_DIGEST_ENV': 1,
        'computed:QWEN_CODE_MANAGED_RUNTIME_ENV': 4,
        'computed:QWEN_SERVE_CDP_TUNNEL_OVER_WS_ENV': 1,
        'computed:QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV': 1,
        'computed:QWEN_SERVE_PROMPT_DEADLINE_MS_ENV': 1,
        'computed:QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV': 1,
        'computed:RUNTIME_STARTUP_TIMEOUT_ENV': 1,
        'key:DEV': 1,
        'key:NODE_EXTRA_CA_CERTS': 1,
        'key:NODE_TLS_REJECT_UNAUTHORIZED': 1,
        'key:QWEN_CODE_IDE_WORKSPACE_PATH': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
        'key:QWEN_SERVE_NO_MCP_POOL': 1,
        'key:QWEN_SERVE_NO_PERSISTENT_REGISTRATION': 1,
        'key:VITEST_WORKER_ID': 1,
        whole: 9,
      },
    },
  ],
  [
    'packages/serve/src/serve-token.ts',
    {
      reason:
        'Daemon token selection defaults to the process-scoped QWEN_SERVER_TOKEN; ' +
        'the remote-bind resolver reads the same variable so the generation ' +
        'decision distinguishes an absent source from an explicitly empty one.',
      accesses: { 'computed:QWEN_SERVER_TOKEN_ENV': 2 },
    },
  ],
  [
    'packages/serve/src/session-attachments-root.ts',
    {
      reason:
        'The session-attachment storage root is a process-scoped daemon setting read once at bridge construction.',
      accesses: { 'computed:SESSION_ATTACHMENTS_ROOT_ENV': 1 },
    },
  ],
  [
    'packages/serve/src/sandbox.ts',
    {
      reason:
        'The sandbox launcher assembles the sandboxed child environment: ' +
        'it passes through the process environment, forwards provider keys, ' +
        'proxy settings, and debug switches, and reads the SANDBOX_* control ' +
        'variables. Every debugger decision funnels through one ' +
        '`isDebugEnabled()` read of DEBUG. It entered the scanned serve/ ' +
        'layer via the #9146 leaf-layer move.',
      accesses: {
        'computed:envVar': 2,
        'key:BUILD_SANDBOX': 2,
        'key:COLORTERM': 2,
        'key:DEBUG': 1,
        'key:DEBUG_MODE': 1,
        'key:DEBUG_PORT': 2,
        'key:GEMINI_API_KEY': 2,
        'key:GEMINI_MODEL': 2,
        'key:GOOGLE_API_KEY': 2,
        'key:GOOGLE_APPLICATION_CREDENTIALS': 2,
        'key:GOOGLE_CLOUD_LOCATION': 2,
        'key:GOOGLE_CLOUD_PROJECT': 2,
        'key:GOOGLE_GENAI_USE_GCA': 2,
        'key:GOOGLE_GENAI_USE_VERTEXAI': 2,
        'key:HTTP_PROXY': 2,
        'key:HTTPS_PROXY': 2,
        'key:NO_PROXY': 2,
        'key:NODE_ENV': 1,
        'key:NODE_OPTIONS': 1,
        'key:OPENAI_API_KEY': 2,
        'key:OPENAI_BASE_URL': 2,
        'key:OPENAI_MODEL': 2,
        'key:OPENAI_WIRE_API': 2,
        'key:PATH': 2,
        'key:PYTHONPATH': 2,
        'key:QWEN_CODE_INTEGRATION_TEST': 1,
        'key:QWEN_CODE_HOOK_APPROVALS_PATH': 2,
        'key:QWEN_CODE_TRUSTED_FOLDERS_PATH': 2,
        'key:QWEN_CODE_MCP_APPROVALS_PATH': 2,
        'key:QWEN_CODE_WARNINGS_FILE': 2,
        'key:QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE': 1,
        'key:QWEN_CODE_TEST_VAR': 2,
        'key:QWEN_MODEL': 2,
        'key:QWEN_SANDBOX_PROXY_COMMAND': 2,
        'key:SANDBOX_ENV': 2,
        'key:SANDBOX_FLAGS': 2,
        'key:SANDBOX_MOUNTS': 2,
        'key:SANDBOX_PORTS': 1,
        'key:SANDBOX_SET_UID_GID': 1,
        'key:SEATBELT_PROFILE': 1,
        'key:TERM': 2,
        'key:VIRTUAL_ENV': 1,
        'key:http_proxy': 2,
        'key:https_proxy': 2,
        'key:no_proxy': 2,
        whole: 6,
      },
    },
  ],
  [
    'packages/serve/src/execution-sandbox/guards.ts',
    {
      reason:
        'The execution-sandbox startup gate and its runtime re-check resolve ' +
        'LSP opt-in through the shared helper, passing the process ' +
        'environment so a daemon cannot certify a sandbox boot that would ' +
        'still start language servers; only the process-scoped opt-in and ' +
        'kill-switch keys are read.',
      accesses: { whole: 2 },
    },
  ],
  [
    'packages/serve/src/routes/daemon-update.ts',
    {
      reason:
        'The process-global updater snapshots the running daemon launcher and its managed npm installation stamp, not workspace configuration.',
      accesses: {
        'key:QWEN_CODE_CLI': 1,
        'key:QWEN_CODE_MANAGED_NPM_PIN': 1,
      },
    },
  ],
  [
    'packages/serve/src/routes/image-proxy.ts',
    {
      reason:
        'The process-global /image-proxy route honors operator-configured outbound proxy settings (http_proxy/https_proxy/no_proxy) from the daemon process environment when callers omit deps.env.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/swarm/swarm-settings.ts',
    {
      reason:
        'Per-request experimental.swarm and post-Swarm Dream gate reads each runtime effective environment, bypassing loadSettings so no workspace .env is exported into the daemon; only a runtime declared parent-process falls back to the daemon process environment, and the read never mutates it.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/swarm/swarm-workflow-bridge.ts',
    {
      reason:
        'The default headless Swarm workflow dispatch reads each runtime effective environment for readSettingsSnapshot, bypassing loadSettings so no workspace .env is exported into the daemon; only a runtime declared parent-process falls back to the daemon process environment, and the read never mutates it.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/routes/workspace-extensions-controller.ts',
    {
      reason:
        'A daemon-wide ambient usage-statistics opt-out is a process-scoped ' +
        'operator decision that must close the gate for every hosted ' +
        'workspace; an ambient opt-in belongs to another hosted repository.',
      accesses: { 'key:QWEN_USAGE_STATISTICS_ENABLED': 2 },
    },
  ],
  [
    'packages/serve/src/routes/workspace-git-branches.ts',
    {
      reason:
        "The git error redaction mirrors the daemon process's own HOME/" +
        'XDG_CONFIG_HOME to label the inherited config paths git echoes.',
      accesses: { 'key:HOME': 1, 'key:XDG_CONFIG_HOME': 1 },
    },
  ],
  [
    'packages/serve/src/routes/workspace-settings.ts',
    {
      reason:
        'The managed allowlist setting-write gate judges the env baseUrl layer ' +
        'the same way a session Config does, so a write refused here is ' +
        'refused identically at the next startup (issue #12805).',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/server/fs-factory.ts',
    {
      reason:
        'Embedded server construction keeps a process-environment compatibility fallback, ' +
        'and the new-file-mode policy parser defaults to the daemon process environment.',
      accesses: { 'computed:IDE_WORKSPACE_PATH_ENV_VAR': 1, whole: 1 },
    },
  ],
  [
    'packages/serve/src/server.ts',
    {
      reason:
        'Embedded server construction keeps a process-environment compatibility fallback. ' +
        'The collaboration opt-in is read once at daemon startup and is process-scoped ' +
        'by design: it governs work no session owns (the dispatch timer and Host ' +
        'transport routes), so it cannot be a per-session setting. ' +
        'The Hosted pool instance and work-poll settings are captured once when the server installs its process-scoped private routes.',
      accesses: {
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        whole: 1,
        'key:QWEN_CODE_ENABLE_AGENT_COLLABORATION': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
      },
    },
  ],
  [
    'packages/serve/src/server/serve-features.ts',
    {
      reason:
        'Embedded feature detection defaults to the daemon process environment.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/server/session-pr-refresh.ts',
    {
      reason:
        'The PR-state refresh interval (QWEN_SESSION_PR_REFRESH_MINUTES) is a ' +
        'process-scoped operator switch; embedded callers may omit the ' +
        'environment argument.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/server/pr-watch-deps.ts',
    {
      reason:
        'The watch reads the daemon’s own gh configuration, whose directory ' +
        'precedence (GH_CONFIG_DIR, XDG_CONFIG_HOME, APPDATA, HOME) is ' +
        'process-scoped: it describes the daemon’s gh login, not any one ' +
        'workspace’s overlay.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/server/session-move-worktree.ts',
    {
      reason:
        'Worktree migration git plumbing copies the daemon process environment once ' +
        'and strips repository-locating GIT_* overrides while preserving user/system ' +
        'git config pass-through (GIT_CONFIG_GLOBAL/GIT_CONFIG_NOSYSTEM), so its git ' +
        'operations agree with core GitWorktreeService config behavior.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/live/live-host-coordinator.ts',
    {
      reason: 'Live Host diagnostics are enabled for the whole daemon process.',
      accesses: { 'key:QWEN_LIVE_DIAGNOSTICS': 1 },
    },
  ],
  [
    'packages/serve/src/live/live-session-coordinator.ts',
    {
      reason:
        'Live audio diagnostics are enabled and located for the whole daemon process.',
      accesses: {
        'key:QWEN_LIVE_DIAGNOSTICS': 2,
        'key:QWEN_LIVE_DIAGNOSTICS_DIR': 1,
      },
    },
  ],
  [
    'packages/serve/src/daemon-identity.ts',
    {
      reason:
        'Reading the recorded daemon process start time shells out to ps, which must parse dates in the C locale regardless of the operator locale. The child inherits the process environment with LC_ALL/LANG pinned, so the whole env is copied once; consumeExecveProcessStartedAt also defaults to process.env to read and delete the one-shot execve process start marker once at boot. No workspace overlay applies to process-identity helpers.',
      accesses: { whole: 2 },
    },
  ],
  // The serve package; most of these modules moved here from the CLI.
  [
    'packages/serve/src/host.ts',
    {
      reason:
        'The default host, used when no CLI host is installed, reports the build-injected version and default sandbox image; both are build constants of the process.',
      accesses: { 'key:CLI_SANDBOX_IMAGE_URI': 1, 'key:CLI_VERSION': 1 },
    },
  ],
  [
    'packages/serve/src/support/commands/agents/join.ts',
    {
      reason:
        '`qwen agents join` runs as its own process on the machine that joins: it reads its tokens and the daemon URL from the environment of the terminal that starts it.',
      accesses: {
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/agents/session-send-mcp-server.ts',
    {
      reason:
        'The session_send MCP server is a process of its own: the daemon starts it for one agent run and passes the per-run bearer token (QWEN_SESSION_SEND_TOKEN) in its environment. Both functions default their env argument to it.',
      accesses: { whole: 2 },
    },
  ],
  [
    'packages/serve/src/support/commands/attach.ts',
    {
      reason:
        '`qwen attach` is a client command the user runs in a terminal, not daemon code: without --token it takes the daemon token from the environment of that terminal.',
      accesses: {
        'key:QWEN_SERVER_TOKEN': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/autofix-pr/schedule.ts',
    {
      reason:
        'QWEN_CODE_SERVE marks a process that `qwen serve` spawned; whether this process runs in a daemon session is a property of the process.',
      accesses: { 'key:QWEN_CODE_SERVE': 1 },
    },
  ],
  [
    'packages/serve/src/support/commands/autofix-pr/state.ts',
    {
      reason:
        'QWEN_CODE_SERVE marks a process that `qwen serve` spawned, QWEN_CODE_SESSION_ID names the session the process belongs to, and QWEN_AUTOFIX_ANCHOR_DIR relocates the anchor store for the whole process; each describes the process, not a workspace.',
      accesses: {
        'key:QWEN_AUTOFIX_ANCHOR_DIR': 1,
        'key:QWEN_CODE_SERVE': 1,
        'key:QWEN_CODE_SESSION_ID': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/autofix-pr/watch-profile.ts',
    {
      reason:
        'The watch-profile readers take the QWEN_AUTOFIX_PR_* overrides from an environment argument that defaults to the process environment.',
      accesses: { whole: 3 },
    },
  ],
  [
    'packages/serve/src/support/commands/autofix-pr/worktree.ts',
    {
      reason:
        "The autofix worktree's git child keeps the user's git transport variables (GIT_SSH_COMMAND, GIT_ASKPASS, GIT_CONFIG_GLOBAL, ...) from the process environment, so fetches authenticate as the process owner.",
      accesses: { 'computed:key': 1 },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/config-utils.ts',
    {
      reason:
        'Channel webhook configs resolve `$NAME` references against the environment of the process running the channel, refusing internal secrets; the parsers take an environment argument that defaults to the process environment.',
      accesses: { 'computed:envName': 1, whole: 4 },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/daemon-worker.ts',
    {
      reason:
        'The channel daemon worker is a child process of the daemon: it reads the daemon URL, workspace, token and prompt authorization the daemon passes in its environment, then deletes them and the other inherited daemon secrets from its own environment; its environment also feeds diagnostic redaction and the loader-variable scrub.',
      accesses: {
        'computed:CHANNEL_DAEMON_WORKER_SENTINEL': 2,
        'computed:EXTERNAL_TOOL_GUARD_TOKEN_ENV': 1,
        'computed:MANAGED_RUNTIME_BROKER_TOKEN_ENV': 1,
        'computed:QWEN_DAEMON_TOKEN_ENV': 2,
        'computed:QWEN_DAEMON_URL_ENV': 1,
        'computed:QWEN_DAEMON_WORKSPACE_ENV': 1,
        'computed:QWEN_SERVER_TOKEN_ENV': 1,
        'computed:name': 1,
        whole: 3,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/loop-runtime.ts',
    {
      reason:
        'QWEN_CODE_DISABLE_CRON is the process-wide switch that turns scheduled prompts off, read the same way by the CLI.',
      accesses: { 'key:QWEN_CODE_DISABLE_CRON': 1 },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/proxy.ts',
    {
      reason:
        'The standard proxy variables are the last fallback after the flag and the settings, as for every outbound connection of the process.',
      accesses: {
        'key:HTTPS_PROXY': 1,
        'key:HTTP_PROXY': 1,
        'key:http_proxy': 1,
        'key:https_proxy': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/reload.ts',
    {
      reason:
        '`qwen channel reload` is a client command the user runs in a terminal, not daemon code: without the flags it takes the daemon URL and token from the environment of that terminal.',
      accesses: {
        'computed:QWEN_DAEMON_TOKEN_ENV': 1,
        'computed:QWEN_DAEMON_URL_ENV': 1,
        'computed:QWEN_SERVER_TOKEN_ENV': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/set.ts',
    {
      reason:
        '`qwen channel set` is a client command the user runs in a terminal, not daemon code: without the flags it takes the daemon URL and token from the environment of that terminal.',
      accesses: {
        'computed:QWEN_DAEMON_TOKEN_ENV': 1,
        'computed:QWEN_DAEMON_URL_ENV': 1,
        'computed:QWEN_SERVER_TOKEN_ENV': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/status.ts',
    {
      reason:
        '`qwen channel status --daemon-url` is a client command the user runs in a terminal, not daemon code: without --token it takes the daemon token from the environment of that terminal.',
      accesses: {
        'computed:QWEN_DAEMON_TOKEN_ENV': 1,
        'computed:QWEN_SERVER_TOKEN_ENV': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/channel/stop.ts',
    {
      reason:
        '`qwen channel stop --daemon-url` is a client command the user runs in a terminal, not daemon code: without --token it takes the daemon token from the environment of that terminal.',
      accesses: {
        'computed:QWEN_DAEMON_TOKEN_ENV': 1,
        'computed:QWEN_SERVER_TOKEN_ENV': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/daemon.ts',
    {
      reason:
        '`qwen daemon` is a client command the user runs in a terminal, not daemon code: without --token it takes the daemon token from the environment of that terminal, and the daemon and the process tools it starts inherit that environment. QWEN_CLI_ENTRY and SystemRoot locate the CLI and taskkill.',
      accesses: {
        'key:QWEN_CLI_ENTRY': 1,
        'key:QWEN_SERVER_TOKEN': 3,
        'key:SystemRoot': 1,
        whole: 4,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/daemon-cleanup.ts',
    {
      reason:
        '`qwen daemon` is a client command the user runs in a terminal, not daemon code: `cleanup` takes the daemon token from the environment of that terminal, or else the token saved for that daemon.',
      accesses: {
        whole: 1,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/daemon-managed.ts',
    {
      reason:
        '`qwen daemon` is a client command the user runs in a terminal, not daemon code: the managed options and data directory default to the environment of that terminal, and `status --detail` takes the daemon token from it.',
      accesses: {
        'key:QWEN_SERVER_TOKEN': 1,
        whole: 3,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/daemon-workspace.ts',
    {
      reason:
        '`qwen daemon` is a client command the user runs in a terminal, not daemon code: without --token the workspace commands take the daemon token from the environment of that terminal.',
      accesses: {
        whole: 2,
      },
    },
  ],
  [
    'packages/serve/src/support/commands/review/lib/paths.ts',
    {
      reason:
        'Generated review scripts live under the project directory and session named by QWEN_CODE_PROJECT_DIR and QWEN_CODE_SESSION_ID, read from the environment so the model cannot choose the path; the helpers take an environment argument that defaults to the process environment.',
      accesses: { whole: 3 },
    },
  ],
  [
    'packages/serve/src/support/commands/review/lib/sanitized-git-env.ts',
    {
      reason:
        "Review's git children inherit the process environment with the GIT_* redirect variables removed, so git resolves the tree it is given.",
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/support/commands/serve.ts',
    {
      reason:
        'The `qwen serve` command reads the settings of the process it is about to turn into the daemon. It takes the broker, enrollment and tool guard credentials out of the environment before the daemon starts, so no process the daemon starts inherits them.',
      accesses: {
        'computed:EXTERNAL_TOOL_GUARD_TOKEN_ENV': 2,
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        'key:QWEN_AGENT_HOST_ENROLLMENT_TOKEN': 2,
        'key:QWEN_CODE_SUPPRESS_YOLO_WARNING': 1,
        'key:QWEN_MANAGED_RUNTIME_BROKER_TOKEN': 2,
        'key:QWEN_MANAGED_RUNTIME_BROKER_URL': 2,
        'key:SANDBOX': 1,
        whole: 2,
      },
    },
  ],
  [
    'packages/serve/src/support/config/agent-execution.ts',
    {
      reason:
        'The agent execution backend is chosen from environment keys (the backend switch, SANDBOX, QWEN_CODE_SERVE) read from an environment argument that defaults to the process environment.',
      accesses: { whole: 2 },
    },
  ],
  [
    'packages/serve/src/support/config/config.ts',
    {
      reason:
        "CLI configuration loading, shared by the CLI and the daemon's in-process runtimes. The debug, TLS, proxy, web search, language, sandbox, browser and disabled-command keys are environment overrides of the settings, the same for every workspace the process serves; --debug and --insecure write their process-wide switches back; telemetry and model generation config are resolved against the process environment.",
      accesses: {
        'key:DEBUG': 1,
        'key:DEBUG_MODE': 1,
        'key:ENABLE_WEB_SEARCH': 1,
        'key:HTTPS_PROXY': 1,
        'key:HTTP_PROXY': 1,
        'key:NODE_TLS_REJECT_UNAUTHORIZED': 2,
        'key:NO_BROWSER': 1,
        'key:QWEN_CODE_LANG': 1,
        'key:QWEN_DEBUG_LOG_FILE': 2,
        'key:QWEN_DISABLED_SLASH_COMMANDS': 1,
        'key:QWEN_TLS_INSECURE': 1,
        'key:SANDBOX': 1,
        'key:WEB_SEARCH_ALLOWED_HOSTS': 1,
        'key:WEB_SEARCH_API_KEY': 1,
        'key:WEB_SEARCH_BASE_URL': 1,
        'key:WEB_SEARCH_EXTRACTOR': 1,
        'key:WEB_SEARCH_MAX_PER_SESSION': 1,
        'key:WEB_SEARCH_MODEL': 1,
        'key:WEB_SEARCH_TIMEOUT_MS': 1,
        'key:http_proxy': 1,
        'key:https_proxy': 1,
        whole: 3,
      },
    },
  ],
  [
    'packages/serve/src/support/config/hook-approvals.ts',
    {
      reason:
        'QWEN_CODE_HOOK_APPROVALS_PATH relocates the user-level hook approvals file for the whole process.',
      accesses: { 'key:QWEN_CODE_HOOK_APPROVALS_PATH': 2 },
    },
  ],
  [
    'packages/serve/src/support/config/lsp-opt-in.ts',
    {
      reason:
        'The LSP opt-in reads its environment switch from an environment argument that defaults to the process environment.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/support/config/mcpApprovals.ts',
    {
      reason:
        'QWEN_CODE_MCP_APPROVALS_PATH relocates the user-level MCP approvals file for the whole process.',
      accesses: { 'key:QWEN_CODE_MCP_APPROVALS_PATH': 2 },
    },
  ],
  [
    'packages/serve/src/support/config/sandboxConfig.ts',
    {
      reason:
        'SANDBOX marks a process already running inside the sandbox; QWEN_SANDBOX and QWEN_SANDBOX_IMAGE are environment overrides of the sandbox settings for the whole process.',
      accesses: {
        'key:QWEN_SANDBOX': 1,
        'key:QWEN_SANDBOX_IMAGE': 1,
        'key:SANDBOX': 1,
      },
    },
  ],
  [
    'packages/serve/src/support/external-agents/acp-subagent-executor.ts',
    {
      reason:
        'An external ACP agent child starts from the process environment, sanitized by sanitizeChildEnv.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/support/external-agents/codex-subagent-executor.ts',
    {
      reason:
        "The Codex child starts from the process environment, sanitized by sanitizeChildEnv and without the parent's thread id.",
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/support/i18n/index.ts',
    {
      reason:
        'The UI language falls back to QWEN_CODE_LANG and LANG, the locale of the process.',
      accesses: { 'key:LANG': 1, 'key:QWEN_CODE_LANG': 2 },
    },
  ],
  [
    'packages/serve/src/support/services/voice-transcriber.ts',
    {
      reason:
        'The transcription API key is looked up in the environment the caller passes, else in the process environment.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/support/test-utils/latency-budget.ts',
    {
      reason:
        'Test helper: QWEN_SKIP_LATENCY_BUDGETS turns latency assertions off for a whole test run.',
      accesses: { 'key:QWEN_SKIP_LATENCY_BUDGETS': 1 },
    },
  ],
  [
    'packages/serve/src/support/test-utils/permission-bits.ts',
    {
      reason:
        'Test helper: marks an inconclusive probe as a GitHub Actions warning when the run is on Actions.',
      accesses: { 'key:GITHUB_ACTIONS': 1 },
    },
  ],
  [
    'packages/serve/src/support/test-utils/slow-test-host.ts',
    {
      reason:
        'Test helper: recognises the shared CI runner pool by RUNNER_NAME.',
      accesses: { 'key:RUNNER_NAME': 1 },
    },
  ],
  [
    'packages/serve/src/support/test-utils/worktree-session-retention-fixtures.ts',
    {
      reason:
        'Test helper: child git processes and the expected environment fixture inherit PATH so git can be found.',
      accesses: { 'key:PATH': 2 },
    },
  ],
  [
    'packages/serve/src/support/utils/headlessSafetyWarnings.ts',
    {
      reason:
        'Headless safety warnings check SANDBOX and the warning opt-out in an environment argument that defaults to the process environment.',
      accesses: { whole: 1 },
    },
  ],
  [
    'packages/serve/src/support/utils/interactive-mode.ts',
    {
      reason:
        'The whole-CLI sandbox launcher sets SANDBOX for the child process. Project program startup reads it to distinguish containers from local runs and Seatbelt.',
      accesses: { 'key:SANDBOX': 1 },
    },
  ],
  [
    'packages/serve/src/support/utils/modelConfigUtils.ts',
    {
      reason:
        'Auth-type detection and generation-config resolution take an environment argument and fall back to the process environment.',
      accesses: { whole: 2 },
    },
  ],
  [
    'packages/serve/src/support/utils/startupProfiler.ts',
    {
      reason:
        'Startup profiling is switched on for the whole process by QWEN_CODE_PROFILE_STARTUP*; SANDBOX tells a sandbox child from its parent.',
      accesses: {
        'key:QWEN_CODE_PROFILE_STARTUP': 1,
        'key:QWEN_CODE_PROFILE_STARTUP_NO_HEAP': 1,
        'key:QWEN_CODE_PROFILE_STARTUP_OUTER': 1,
        'key:SANDBOX': 1,
      },
    },
  ],
]);

function listTypeScriptFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listTypeScriptFiles(full).forEach((file) => out.push(file));
    } else if (entry.isFile() && /\.tsx?$/.test(full)) {
      out.push(full);
    }
  }
  return out;
}

function findProcessEnvAccesses(
  file: string,
  source: string,
): Readonly<Record<string, number>> {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const accesses = new Map<string, number>();
  const record = (access: string): void => {
    accesses.set(access, (accesses.get(access) ?? 0) + 1);
  };
  const visit = (node: ts.Node): void => {
    const isProcessEnv =
      (ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        node.name.text === 'env') ||
      (ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === 'env');
    if (isProcessEnv) {
      const parent = node.parent;
      if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        const argument = parent.argumentExpression;
        record(
          ts.isStringLiteralLike(argument)
            ? `key:${argument.text}`
            : `computed:${argument.getText(sourceFile)}`,
        );
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node
      ) {
        record(`key:${parent.name.text}`);
      } else {
        record('whole');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return Object.fromEntries(
    [...accesses].sort(([left], [right]) => left.localeCompare(right)),
  );
}

describe('serve process.env guard', () => {
  it('detects dot and element process.env access expressions', () => {
    expect(
      findProcessEnvAccesses(
        'example.ts',
        `
          process.env.DOT;
          process['env']['ELEMENT'];
          process['env'].MIXED;
          const whole = process['env'];
        `,
      ),
    ).toEqual({
      'key:DOT': 1,
      'key:ELEMENT': 1,
      'key:MIXED': 1,
      whole: 1,
    });
  });

  it('detects computed process.env access expressions', () => {
    expect(
      findProcessEnvAccesses(
        'example.ts',
        ['process.env[DYNAMIC_VAR];', 'process.env[`TEMPLATE_${key}`];'].join(
          '\n',
        ),
      ),
    ).toEqual({
      'computed:`TEMPLATE_${key}`': 1,
      'computed:DYNAMIC_VAR': 1,
    });
  });

  it('allows only documented process-scoped process.env expressions', () => {
    const actual = new Map<string, Readonly<Record<string, number>>>();
    for (const root of scannedRoots) {
      for (const file of listTypeScriptFiles(root)) {
        if (/\.(?:test|spec)\.tsx?$/.test(file)) continue;
        const accesses = findProcessEnvAccesses(
          file,
          fs.readFileSync(file, 'utf8'),
        );
        if (Object.keys(accesses).length === 0) continue;
        actual.set(path.normalize(path.relative(repoRoot, file)), accesses);
      }
    }

    const mismatches = [
      ...new Set([...actual.keys(), ...allowedProcessEnvAccesses.keys()]),
    ]
      .sort()
      .flatMap((file) => {
        const found = actual.get(file) ?? {};
        const allowance = allowedProcessEnvAccesses.get(file);
        const expected = allowance?.accesses ?? {};
        const sorted = (accesses: Readonly<Record<string, number>>) =>
          Object.entries(accesses).sort(([left], [right]) =>
            left.localeCompare(right),
          );
        return JSON.stringify(sorted(found)) ===
          JSON.stringify(sorted(expected))
          ? []
          : [
              {
                file,
                found,
                expected,
                reason: allowance?.reason ?? 'No process-scoped exception',
              },
            ];
      });

    expect(
      mismatches,
      'process.env access mismatches — update allowedProcessEnvAccesses with a reason and the new access pattern',
    ).toEqual([]);
  });
});
