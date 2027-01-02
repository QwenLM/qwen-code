/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` daemon — HTTP route + middleware integration tests.
 *
 * These exercise the daemon end-to-end without needing a working model
 * credential: they spawn a real `node packages/cli/dist/index.js serve`
 * with dummy OpenAI auth env, then probe the HTTP surface without issuing
 * model calls. Session creation, listing, cancellation, validation, SSE
 * wiring, the CORS guard, the bearer-auth guard and shutdown all run here.
 *
 * Tests that require prompt streaming or real permission flows live in
 * `qwen-serve-streaming.test.ts`, backed by the local fake OpenAI server.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk';
import { isNonBlockingAccepted } from '@qwen-code/sdk/daemon';
import { AcpWsTransport } from '@qwen-code/sdk/daemon/transports';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  Storage,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import { isNativeDirectoryPickerAvailable } from '@qwen-code/serve/native-directory-picker.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from '@qwen-code/serve/local-path-open.js';
import { isGitAvailable } from '@qwen-code/serve/git-availability.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Match the rest of the integration suite: prefer the bundled CLI
// path that `globalSetup.ts` configures via `TEST_CLI_PATH` (root
// `dist/cli.js`), falling back to the per-package output for direct
// `vitest run integration-tests/...` invocations that bypass
// globalSetup. Without this two-tier resolution the suite became
// sensitive to which build step (`npm run build` vs `npm run bundle`)
// last ran.
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');
const TOKEN = 'integration-test-token';
// The ACP child's `initialize` handshake gets 10s by default, which is a
// budget for an interactive desktop, not for a shard sharing a 128-core ECS
// host with ~30 other jobs. Run 33633418567 lost `honors and reserves a
// normalized caller-supplied session ID` to three ~10s
// `AcpSessionBridge initialize timed out` attempts and a 504 on the
// sandbox:docker leg while the same commit's sandbox:none shards passed —
// the same signature #10605 diagnosed in run 33351032808. Nothing here
// asserts the handshake budget, so raise it for the spawned daemon only.
const ACP_INITIALIZE_TIMEOUT_MS = 60_000;
const REPO_ROOT = path.resolve(__dirname, '../..');

let daemon: ChildProcess;
let daemonStderr = '';
let homeDir = '';
let port = 0;
let base = '';
let client: DaemonClient;
// The daemon evaluates isNativeDirectoryPickerAvailable() in its own process
// at boot. Probe once at spawn time (same host, same uid, same relevant env)
// so the expectation matches the daemon's boot-time view; re-probing at
// assertion time minutes later diverged when the host's GUI session state
// drifted mid-run (red macOS E2E runs after #9406, tracked in #10453).
let nativeDirectoryPickerAtBoot = false;
// Same boot-time probe pinning as above, for the workspace_local_open tag.
let localPathOpenAtBoot = false;
// Same boot-time probe pinning as above, for the workspace_local_terminal tag.
let localTerminalOpenAtBoot = false;
// Same boot-time probe pinning as above, for the git_workspace_clone tag.
let gitAvailableAtBoot = false;

function writePersistedTranscript(
  sessionId: string,
  records: ChatRecord[],
  state: 'active' | 'archived' = 'active',
): string {
  const qwenHome = path.join(homeDir, '.qwen');
  const projectDir = Storage.runWithRuntimeBaseDir(qwenHome, REPO_ROOT, () =>
    new Storage(REPO_ROOT).getProjectDir(),
  );
  const chatsDir = path.join(
    projectDir,
    'chats',
    ...(state === 'archived' ? ['archive'] : []),
  );
  mkdirSync(chatsDir, { recursive: true });
  const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
  writeFileSync(
    filePath,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  return filePath;
}

function chatRecord(
  sessionId: string,
  uuid: string,
  parentUuid: string | null,
  text: string,
): ChatRecord {
  const assistant = uuid.startsWith('a');
  return {
    uuid,
    parentUuid,
    sessionId,
    timestamp: assistant
      ? '2026-07-08T00:00:01.000Z'
      : '2026-07-08T00:00:00.000Z',
    type: assistant ? 'assistant' : 'user',
    cwd: REPO_ROOT,
    version: '1.0.0',
    message: {
      role: assistant ? 'model' : 'user',
      parts: [{ text }],
    },
  };
}

beforeAll(async () => {
  homeDir = mkdtempSync(path.join(tmpdir(), 'qwen-serve-routes-home-'));
  mkdirSync(path.join(homeDir, '.qwen'));
  writeFileSync(
    path.join(homeDir, '.qwen', 'settings.json'),
    JSON.stringify({
      model: { reasoningEffort: 'none' },
      modelProviders: {
        openai: [
          {
            id: 'qwen-startup-test',
            name: 'Startup test',
            baseUrl: 'http://127.0.0.1:9/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { contextWindowSize: 200_000 },
            capabilities: {
              reasoning: {
                thinking: true,
                efforts: ['low', 'high'],
                defaultEffort: 'low',
                disableField: 'reasoning_effort',
              },
            },
          },
        ],
      },
    }),
  );
  nativeDirectoryPickerAtBoot = isNativeDirectoryPickerAvailable();
  localPathOpenAtBoot = isLocalPathOpenAvailable();
  localTerminalOpenAtBoot = isLocalTerminalAvailable();
  gitAvailableAtBoot = isGitAvailable();
  daemon = spawn(
    process.execPath,
    [
      CLI_BIN,
      'serve',
      '--port',
      '0',
      '--token',
      TOKEN,
      '--hostname',
      '127.0.0.1',
      // Per #3803 §02 (1 daemon = 1 workspace), pin the bound
      // workspace so test assertions that POST `workspaceCwd:
      // REPO_ROOT` succeed regardless of where the test runner
      // happens to be cwd'd. Without this the daemon would inherit
      // the test runner's cwd, which is brittle across CI / local
      // / IDE-launcher environments.
      '--workspace',
      REPO_ROOT,
      // This fixture creates fresh children to exercise unrelated route
      // contracts, whose setup must remain deterministic on loaded CI hosts.
      '--no-load-admission',
      '--initialize-timeout-ms',
      String(ACP_INITIALIZE_TIMEOUT_MS),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Strip the env toggles that flip conditional capability tags
      // (`prompt_absolute_deadline`, `writer_idle_timeout`,
      // `rate_limit`, and the pool tags via the kill switch). The
      // capabilities baseline below assumes their default state; a
      // dev machine exporting any of these would otherwise fail the
      // exact-equality assertion.
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) =>
              ![
                'QWEN_SERVE_PROMPT_DEADLINE_MS',
                'QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS',
                'QWEN_SERVE_RATE_LIMIT',
                'QWEN_SERVE_NO_MCP_POOL',
                'QWEN_SERVE_NO_PERSISTENT_REGISTRATION',
                'QWEN_SERVE_CLIENT_MCP_OVER_WS',
                'QWEN_SERVE_CDP_TUNNEL_OVER_WS',
              ].includes(k),
          ),
        ),
        HOME: homeDir,
        QWEN_HOME: path.join(homeDir, '.qwen'),
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
      },
    },
  );
  daemonStderr = '';
  daemon.stderr!.on('data', (chunk: Buffer) => {
    daemonStderr += chunk.toString();
  });
  // Read stdout until we see the listening line + parse the port.
  port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    // Capture the timeout handle so we can clear it on success — an
    // un-cleared timer outlives the spawn promise and keeps the
    // vitest event loop alive past the test, manifesting as
    // intermittent `Test timed out` retries on slow CI.
    // 25s is strictly below the 30s beforeAll backstop so this
    // descriptive rejection fires first on a genuine boot hang.
    const bootTimer = setTimeout(
      () => reject(new Error('daemon boot timeout')),
      25_000,
    );
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        daemon.stdout?.off('data', onData);
        clearTimeout(bootTimer);
        resolve(Number(m[1]));
      }
    };
    daemon.stdout!.on('data', onData);
    daemon.once('exit', (c) => {
      clearTimeout(bootTimer);
      reject(new Error(`daemon exited with ${c}`));
    });
  });
  base = `http://127.0.0.1:${port}`;
  client = new DaemonClient({ baseUrl: base, token: TOKEN });
}, 30_000);

afterAll(async () => {
  try {
    if (!daemon || daemon.exitCode !== null) return;
    daemon.kill('SIGTERM');
    await new Promise((r) => daemon.once('exit', r));
  } finally {
    if (homeDir) {
      rmSync(homeDir, { recursive: true, force: true });
    }
  }
}, 15_000);

describe('qwen serve — bearer auth (timing-safe compare)', () => {
  // Probe `/capabilities` for the rejection cases instead of `/health`
  // — `/health` is intentionally registered before the bearer middleware
  // so liveness probes work without credentials. `/capabilities` is the
  // cheapest route still gated by the bearer chain.
  it('right token → 200', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it('wrong same-length token → 401', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Bearer ${'X'.repeat(TOKEN.length)}` },
    });
    expect(res.status).toBe(401);
  });

  it('wrong shorter token → 401', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: 'Bearer x' },
    });
    expect(res.status).toBe(401);
  });

  it('missing Authorization header → 401', async () => {
    const res = await fetch(`${base}/capabilities`);
    expect(res.status).toBe(401);
  });

  it('Basic scheme (not Bearer) → 401', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Basic ${TOKEN}` },
    });
    expect(res.status).toBe(401);
  });

  it('/health exempt: missing Authorization header → 200', async () => {
    // Locks the auth-bypass exemption documented in
    // docs/developers/qwen-serve-protocol.md so a future middleware
    // ordering change can't silently break liveness probes.
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});

describe('qwen serve — CORS browser-origin denial', () => {
  it('GET with Origin header → 403 + JSON', async () => {
    const res = await fetch(`${base}/health`, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Origin: 'https://evil.example.com',
      },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({
      error: 'Request denied by CORS policy',
    });
  });

  it('GET without Origin header → 200', async () => {
    const res = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
  });
});

describe('qwen serve — capabilities envelope', () => {
  it('advertises all baseline capabilities', async () => {
    const caps = await client.capabilities();
    expect(caps.v).toBe(1);
    expect(caps.mode).toBe('http-bridge');
    // Order must match `SERVE_CAPABILITY_REGISTRY` in
    // `packages/sdk-typescript/src/daemon/capabilities.ts` and the unit-level
    // baseline features in `packages/serve/src/server.test.ts`.
    //
    // Conditional tags absent under this suite's spawn flags (no
    // `--require-auth` / `--allow-origin` / deadline env vars /
    // rate-limit opt-in, no `--channel`, no configured batch ASR model):
    // `require_auth`, `allow_origin`, `cdp_tunnel_over_ws`,
    // `prompt_absolute_deadline`, `writer_idle_timeout`,
    // `workspace_voice_transcription`, `rate_limit`.
    // `native_directory_picker` is host-conditional (the daemon host's GUI
    // environment, not a spawn flag) and is spliced at its registry
    // position below, using the boot-time probe captured when the daemon
    // was spawned rather than a fresh probe at assertion time.
    // `git_workspace_clone` is host-conditional too (the daemon host's
    // `git` binary) and is spliced the same way.
    // `workspace_git_worktree_artifact_release` is Linux-only (owner-process
    // verification relies on `/proc`) and is expected only on Linux, so a
    // non-Linux daemon that unexpectedly advertises it fails this assertion.
    // Pool tags (`mcp_workspace_pool`, `mcp_pool_restart`) ARE present
    // because the workspace MCP pool is on by default, as are
    // `workspace_settings`, `workspace_permissions`, `workspace_voice`,
    // `workspace_trust`, `workspace_github_setup`, and `workspace_reload`.
    // `scheduled_task_session_reuse` appears only after the managed runtime
    // mounts, so the fast-path bootstrap and runtime envelopes legitimately
    // differ by that tag. Its transition is covered by the serve startup tests.
    // `workspace_runtime_stop` skews the same way (#12490): stop readiness
    // depends on the mounted runtime's bridge, which the bootstrap envelope
    // cannot see, so the tag appears only once the runtime app serves the
    // envelope.
    // `channel_reload` also appears once the runtime channel manager mounts.
    // `turn_extension_lease_only`,
    // `turn_extension_store_lease`, and `session_retire_if_idle` skew the same
    // way: each depends on the mounted runtime's trusted local bridge, which
    // the bootstrap envelope cannot inspect.
    expect(
      caps.features.filter(
        (feature) =>
          feature !== 'scheduled_task_session_reuse' &&
          feature !== 'workspace_runtime_stop' &&
          feature !== 'channel_reload' &&
          feature !== 'turn_extension_lease_only' &&
          feature !== 'turn_extension_store_lease' &&
          feature !== 'session_retire_if_idle',
      ),
    ).toEqual([
      'health',
      'daemon_status',
      'daemon_status_lightweight',
      'daemon_update',
      'capabilities',
      'session_create',
      'session_startup_config',
      'session_id_override',
      'session_scope_override',
      'session_load',
      'session_resume',
      'unstable_session_resume',
      'session_list',
      'session_last_user_prompt_sort',
      'session_recency_sort',
      'session_parent_activity_sort',
      'session_created_at_sort',
      'session_archived_at_sort',
      'session_catalog_batch',
      'session_info',
      'session_source_metadata',
      'session_side_task',
      'session_sub_session_send',
      'session_sub_session_send_daemon',
      'session_prompt',
      'session_references',
      'session_turn_status',
      'session_turn_feedback',
      'session_attachments',
      'session_attachment_chunk_upload',
      'session_attachment_list',
      'session_mid_turn_message_mutation',
      'session_mid_turn_message_query',
      'session_mid_turn_send_now',
      'session_mid_turn_reorder',
      'session_async_user_questions',
      'session_cancel',
      'session_events',
      'session_events_multiplex',
      'session_artifacts',
      'session_artifacts_persistence',
      'session_artifact_library',
      'workspace_artifact_library',
      'workspace_artifact_library_stream',
      'session_sources',
      'session_source_sessions',
      'generated_ui_state',
      'slow_client_warning',
      'typed_event_schema',
      'session_set_model',
      'client_identity',
      'client_heartbeat',
      'session_permission_vote',
      'permission_vote',
      'workspace_mcp',
      'workspace_skills',
      'workspace_skills_config_runtime',
      'workspace_providers',
      'workspace_acp_preheat',
      'workspace_acp_status',
      'auth_provider_install',
      'workspace_memory',
      'memory_import_v1',
      'workspace_memory_remember',
      'workspace_memory_remember_project_scope',
      'workspace_memory_remember_user_scope',
      'workspace_memory_forget',
      'workspace_memory_forget_scope',
      'workspace_memory_dream',
      'workspace_agents',
      'workspace_agent_generate',
      'workspace_env',
      'workspace_preflight',
      'session_context',
      'session_context_usage',
      'session_context_usage_content',
      'session_context_usage_messages',
      'session_supported_commands',
      'session_tasks',
      'session_agents',
      'session_agent_trace',
      'scheduled_task_owner_selection',
      'scheduled_task_gate',
      'autofix_pr_watches',
      'autofix_pr_watches_batch',
      'session_monitor_tool_correlation',
      'session_stats',
      'session_lsp',
      'session_resources',
      'session_status',
      'session_close',
      'session_archive',
      'session_archive_idle_guard',
      'session_delete_idle_guard',
      'session_delete_include_children',
      'session_storage_conflict_repair',
      'session_metadata',
      'session_organization',
      'session_export',
      'standalone_sessions_v1',
      'standalone_session_options_v1',
      'session_transcript',
      'session_transcript_pagination',
      'session_turn_navigation',
      'mcp_guardrails',
      'workspace_mcp_manage',
      'mcp_guardrail_events',
      'mcp_server_runtime_mutation',
      'workspace_file_read',
      'workspace_file_bytes',
      'workspace_file_read_cursor',
      'workspace_file_write',
      'workspace_file_upload',
      'session_transcript_compact',
      'workspace_file_delete',
      'workspace_directory_create',
      'workspace_directory_delete',
      'session_approval_mode_control',
      'workspace_tool_toggle',
      'workspace_skill_settings_toggle',
      'workspace_skill_settings_batch_toggle',
      'user_skill_activation',
      'workspace_session_refresh',
      'extension_batch_activation_v2',
      'extension_activation_explicit_refresh',
      'workspace_skill_manage',
      'skill_archive_install',
      'skill_zip_file_source',
      'workspace_skill_files',
      'web_shell_brand',
      'workspace_settings',
      'workspace_model_preferences',
      'workspace_permissions',
      'workspace_voice',
      'workspace_trust',
      'workspace_trust_grant',
      'workspace_trust_hot_reload',
      'workspace_init',
      'workspace_github_setup',
      'workspace_github_prs',
      'workspace_github_prs_refresh',
      'workspace_github_pr_files',
      'workspace_github_pr_discussion_summary',
      'workspace_github_pr_resolve',
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
      'workspace_github_pr_retarget',
      'workspace_github_pr_discussion',
      'workspace_github_pr_discussion_actions',
      'workspace_github_pr_file_diff',
      'workspace_github_pr_viewed_files',
      'workspace_github_pr_review_guide',
      'workspace_git_log_exclude_refs',
      'workspace_git_worktrees',
      ...(process.platform === 'linux'
        ? ['workspace_git_worktree_artifact_release']
        : []),
      'workspace_git_check_ignore',
      'workspace_input_history',
      'workspace_input_history_metadata',
      'workspace_mcp_restart',
      'session_recap',
      'session_recap_cached',
      'session_title_suggestion',
      'session_mod_rows',
      'session_generation',
      'workspace_generation',
      'workspace_generation_options',
      'session_btw',
      'session_btw_stream',
      'mcp_workspace_pool',
      'mcp_pool_restart',
      'auth_device_flow',
      'permission_mediation',
      'non_blocking_prompt',
      'caller_prompt_id',
      'session_language',
      'user_language_sync',
      'session_message_deletion',
      'session_rewind',
      'workspace_hooks',
      'session_hooks',
      'workspace_extensions',
      'session_branch',
      'session_branch_worktree',
      'workspace_reload',
      'workspace_model_reload',
      'channel_delivery',
      'scheduled_task_multi_delivery',
      'channel_control',
      'channel_management',
      'channel_delete_config_loss_convergence',
      'workspace_channel_observed_contacts',
      'dynamic_workspace_registration',
      'persistent_workspace_registration',
      'workspace_order',
      'workspace_display_name',
      'scratch_workspace_registration',
      ...(gitAvailableAtBoot ? ['git_workspace_clone'] : []),
      'workspace_runtime_removal',
      ...(nativeDirectoryPickerAtBoot ? ['native_directory_picker'] : []),
      'workspace_runtime',
      'workspace_directories',
      ...(localPathOpenAtBoot
        ? ['workspace_local_open', 'workspace_local_file_open']
        : []),
      ...(localTerminalOpenAtBoot ? ['workspace_local_terminal'] : []),
      'workspace_qualified_rest_core',
      'extension_management_v2',
      'extension_list_details',
      'extension_state',
      'extension_git_credentials',
      'extension_local_path_install',
      'local_extension_atomic_update_v1',
      'versioned_workspace_extensions',
      'workspace_persisted_transcript',
      'workspace_session_export',
      'workspace_session_bundle_export_v1',
      'workspace_session_bundle_export_files_v1',
      'workspace_session_import_v1',
      'workspace_session_import_files_v1',
      'workspace_session_transfer_v1',
      'workspace_archived_session_export',
      'workspace_session_live_state',
      'workspace_session_live_state_batch',
      'restart_recovery',
      'restart_recovery_dismiss',
      'workspace_session_metadata',
      'session_pr_refresh',
      'session_pr_actions',
      'session_pr_merge',
      'session_pr_retarget',
      'session_pr_unbind',
      'session_worktree_persistence_v1',
      'session_worktree_reset_v1',
      'session_worktree_restore_v1',
      'session_worktree_branch_v1',
      'session_worktree_handoff_v1',
      'session_move_v1',
      'session_move_worktree_v1',
      'voice_transcribe',
      'web_terminal',
      'session_search_stream',
      'session_automatic_memory_opt_out',
      'session_external_records',
      'scheduled_task_webhooks',
    ]);
  });

  it('mounts the legacy, workspace-qualified, and standalone title suggestion routes', async () => {
    const absentId = randomUUID();
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    };

    const legacyMissing = await fetch(
      `${base}/session/${absentId}/title/suggest`,
      { method: 'POST', headers, body: '{}' },
    );
    expect(legacyMissing.status).toBe(404);
    expect(await legacyMissing.json()).toMatchObject({
      code: 'session_not_found',
    });

    const invalidId = await fetch(`${base}/session/..%2Fescape/title/suggest`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(invalidId.status).toBe(400);
    expect(await invalidId.json()).toMatchObject({
      code: 'invalid_session_id',
    });

    const workspaceMissing = await fetch(
      `${base}/workspaces/${encodeURIComponent(REPO_ROOT)}/session/${absentId}/title/suggest`,
      { method: 'POST', headers, body: '{}' },
    );
    expect(workspaceMissing.status).toBe(404);
    expect(await workspaceMissing.json()).toMatchObject({
      code: 'session_not_found',
    });

    const standaloneBadBody = await fetch(
      `${base}/standalone/sessions/${absentId}/title/suggest`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ unexpected: true }),
      },
    );
    expect(standaloneBadBody.status).toBe(400);
    expect(await standaloneBadBody.json()).toMatchObject({
      code: 'invalid_request',
    });

    const standaloneMissing = await fetch(
      `${base}/standalone/sessions/${absentId}/title/suggest`,
      { method: 'POST', headers, body: '{}' },
    );
    expect(standaloneMissing.status).toBe(404);
    expect(await standaloneMissing.json()).toMatchObject({
      code: 'standalone_session_not_found',
    });
  });
});

describe('qwen serve — local Extension install', () => {
  it('installs an absolute daemon-local directory into managed storage', async () => {
    const source = path.join(homeDir, 'local-extension-source');
    mkdirSync(source, { recursive: true });
    writeFileSync(
      path.join(source, 'qwen-extension.json'),
      JSON.stringify({
        name: 'daemon-local-path-e2e',
        version: '1.0.0',
      }),
      'utf8',
    );

    const accepted = await client.installExtension({ source, consent: true });
    await expect
      .poll(
        async () =>
          (await client.extensionOperationStatus(accepted.operationId)).status,
        { timeout: 10_000 },
      )
      .toBe('succeeded');

    const operation = await client.extensionOperationStatus(
      accepted.operationId,
    );
    expect(operation.result).toMatchObject({
      status: 'installed',
      source,
      name: 'daemon-local-path-e2e',
    });
    const status = await client.workspaceExtensions();
    const installed = status.extensions.find(
      (extension) => extension.name === 'daemon-local-path-e2e',
    );
    expect(installed).toMatchObject({
      source,
      installType: 'local',
    });
    expect(installed?.path).not.toBe(source);
    expect(
      installed?.path.startsWith(
        `${path.join(homeDir, '.qwen', 'extensions')}${path.sep}`,
      ),
    ).toBe(true);
  });
});

describe('qwen serve — transcript paging route', () => {
  const getTranscript = (sessionId: string, query = '') =>
    fetch(`${base}/session/${sessionId}/transcript${query}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

  it('serves persisted transcript pages through the SDK helper', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-111111111111';
    writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'hello persisted transcript'),
      chatRecord(sessionId, 'a1', 'u1', 'hello from replay'),
    ]);

    const first = await client.getSessionTranscriptPage(sessionId, {
      limit: 1,
    });
    expect(first.sessionId).toBe(sessionId);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events.every((event) => event.type === 'session_update')).toBe(
      true,
    );
    expect(first.events.some((event) => 'id' in event)).toBe(false);

    const second = await client.getSessionTranscriptPage(sessionId, {
      cursor: first.nextCursor!,
      limit: 1,
    });
    expect(second.sessionId).toBe(sessionId);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeUndefined();
    expect(second.events.length).toBeGreaterThan(0);
    expect(
      second.events.every((event) => event.type === 'session_update'),
    ).toBe(true);
    expect(second.events.some((event) => 'id' in event)).toBe(false);
  });

  it('indexes and opens frozen turns through the real daemon owner path', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-111111111112';
    const filePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'first prompt'),
      chatRecord(sessionId, 'a1', 'u1', 'first answer'),
      chatRecord(sessionId, 'u2', 'a1', 'second prompt'),
      chatRecord(sessionId, 'a2', 'u2', 'second answer'),
    ]);

    const initial = await client.getSessionTurnIndexPage(sessionId, {
      limit: 10,
    });
    expect(initial.totalTurns).toBe(2);
    expect(initial.turns.map((turn) => turn.turnId)).toEqual(['u1', 'u2']);

    const anchored = await client.getSessionTranscriptPage(sessionId, {
      atRecordId: 'u2',
      snapshot: initial.snapshot,
      limit: 2,
    });
    expect(anchored.targetRecordId).toBe('u2');
    expect(anchored.hasOlder).toBe(true);

    appendFileSync(
      filePath,
      `${JSON.stringify(chatRecord(sessionId, 'u3', 'a2', 'third prompt'))}\n`,
      'utf8',
    );
    const frozen = await client.getSessionTurnIndexPage(sessionId, {
      snapshot: initial.snapshot,
      start: 0,
      limit: 10,
    });
    const fresh = await client.getSessionTurnIndexPage(sessionId, {
      limit: 10,
    });
    expect(frozen.totalTurns).toBe(2);
    expect(fresh.totalTurns).toBe(3);

    const tampered = `${initial.snapshot[0] === 'A' ? 'B' : 'A'}${initial.snapshot.slice(1)}`;
    await expect(
      client.getSessionTurnIndexPage(sessionId, {
        snapshot: tampered,
        start: 0,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'invalid_transcript_cursor' },
    } satisfies Partial<DaemonHttpError>);
  });

  it('maps transcript request validation errors through the real daemon', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-222222222222';
    writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'validation transcript'),
    ]);

    const invalidLimit = await getTranscript(sessionId, '?limit=0');
    expect(invalidLimit.status).toBe(400);
    await expect(invalidLimit.json()).resolves.toMatchObject({
      code: 'invalid_transcript_limit',
    });

    const invalidCursor = await getTranscript(
      sessionId,
      '?cursor=not-a-cursor',
    );
    expect(invalidCursor.status).toBe(400);
    await expect(invalidCursor.json()).resolves.toMatchObject({
      code: 'invalid_transcript_cursor',
    });

    const missing = await getTranscript('99999999-aaaa-bbbb-cccc-333333333333');
    expect(missing.status).toBe(404);
  });

  it('reads exact conflicts from active and maps archived/unavailable snapshots to 409', async () => {
    const archivedId = '99999999-aaaa-bbbb-cccc-444444444444';
    const archivedRecord = chatRecord(
      archivedId,
      'u1',
      null,
      'archived transcript',
    );
    writePersistedTranscript(archivedId, [archivedRecord], 'archived');
    const archived = await getTranscript(archivedId);
    expect(archived.status).toBe(409);
    await expect(archived.json()).resolves.toMatchObject({
      code: 'session_archived',
    });

    const conflictId = '99999999-aaaa-bbbb-cccc-555555555555';
    const activeConflictRecord = chatRecord(
      conflictId,
      'u1',
      null,
      'active conflicting transcript',
    );
    const archivedConflictRecord = chatRecord(
      conflictId,
      'u1',
      null,
      'archived conflicting transcript',
    );
    writePersistedTranscript(conflictId, [activeConflictRecord]);
    writePersistedTranscript(conflictId, [archivedConflictRecord], 'archived');
    const conflict = await getTranscript(conflictId);
    expect(conflict.status).toBe(200);
    const conflictBody = await conflict.json();
    expect(conflictBody).toMatchObject({
      sessionId: conflictId,
      hasMore: false,
    });
    expect(JSON.stringify(conflictBody)).toContain(
      'active conflicting transcript',
    );
    expect(JSON.stringify(conflictBody)).not.toContain(
      'archived conflicting transcript',
    );

    const unavailable = await getTranscript(
      '99999999-aaaa-bbbb-cccc-666666666666',
      '?cursor=stale',
    );
    expect(unavailable.status).toBe(409);
    await expect(unavailable.json()).resolves.toMatchObject({
      code: 'transcript_snapshot_unavailable',
    });
  });

  it('rejects oversized transcript snapshots with 413', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-777777777777';
    const filePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'oversized transcript'),
    ]);
    truncateSync(filePath, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);

    const response = await getTranscript(sessionId);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      code: 'transcript_too_large',
      maxBytes: SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
    });
  });

  afterAll(() => {
    // The persisted transcript fixtures above live in the daemon's project
    // `chats/` dir. Remove them so later suites (e.g. PATCH metadata's
    // listWorkspaceSessions readback) start from a clean session list: extra
    // persisted sessions widen a pre-existing listing race and flake them.
    const qwenHome = path.join(homeDir, '.qwen');
    const projectDir = Storage.runWithRuntimeBaseDir(qwenHome, REPO_ROOT, () =>
      new Storage(REPO_ROOT).getProjectDir(),
    );
    rmSync(path.join(projectDir, 'chats'), { recursive: true, force: true });
  });
});

describe('qwen serve — POST /session validation + concurrent coalescing', () => {
  it('rejects relative cwd', async () => {
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cwd: 'relative/path' }),
    });
    expect(res.status).toBe(400);
  });

  it('honors and reserves a normalized caller-supplied session ID', async () => {
    // Fresh id per attempt: vitest `retry` re-enters this body against the
    // same long-lived daemon, and a fixed id turns one timed-out create into
    // deterministic 409 session_id_conflict failures on every retry — the
    // session a failed attempt left live (or abandoned-but-later-registered)
    // still owns the reservation the retry's first POST collides with. The
    // ACP_INITIALIZE_TIMEOUT_MS note above names the load class.
    const requestedId = randomUUID().toUpperCase();
    const normalizedId = requestedId.toLowerCase();
    try {
      const created = await fetch(`${base}/session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          cwd: REPO_ROOT,
          sessionId: requestedId,
          sessionScope: 'single',
        }),
      });
      const createdBody = await created.json();
      expect(created.status, JSON.stringify(createdBody)).toBe(200);
      expect(createdBody).toMatchObject({
        sessionId: normalizedId,
        attached: false,
      });

      let conflict: unknown;
      try {
        await client.createOrAttachSession({
          workspaceCwd: REPO_ROOT,
          sessionId: normalizedId,
        });
      } catch (error) {
        conflict = error;
      }
      expect(conflict).toBeInstanceOf(DaemonHttpError);
      expect((conflict as DaemonHttpError).status).toBe(409);
      expect((conflict as DaemonHttpError).body).toMatchObject({
        code: 'session_id_conflict',
        sessionId: normalizedId,
      });

      await client.closeSession(normalizedId);

      const sdkRest = await client.createOrAttachSession({
        workspaceCwd: REPO_ROOT,
        sessionId: requestedId,
      });
      expect(sdkRest).toMatchObject({
        sessionId: normalizedId,
        attached: false,
      });
      await client.closeSession(normalizedId);

      const acpTransport = new AcpWsTransport(
        `ws://127.0.0.1:${port}/acp`,
        TOKEN,
      );
      const acpClient = new DaemonClient({
        baseUrl: base,
        token: TOKEN,
        transport: acpTransport,
      });
      try {
        const sdkAcp = await acpClient.createOrAttachSession({
          workspaceCwd: REPO_ROOT,
          sessionId: requestedId,
        });
        expect(sdkAcp).toMatchObject({ sessionId: normalizedId });
        await client.closeSession(normalizedId);
      } finally {
        acpClient.dispose();
      }

      const invalid = await fetch(`${base}/session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cwd: REPO_ROOT, sessionId: '../escape' }),
      });
      expect(invalid.status).toBe(400);
      await expect(invalid.json()).resolves.toMatchObject({
        code: 'invalid_session_id',
      });
    } finally {
      await client.closeSession(normalizedId).catch(() => undefined);
    }
  });

  it('two parallel POSTs same workspace coalesce to one session', async () => {
    const cwd = REPO_ROOT;
    const [a, b] = await Promise.all([
      client.createOrAttachSession({ workspaceCwd: cwd }),
      client.createOrAttachSession({ workspaceCwd: cwd }),
    ]);
    expect(a.sessionId).toBe(b.sessionId);
    // Exactly one of the two reports `attached: false` (the spawn owner).
    expect([a.attached, b.attached].sort()).toEqual([false, true]);
  });

  it('confirms real model-only startup and the cached model notification', async () => {
    const modelServiceId = 'qwen-startup-test(openai)';
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      startupConfig: { modelServiceId },
    });
    try {
      expect(session).toMatchObject({
        modelApplied: true,
        startupConfigApplied: { modelServiceId },
      });
      expect(session.startupConfigApplied).not.toHaveProperty(
        'reasoningEffort',
      );
      const status = await client.daemonStatus('full');
      expect(
        status.full?.sessions.find(
          (entry) => entry.sessionId === session.sessionId,
        )?.currentModelId,
      ).toBe(modelServiceId);
    } finally {
      await client.closeSession(session.sessionId);
    }
  });

  it('applies saved route preferences to idle and newly created tasks', async () => {
    const workspace = client.workspaceByCwd(REPO_ROOT);
    const { models } = await workspace.modelPreferences();
    const route = models.find((model) => model.name === 'Startup test');
    expect(route?.contextLimit).toBe(200_000);

    const key = route!.key;
    const startupConfig = { modelServiceId: 'qwen-startup-test(openai)' };
    const create = () =>
      client.createOrAttachSession({
        workspaceCwd: REPO_ROOT,
        sessionId: randomUUID(),
        startupConfig,
      });

    const first = await create();
    let secondId: string | undefined;
    try {
      await workspace.updateModelPreferences({
        scope: 'user',
        changes: [
          { key, contextWindow: 128_000, reasoning: { effort: 'high' } },
        ],
      });
      const second = await create();
      secondId = second.sessionId;
      expect(await client.sessionContextUsage(first.sessionId)).toMatchObject({
        usage: { contextWindowSize: 128_000 },
      });
      expect(await client.sessionContextUsage(second.sessionId)).toMatchObject({
        usage: { contextWindowSize: 128_000 },
      });
      const firstConfig = await client.sessionContext(
        first.sessionId,
        first.clientId,
      );
      const secondConfig = await client.sessionContext(
        second.sessionId,
        second.clientId,
      );
      expect(firstConfig.state.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ]),
      );
      expect(secondConfig.state.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ]),
      );
      const readback = await workspace.modelPreferences();
      expect(
        readback.models.find(({ key: modelKey }) => modelKey === key)?.values
          .user.reasoning?.effort,
      ).toBe('high');
    } finally {
      await workspace.updateModelPreferences({
        scope: 'user',
        changes: [{ key, contextWindow: null, reasoning: { effort: null } }],
      });
      await client.closeSession(first.sessionId);
      if (secondId) await client.closeSession(secondId);
    }
  });

  it('applies high over shared none and tears down only rejected startup selections', async () => {
    const modelServiceId = 'qwen-startup-test(openai)';
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      startupConfig: { modelServiceId, reasoningEffort: 'high' },
    });
    try {
      expect(session.startupConfigApplied).toEqual({
        modelServiceId,
        reasoningEffort: 'high',
        effectiveReasoning: { state: 'enabled', effort: 'high' },
      });
      const context = await client.sessionContext(
        session.sessionId,
        session.clientId,
      );
      expect(context.state.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ]),
      );
    } finally {
      await client.closeSession(session.sessionId);
    }
    const sessionId = randomUUID();
    const failed = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cwd: REPO_ROOT,
        sessionId,
        startupConfig: { modelServiceId, reasoningEffort: 'max' },
      }),
    });
    const failureBody = await failed.json();
    expect(failed.status, JSON.stringify(failureBody)).toBe(422);
    expect(failureBody).toMatchObject({
      code: 'startup_config_rejected',
    });
    const missing = await fetch(`${base}/session/${sessionId}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(missing.status).toBe(404);
  });

  it.each([
    { saved: 'none', first: 'picker' },
    { saved: undefined, first: 'picker' },
    { saved: undefined, first: 'persist' },
    { saved: undefined, first: 'command' },
  ] as const)(
    'remembers the last reasoning effort per model with default $saved and $first first',
    async ({ saved, first }) => {
      const settingsPath = path.join(homeDir, '.qwen', 'settings.json');
      const original = readFileSync(settingsPath, 'utf-8');
      writeFileSync(
        settingsPath,
        JSON.stringify({
          ...JSON.parse(original),
          model: { reasoningEffort: saved },
        }),
      );
      const sessions: string[] = [];
      const create = async () => {
        const session = await client.createOrAttachSession({
          workspaceCwd: REPO_ROOT,
          sessionScope: 'thread',
          startupConfig: { modelServiceId: 'qwen-startup-test(openai)' },
        });
        sessions.push(session.sessionId);
        return session;
      };
      const readOptions = async (session: Awaited<ReturnType<typeof create>>) =>
        (await client.sessionContext(session.sessionId, session.clientId)).state
          .configOptions;
      const option = (value: string) =>
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: value,
          }),
        ]);
      const readSavedModelPreference = () => {
        const prefs = JSON.parse(readFileSync(settingsPath, 'utf-8')).model
          ?.preferences as
          | Record<
              string,
              { reasoning?: { enabled?: boolean; effort?: string } }
            >
          | undefined;
        const entry = Object.entries(prefs ?? {}).find(([key]) =>
          key.includes('qwen-startup-test'),
        );
        return entry?.[1]?.reasoning;
      };
      const choose = async (
        session: Awaited<ReturnType<typeof create>>,
        entry: 'picker' | 'persist' | 'command',
        value: 'high' | 'low',
      ) => {
        if (entry === 'picker' || entry === 'persist') {
          const result = await client.setSessionConfigOption(
            session.sessionId,
            'reasoning_effort',
            value,
            entry === 'picker'
              ? { clientId: session.clientId, persistModelPreference: true }
              : { clientId: session.clientId, persist: true },
          );
          expect(result).toMatchObject({
            configOptions: option(value),
            persisted: true,
          });
        } else {
          const signal = AbortSignal.timeout(15_000);
          const accepted = await client.promptNonBlocking(
            session.sessionId,
            { prompt: [{ type: 'text', text: `/effort ${value}` }] },
            signal,
            session.clientId,
          );
          if (!isNonBlockingAccepted(accepted)) {
            throw new Error('Expected a non-blocking prompt receipt');
          }
          const updates: unknown[] = [];
          let completion;
          for await (const event of client.subscribeEvents(session.sessionId, {
            signal,
            clientId: session.clientId,
            lastEventId: accepted.lastEventId,
            epoch: accepted.eventEpoch,
          })) {
            if (event.type === 'session_update') updates.push(event.data);
            if (event.type === 'turn_complete' || event.type === 'turn_error') {
              completion = event;
              break;
            }
          }
          expect(completion).toMatchObject({
            type: 'turn_complete',
            data: { promptId: accepted.promptId, stopReason: 'end_turn' },
          });
          expect(updates).toContainEqual(
            expect.objectContaining({
              update: expect.objectContaining({
                sessionUpdate: 'config_option_update',
                configOptions: option(value),
                _meta: expect.objectContaining({
                  'qwenCode/reasoningSelectionPersisted': true,
                }),
              }),
            }),
          );
        }
      };

      try {
        const firstTask = await create();
        const secondTask = await create();
        await choose(firstTask, first, 'high');
        expect(readSavedModelPreference()).toEqual({ effort: 'high' });

        await choose(
          secondTask,
          first === 'picker' ? 'command' : 'picker',
          'low',
        );
        await expect(readOptions(firstTask)).resolves.toEqual(option('high'));
        await expect(readOptions(secondTask)).resolves.toEqual(option('low'));
        expect(readSavedModelPreference()).toEqual({ effort: 'low' });
        await expect(readOptions(await create())).resolves.toEqual(
          option('low'),
        );
      } finally {
        writeFileSync(settingsPath, original);
        for (const sessionId of sessions) {
          await client.closeSession(sessionId);
        }
      }
    },
  );

  it('rolls back rejected standalone startup so its caller id can be reused', async () => {
    const sessionId = randomUUID();
    const modelServiceId = 'qwen-startup-test(openai)';
    await expect(
      client.createStandaloneSession({
        sessionId,
        startupConfig: { modelServiceId, reasoningEffort: 'max' },
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: { code: 'startup_config_rejected' },
    });
    await expect(client.getStandaloneSession(sessionId)).rejects.toMatchObject({
      status: 404,
    });
    const retried = await client.createStandaloneSession({
      sessionId,
      startupConfig: { modelServiceId, reasoningEffort: 'high' },
    });
    try {
      expect(retried).toMatchObject({
        sessionId,
        modelApplied: true,
        startupConfigApplied: { modelServiceId, reasoningEffort: 'high' },
      });
    } finally {
      await client.closeSession(sessionId);
    }
  });

  it('bad modelServiceId keeps the session alive on the default model', async () => {
    // Per #3889 review A05Ym: when the requested model is rejected at
    // create-session time, the session stays operational on the
    // agent's default model. The caller gets a sessionId they can
    // retry the model switch against (via POST /session/:id/model).
    // Tearing the session down on model-switch failure would force
    // the caller into a 500 with no way to recover. The
    // `model_switch_failed` SSE event is the visible failure signal.
    //
    // Use REPO_ROOT (the daemon's bound workspace) — under #3803 §02
    // any other cwd would return 400 workspace_mismatch before the
    // session is even spawned.
    const cwd = REPO_ROOT;
    const session = await client.createOrAttachSession({
      workspaceCwd: cwd,
      modelServiceId: 'definitely-not-a-real-model',
    });
    expect(session.sessionId).toBeTypeOf('string');
    // `attached` may be true or false depending on whether earlier
    // tests in this file already created a REPO_ROOT session. The
    // shape of the response is what matters here (sessionId present,
    // listWorkspaceSessions sees it).
    expect(typeof session.attached).toBe('boolean');
    const sessions = await client.listWorkspaceSessions(cwd);
    expect(sessions.some((s) => s.sessionId === session.sessionId)).toBe(true);
    // No teardown — Stage 1 has no DELETE /session route, and the
    // session persists in `byId` until daemon shutdown.
  });

  it('rejects cross-workspace cwd with 400 workspace_mismatch (#3803 §02)', async () => {
    // The daemon is bound to REPO_ROOT (via `--workspace` in beforeAll).
    // A POST /session with `cwd: '/tmp'` (or any other absolute path
    // that doesn't canonicalize to REPO_ROOT) must reject with 400
    // `workspace_mismatch`, carrying both paths in the body so an
    // orchestrator-aware client can spawn / route to the right
    // daemon.
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cwd: '/tmp' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      code?: string;
      boundWorkspace?: string;
      requestedWorkspace?: string;
    };
    expect(body.code).toBe('workspace_mismatch');
    expect(body.boundWorkspace).toBe(REPO_ROOT);
    // The bridge canonicalizes the requested cwd via `realpathSync.native`
    // so the response carries the on-disk canonical form, NOT the literal
    // we POSTed. On macOS `/tmp` is a symlink to `/private/tmp`, so the
    // hardcoded `/tmp` literal would diverge there. Resolve the same way
    // the bridge does to keep the assertion portable.
    expect(body.requestedWorkspace).toBe(realpathSync.native('/tmp'));
  });

  it('omits cwd → falls back to bound workspace (#3803 §02)', async () => {
    // The route accepts an empty body and falls back to the daemon's
    // bound workspace. Asserting this end-to-end through a real
    // daemon process verifies the runQwenServe → createServeApp →
    // bridge plumbing for the fallback path.
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const session = (await res.json()) as {
      sessionId?: string;
      workspaceCwd?: string;
    };
    expect(session.workspaceCwd).toBe(REPO_ROOT);
  });

  it('GET /capabilities surfaces workspaceCwd (#3803 §02)', async () => {
    const caps = await client.capabilities();
    expect(caps.workspaceCwd).toBe(REPO_ROOT);
  });
});

describe('qwen serve — POST /permission/:requestId validation', () => {
  it('400 on empty optionId', async () => {
    const res = await fetch(`${base}/permission/req-1`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        outcome: { outcome: 'selected', optionId: '' },
      }),
    });
    expect(res.status).toBe(400);
  });

  it('400 on missing optionId', async () => {
    const res = await fetch(`${base}/permission/req-1`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ outcome: { outcome: 'selected' } }),
    });
    expect(res.status).toBe(400);
  });

  it('404 when valid vote targets unknown requestId', async () => {
    const res = await fetch(`${base}/permission/never-existed`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        outcome: { outcome: 'selected', optionId: 'allow' },
      }),
    });
    expect(res.status).toBe(404);
  });
});

describe('qwen serve — SSE Content-Type guard (SDK side)', () => {
  it('throws DaemonHttpError when upstream returns 200 + JSON', async () => {
    const ghostFetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const ghost = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: ghostFetch,
    });
    let threw: unknown = null;
    try {
      const it2 = ghost.subscribeEvents('s-1');
      await it2.next();
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(DaemonHttpError);
    expect((threw as DaemonHttpError).message).toMatch(/text\/event-stream/);
  });
});

describe('qwen serve — Last-Event-ID strict parsing', () => {
  it('malformed Last-Event-ID accepted but ignored', async () => {
    // Spawn a session so /events has somewhere to attach.
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
    });
    const res = await fetch(`${base}/session/${session.sessionId}/events`, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'text/event-stream',
        'Last-Event-ID': '1abc',
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    await res.body?.cancel();
  });
});

describe('qwen serve — cancel + list', () => {
  it('cancel called twice does not throw', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
    });
    await client.cancel(session.sessionId);
    await client.cancel(session.sessionId);
  });

  it('listWorkspaceSessions returns the live session with metadata', async () => {
    await client.createOrAttachSession({ workspaceCwd: REPO_ROOT });
    const sessions = await client.listWorkspaceSessions(REPO_ROOT);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(
      sessions.every((s: DaemonSessionSummary) => s.workspaceCwd === REPO_ROOT),
    ).toBe(true);
    const first = sessions[0]!;
    expect(first.createdAt).toBeDefined();
    expect(typeof first.createdAt).toBe('string');
    expect(typeof first.clientCount).toBe('number');
    expect(typeof first.hasActivePrompt).toBe('boolean');
  });
});

describe('qwen serve — GET /goals', () => {
  const getGoals = async () => {
    const res = await fetch(`${base}/goals`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    return { status: res.status, body: await res.json() };
  };

  it('returns an empty, versioned list when no session has a goal', async () => {
    const { status, body } = await getGoals();
    expect(status).toBe(200);
    expect(body).toEqual({ v: 1, goals: [], droppedCount: 0 });
  });

  it('probes each live session over the bridge without reporting a goal', async () => {
    // The real round trip: serve -> bridge -> `sessionGoalGet` ext method in
    // the `qwen --acp` child -> back. A live session with no `/goal` must come
    // back as "no goal" rather than an error or a phantom entry.
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    try {
      const { status, body } = await getGoals();
      expect(status).toBe(200);
      // `droppedCount: 0` is the load-bearing half: it proves the ext-method
      // probe actually reached the child. A dropped probe would also yield an
      // empty `goals`, so that alone cannot tell success from a silent failure.
      expect(body).toEqual({ v: 1, goals: [], droppedCount: 0 });
    } finally {
      await client.closeSession(session.sessionId);
    }
  });

  it('requires the bearer token', async () => {
    const res = await fetch(`${base}/goals`);
    expect(res.status).toBe(401);
  });
});

describe('qwen serve — DELETE /session/:id', () => {
  it('204 on explicit close', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    await client.closeSession(session.sessionId);
    const sessions = await client.listWorkspaceSessions(REPO_ROOT);
    expect(
      sessions.some(
        (s: DaemonSessionSummary) => s.sessionId === session.sessionId,
      ),
    ).toBe(false);
  });

  it('204 on double close (idempotent via 404 absorption)', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    await client.closeSession(session.sessionId);
    await client.closeSession(session.sessionId);
  });
});

describe('qwen serve — session approval-mode recovery', () => {
  it('restores Full Access, explicit overrides, and Plan execution mode after cold load', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
      sourceType: 'approval-mode-persistence-test',
      sourceId: `cold-load-${Date.now()}`,
    });
    expect(session.clientId).toBeTypeOf('string');
    expect(session.sourcePersisted).toBe(true);

    try {
      const waitUntilClosed = async () => {
        await expect
          .poll(
            async () => {
              try {
                await client.sessionStatus(session.sessionId);
                return false;
              } catch (error) {
                return error instanceof DaemonHttpError && error.status === 404;
              }
            },
            { timeout: 15_000 },
          )
          .toBe(true);
      };
      await client.setSessionApprovalMode(session.sessionId, 'yolo');
      await client.closeSession(session.sessionId);
      await waitUntilClosed();

      const restored = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      expect(restored.attached).toBe(false);
      const modes = restored.state.modes as { currentModeId?: string };
      const configOptions = restored.state.configOptions as Array<{
        id: string;
        currentValue: string;
      }>;

      expect(modes.currentModeId).toBe('yolo');
      expect(
        configOptions.find((option) => option.id === 'mode'),
      ).toMatchObject({ currentValue: 'yolo' });

      await client.reload({ clientId: restored.clientId });
      const afterReload = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      expect(
        (afterReload.state.modes as { currentModeId?: string }).currentModeId,
      ).toBe('yolo');
      await client.detachSession(session.sessionId, afterReload.clientId);

      expect(restored.clientId).toBeTypeOf('string');
      await client.closeSession(session.sessionId);
      await waitUntilClosed();
      const overridden = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
        approvalMode: 'default',
      });
      expect(overridden.attached).toBe(false);
      expect(
        (overridden.state.modes as { currentModeId?: string }).currentModeId,
      ).toBe('default');

      expect(overridden.clientId).toBeTypeOf('string');
      await client.closeSession(session.sessionId);
      await waitUntilClosed();
      const restoredOverride = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      expect(restoredOverride.attached).toBe(false);
      expect(
        (restoredOverride.state.modes as { currentModeId?: string })
          .currentModeId,
      ).toBe('default');

      await client.setSessionApprovalMode(session.sessionId, 'yolo');
      await client.setSessionApprovalMode(session.sessionId, 'yolo', {
        planMode: true,
      });
      await client.setSessionApprovalMode(session.sessionId, 'auto-edit', {
        planMode: true,
      });
      expect(restoredOverride.clientId).toBeTypeOf('string');
      await client.closeSession(session.sessionId);
      await waitUntilClosed();

      const restoredPlan = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      expect(restoredPlan.attached).toBe(false);
      const planModes = restoredPlan.state.modes as {
        currentModeId?: string;
        _meta?: { planExecutionMode?: string };
      };
      expect(planModes.currentModeId).toBe('plan');
      expect(planModes._meta?.planExecutionMode).toBe('auto-edit');
    } finally {
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 45_000);
});

describe('qwen serve — PATCH /session/:id/metadata', () => {
  it('updates displayName', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    await client.updateSessionMetadata(session.sessionId, {
      displayName: 'Integration Test Session',
    });
    const sessions = await client.listWorkspaceSessions(REPO_ROOT);
    const updated = sessions.find(
      (s: DaemonSessionSummary) => s.sessionId === session.sessionId,
    );
    expect(updated?.displayName).toBe('Integration Test Session');
    await client.closeSession(session.sessionId);
  });

  it('400 on non-string displayName', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    const res = await fetch(`${base}/session/${session.sessionId}/metadata`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 42 }),
    });
    expect(res.status).toBe(400);
    await client.closeSession(session.sessionId);
  });
});

describe('qwen serve — POST /session/:id/continue', () => {
  // Real-daemon wiring check for the continuation lifecycle path
  // (route → bridge.continueSession → control method → agent
  // continueLastTurn). Model-free: a fresh session has no interrupted turn,
  // so the pre-check rejects and no continuation turn is dispatched — the
  // happy/reject path that exercises the full HTTP round-trip.
  it('returns accepted:false on a session with no interrupted turn', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    const res = await fetch(`${base}/session/${session.sessionId}/continue`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accepted: false,
      interruption: 'none',
    });
    await client.closeSession(session.sessionId);
  });
});

describe('qwen serve — prompt clientId admission', () => {
  // Validates the three real-daemon behaviors that DaemonSessionClient's
  // clientId self-heal relies on (see
  // docs/design/2026-06-24-daemon-clientid-self-heal-design.md).
  // Model-free: prompt admission (where invalid_client_id is decided) runs
  // before any model call, so promptNonBlocking returns 202 on acceptance
  // without reaching the (unreachable, fake) model.
  it('rejects an unregistered prompt clientId and re-registers via resume', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    const prompt = { prompt: [{ type: 'text', text: 'hi' }] };

    // (1) An unregistered clientId (e.g. one held across a daemon restart) is
    //     rejected at admission with 400 invalid_client_id — the exact signal
    //     the SDK self-heals on.
    const rejected = await client
      .promptNonBlocking(
        session.sessionId,
        prompt,
        undefined,
        'client-never-registered',
      )
      .catch((err: unknown) => err);
    expect(rejected).toBeInstanceOf(DaemonHttpError);
    expect((rejected as DaemonHttpError).status).toBe(400);
    expect((rejected as DaemonHttpError).body).toMatchObject({
      code: 'invalid_client_id',
    });

    // (2) resume re-registers and mints a fresh, valid clientId.
    const reattached = await client.resumeSession(session.sessionId, {
      workspaceCwd: REPO_ROOT,
    });
    expect(reattached.clientId).toBeTypeOf('string');
    expect(reattached.clientId).not.toBe('client-never-registered');

    // (3) Retrying admission with the fresh clientId is accepted (202),
    //     proving reattach + retry recovers the turn end-to-end.
    const accepted = await client.promptNonBlocking(
      session.sessionId,
      prompt,
      undefined,
      reattached.clientId,
    );
    expect(accepted).toMatchObject({ promptId: expect.any(String) });

    // The accepted turn dispatches to the unreachable fake model
    // asynchronously; cancel so nothing lingers past the test.
    await client.cancel(session.sessionId, reattached.clientId).catch(() => {});
    await client.closeSession(session.sessionId);
  });
});

describe('qwen serve — archive coordinator over real HTTP', () => {
  it('preserves original transcript records through real HTTP archive and unarchive', async () => {
    const sessionIds = [randomUUID(), randomUUID()];
    // Titles unique per attempt keep unarchive off its retitle-on-collision
    // path, which legitimately appends a custom_title record to the restored
    // transcript; a retried attempt would otherwise collide with the previous
    // attempt's restored sessions.
    const titles = sessionIds.map((sessionId) => `archive me ${sessionId}`);
    const activePaths = sessionIds.map((sessionId, index) =>
      writePersistedTranscript(sessionId, [
        chatRecord(sessionId, 'u-1', null, titles[index]!),
        chatRecord(sessionId, 'a-1', 'u-1', 'assistant reply to preserve'),
        {
          uuid: 'system-1',
          parentUuid: 'a-1',
          sessionId,
          timestamp: '2026-07-08T00:00:02.000Z',
          type: 'system',
          subtype: 'custom_title',
          cwd: REPO_ROOT,
          version: '1.0.0',
          systemPayload: {
            customTitle: titles[index]!,
            titleSource: 'auto',
          },
        },
      ]),
    );
    const archivedPaths = activePaths.map((activePath) =>
      path.join(path.dirname(activePath), 'archive', path.basename(activePath)),
    );
    const transcriptBytes = activePaths.map((activePath) =>
      readFileSync(activePath),
    );

    const archived = await client.archiveSessionsData(sessionIds, {
      requireIdle: false,
    });
    expect(archived.archived).toEqual(sessionIds);
    expect(archived.errors).toEqual([]);
    for (const [index, activePath] of activePaths.entries()) {
      expect(existsSync(activePath)).toBe(false);
      expect(existsSync(archivedPaths[index]!)).toBe(true);
      expect(readFileSync(archivedPaths[index]!)).toEqual(
        transcriptBytes[index],
      );
    }

    const unarchived = await client.unarchiveSessionsData(sessionIds);
    expect(unarchived.unarchived).toEqual(sessionIds);
    expect(unarchived.errors).toEqual([]);
    for (const [index, activePath] of activePaths.entries()) {
      expect(existsSync(activePath)).toBe(true);
      expect(existsSync(archivedPaths[index]!)).toBe(false);
      expect(readFileSync(activePath)).toEqual(transcriptBytes[index]);
    }
    expect(
      (await fetch(`${base}/health`)).status,
      'daemon remains healthy after both batches',
    ).toBe(200);
  });

  it('refuses a dangling sidecar symlink over real HTTP and leaves the transcript active', async () => {
    const sessionId = randomUUID();
    const activePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u-1', null, 'do not archive'),
    ]);
    const sidecarPath = activePath.replace(/\.jsonl$/, '.worktree.json');
    symlinkSync(path.join(homeDir, 'missing-sidecar-target'), sidecarPath);
    const archivedPath = path.join(
      path.dirname(activePath),
      'archive',
      path.basename(activePath),
    );

    const result = await client.archiveSessionsData([sessionId], {
      requireIdle: false,
    });

    expect(result.archived).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({
        sessionId,
        error: expect.stringContaining('unsafe sidecar file type'),
      }),
    ]);
    expect(existsSync(activePath)).toBe(true);
    expect(existsSync(archivedPath)).toBe(false);
  });

  // Serve defers the first sweep by 30s. A focused test can reach this
  // prerequisite immediately after boot, before any other route ran.
  async function waitForInitialRetentionSweep() {
    await expect
      .poll(() => daemonStderr, { timeout: 45_000 })
      .toMatch(
        /retention candidates|worktree retention (?:preserved state|paused)/,
      );
  }

  it('warns and unlinks a dangling sidecar symlink on real HTTP delete', async () => {
    // Wait for the boot-time retention sweep to finish before planting the
    // dangling symlink so the preserve warning below can only come from
    // POST /sessions/delete, not from the background startup sweep.
    await waitForInitialRetentionSweep();

    const sessionId = randomUUID();
    const activePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u-1', null, `delete dangling ${sessionId}`),
    ]);
    const sidecarPath = activePath.replace(/\.jsonl$/, '.worktree.json');
    symlinkSync(
      path.join(homeDir, 'missing-delete-sidecar-target'),
      sidecarPath,
    );

    const stderrStart = daemonStderr.length;
    const result = await client.deleteSessionsData([sessionId]);

    expect(result.removed).toEqual([sessionId]);
    expect(result.errors).toEqual([]);
    expect(existsSync(activePath)).toBe(false);
    expect(lstatSync(sidecarPath, { throwIfNoEntry: false })).toBeUndefined();
    await expect
      .poll(() => daemonStderr.slice(stderrStart), { timeout: 5_000 })
      .toContain(
        `worktree cleanup preserved checkout action=delete session="${sessionId}" reason="unreadable sidecar (unsafe sidecar file type)"`,
      );
  });

  it('logs worktree sidecar unlink failures to daemon stderr on real HTTP delete', async () => {
    await waitForInitialRetentionSweep();

    const sessionId = randomUUID();
    const activePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u-1', null, `delete eisdir ${sessionId}`),
    ]);
    const sidecarPath = activePath.replace(/\.jsonl$/, '.worktree.json');
    // A directory at the sidecar path makes unlinkSync fail on every platform
    // (EISDIR / EPERM), even under root or Windows.
    mkdirSync(sidecarPath);

    try {
      const stderrStart = daemonStderr.length;
      const result = await client.deleteSessionsData([sessionId]);

      expect(result.removed).toEqual([sessionId]);
      expect(result.errors).toEqual([]);
      expect(existsSync(activePath)).toBe(false);
      expect(lstatSync(sidecarPath, { throwIfNoEntry: false })).toBeDefined();
      await expect
        .poll(() => daemonStderr.slice(stderrStart), { timeout: 5_000 })
        .toMatch(
          new RegExp(
            `qwen serve: worktree sidecar not removed: .*${sessionId}\\.worktree\\.json`,
          ),
        );
    } finally {
      rmSync(sidecarPath, { recursive: true, force: true });
    }
  });
});
