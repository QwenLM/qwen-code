/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import request from 'supertest';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executionSandboxPolicyBinding,
  InvalidExecutionSandboxConfigError,
  SERVE_EXECUTION_SANDBOX_BINDING_ENV,
  type ExecutionSandboxSettings,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  sessionModelRequest,
  applyServeSandboxWsRoutes,
  assertServeExecutionSandboxPolicyMatches,
  assertServeExecutionSandboxStartupAllowed,
  createServeExecutionSandboxController,
  getServeSandboxSessionRequestError,
  guardServeSandboxChannelSpawns,
  isServeExecutionSandboxHttpRequestAllowed,
  isServeSandboxAcpMethodAllowed,
  SANDBOX_DELEGATED_WRITE_MESSAGE,
  SANDBOX_WEB_TERMINAL_MESSAGE,
} from './guards.js';
import type { ServeOptions } from '../types.js';
import type { ExtraWsRoute } from '../acp-http/index.js';
import type { AcpChannel } from '@qwen-code/acp-bridge/channel';
import { createBridgeFileSystemAdapter } from '../bridge-file-system-adapter.js';
import { createWorkspaceFileSystemFactory } from '../fs/index.js';
import { createServeApp } from '../server.js';
import {
  getAdvertisedServeFeatures,
  type AdvertiseFeatureToggles,
} from '../capabilities.js';
import {
  currentServeFeaturesForRunQwenServe,
  runQwenServe,
} from '../run-qwen-serve.js';
import { QWEN_META_KEY } from '../acp-http/json-rpc.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';

const WORKSPACE_WRITE_POLICY: ExecutionSandboxSettings = {
  backend: 'bwrap',
  filesystem: 'workspace-write',
  network: 'closed',
};

const READ_ONLY_POLICY: ExecutionSandboxSettings = {
  backend: 'bwrap',
  filesystem: 'read-only',
  network: 'closed',
};

// Landlock cannot enforce `network: closed`, and non-Linux hosts reject the
// policy outright, so the real probe fails closed on this policy everywhere.
const LANDLOCK_CLOSED_NETWORK_POLICY: ExecutionSandboxSettings = {
  backend: 'landlock',
  filesystem: 'workspace-write',
  network: 'closed',
};

function makeFakeBridge(): AcpSessionBridge {
  const rewindSession = vi.fn(async () => ({
    rewound: true,
    filesChanged: [],
    filesFailed: [],
  }));
  const spawnOrAttach = vi.fn(async () => ({
    sessionId: 'sess-1',
    clientId: 'client-1',
    attached: true,
    workspaceCwd: '/tmp',
    created: true,
  }));
  const getSessionSummary = vi.fn(() => ({
    sessionId: 'sess-1',
    workspaceCwd: '/tmp',
    status: 'idle',
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    attachedClients: 1,
    hasActivePrompt: false,
  }));
  return {
    spawnOrAttach,
    loadSession: vi.fn(),
    resumeSession: vi.fn(),
    killSession: vi.fn(async () => {}),
    detachClient: vi.fn(async () => {}),
    prompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
    cancel: vi.fn(async () => {}),
    setMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => ({})),
    rewindSession,
    getRewindSnapshots: vi.fn(async () => ({ snapshots: [] })),
    getSessionSummary,
    listSessions: vi.fn(() => []),
    listWorkspaceSessions: vi.fn(() => []),
    getLiveAndPendingSessionIds: vi.fn(() => []),
    subscribe: vi.fn(() => () => {}),
    subscribeWorkspace: vi.fn(() => () => {}),
    publishWorkspaceEvent: vi.fn(),
    respondToPermission: vi.fn(() => true),
    preheat: vi.fn(async () => {}),
    getHealth: vi.fn(() => ({
      alive: true,
      sessions: 0,
      pid: 1234,
    })),
    close: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    forceKill: vi.fn(async () => {}),
    permissionPolicy: 'first_writer',
    ownsSession: vi.fn(() => true),
  } as unknown as AcpSessionBridge;
}

it('overrides model persistence only in the sandbox and keeps other metadata', () => {
  const body = {
    _meta: { [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true, caller: 'test' },
  };
  expect(
    sessionModelRequest(WORKSPACE_WRITE_POLICY, 's', 'm', body)._meta,
  ).toEqual({
    [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
    caller: 'test',
  });
  expect(sessionModelRequest(undefined, 's', 'm', body)._meta).toEqual({
    [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
    caller: 'test',
  });
});

describe('serve execution-sandbox guards', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-sandbox-guard-'));
    tempDirs.push(dir);
    return fs.realpathSync(dir);
  }

  describe('startup option validation', () => {
    it('allows standard qwen serve and VS Code Companion options', () => {
      expect(() =>
        assertServeExecutionSandboxStartupAllowed({
          profile: 'default',
          experimentalLsp: false,
          experimentalPairedEngines: false,
          clientMcpOverWs: false,
          cdpTunnelOverWs: false,
          enableSessionShell: false,
        }),
      ).not.toThrow();
    });

    it.each([
      ['hosted-harness', { profile: 'hosted-harness' as const }, {}],
      ['paired engines', { experimentalPairedEngines: true }, {}],
      [
        'required external tool guard',
        {
          externalToolGuard: {
            mode: 'required' as const,
            endpoint: 'http://127.0.0.1:9999',
            token: 'guard-token',
          },
        },
        {},
      ],
      ['--experimental-lsp', { experimentalLsp: true }, {}],
      ['tools.lspEnabled', {}, { lspEnabled: true }],
      ['clientMcpOverWs', { clientMcpOverWs: true }, {}],
      ['cdpTunnelOverWs', { cdpTunnelOverWs: true }, {}],
      ['enableSessionShell', { enableSessionShell: true }, {}],
      ['channels', { channelSelection: { mode: 'all' as const } }, {}],
      ['standbyOnly', { standbyOnly: true }, {}],
      ['standbyPoolSize', { standbyPoolSize: 1 }, {}],
      ['standbyReplenish', { standbyReplenish: 'idle' as const }, {}],
      ['managedLocalWeb', {}, { managedLocalWeb: true }],
      ['SSH workspace', {}, { sshWorkspace: true }],
      ['localControl', {}, { localControl: true }],
      ['agentHostJoin', {}, { agentHostJoin: true }],
    ])('rejects incompatible startup option: %s', (_label, opts, extra) => {
      expect(() =>
        assertServeExecutionSandboxStartupAllowed(opts, extra),
      ).toThrow(InvalidExecutionSandboxConfigError);
    });
  });

  describe('policy pinning', () => {
    it('accepts matching policies and rejects drift', () => {
      expect(() =>
        assertServeExecutionSandboxPolicyMatches(
          WORKSPACE_WRITE_POLICY,
          { ...WORKSPACE_WRITE_POLICY },
          'test',
        ),
      ).not.toThrow();
      expect(() =>
        assertServeExecutionSandboxPolicyMatches(
          WORKSPACE_WRITE_POLICY,
          undefined,
          'test',
        ),
      ).toThrow(InvalidExecutionSandboxConfigError);
      expect(() =>
        assertServeExecutionSandboxPolicyMatches(
          WORKSPACE_WRITE_POLICY,
          READ_ONLY_POLICY,
          'test',
        ),
      ).toThrow(InvalidExecutionSandboxConfigError);
      expect(() =>
        assertServeExecutionSandboxPolicyMatches(
          undefined,
          WORKSPACE_WRITE_POLICY,
          'test',
        ),
      ).toThrow(InvalidExecutionSandboxConfigError);
    });
  });

  describe('HTTP route allowlist', () => {
    it.each([
      ['GET', '/health'],
      ['GET', '/capabilities'],
      ['GET', '/file'],
      ['GET', '/workspaces/ws1/file'],
      ['GET', '/workspace/settings'],
      ['GET', '/workspace/models'],
      ['GET', '/workspace/model-preferences'],
      ['GET', '/workspaces/ws1/model-preferences'],
      ['GET', '/workspace/auth/providers'],
      ['GET', '/workspace/trust'],
      ['GET', '/daemon/logs'],
      ['POST', '/session'],
      ['POST', '/session/sess-1/prompt'],
      ['POST', '/session/sess-1/permission/req-1'],
      ['GET', '/session/sess-1/events'],
      ['GET', '/session/sess-1/context-usage'],
      ['POST', '/acp'],
      ['GET', '/acp'],
      ['POST', '/workspaces/ws1/acp'],
    ])('allows %s %s', (method, reqPath) => {
      expect(isServeExecutionSandboxHttpRequestAllowed(method, reqPath)).toBe(
        true,
      );
    });

    it.each([
      ['POST', '/file/write'],
      ['POST', '/file/edit'],
      ['POST', '/file/upload'],
      ['POST', '/workspaces/ws1/file/write'],
      ['POST', '/workspaces/ws1/file/delete'],
      ['POST', '/workspaces/ws1/directory/create'],
      ['POST', '/session/sess-1/shell'],
      ['POST', '/session/sess-1/cd'],
      ['POST', '/session/sess-1/branch'],
      ['POST', '/session/sess-1/fork'],
      ['POST', '/session/sess-1/move'],
      ['POST', '/session/sess-1/sub-sessions'],
      ['GET', '/session/sess-1/rewind/snapshots'],
      ['POST', '/session/sess-1/rewind'],
      ['GET', '/session/sess-1/lsp'],
      ['GET', '/session/sess-1/hooks'],
      ['POST', '/session/sess-1/mcp-app/tools/call'],
      ['POST', '/workspace/settings'],
      ['DELETE', '/workspace/settings'],
      ['POST', '/language'],
      ['POST', '/workspaces/ws1/language'],
      ['POST', '/workspace/auth/provider'],
      ['PATCH', '/workspace/models'],
      ['DELETE', '/workspace/models'],
      ['PATCH', '/workspace/model-preferences'],
      ['PATCH', '/workspaces/ws1/model-preferences'],
      ['POST', '/workspace/trust/grant'],
      ['POST', '/workspace/permissions'],
      ['POST', '/workspace/tools/write_file/enable'],
      ['GET', '/workspace/git'],
      ['GET', '/workspace/git/diff'],
      ['GET', '/workspace/mcp'],
      ['POST', '/workspace/mcp/reload'],
      ['GET', '/workspace/skills'],
      ['POST', '/workspace/hooks/approve'],
      ['POST', '/workspaces'],
      ['DELETE', '/workspaces/ws1'],
      ['POST', '/workspace-directory-picker'],
      ['GET', '/image-proxy'],
      ['GET', '/daemon/logs-extra'],
      ['GET', '/daemon/logs/extra'],
      ['GET', '/session/sess-1/context-usage/item'],
      ['GET', '/session/sess-1/context-usage/messages'],
      ['POST', '/scheduled-tasks'],
      ['GET', '/autofix-pr/watches'],
    ])('blocks %s %s', (method, reqPath) => {
      expect(isServeExecutionSandboxHttpRequestAllowed(method, reqPath)).toBe(
        false,
      );
    });
  });

  describe('ACP method & session parameter guards', () => {
    it('allows core ACP + read-only methods and blocks mutating/excluded methods', () => {
      expect(isServeSandboxAcpMethodAllowed('initialize')).toBe(true);
      expect(isServeSandboxAcpMethodAllowed('session/new')).toBe(true);
      expect(isServeSandboxAcpMethodAllowed('session/prompt')).toBe(true);
      expect(isServeSandboxAcpMethodAllowed('_qwen/file/read')).toBe(true);
      expect(
        isServeSandboxAcpMethodAllowed('_qwen/session/context_usage'),
      ).toBe(true);
      expect(
        isServeSandboxAcpMethodAllowed('_qwen/session/context_usage_item'),
      ).toBe(false);
      expect(
        isServeSandboxAcpMethodAllowed('_qwen/session/context_usage_messages'),
      ).toBe(false);
      expect(isServeSandboxAcpMethodAllowed('_qwen/file/write')).toBe(false);
      expect(isServeSandboxAcpMethodAllowed('_qwen/file/edit')).toBe(false);
      expect(isServeSandboxAcpMethodAllowed('_qwen/session/shell')).toBe(false);
      expect(isServeSandboxAcpMethodAllowed('session/fork')).toBe(false);
      expect(isServeSandboxAcpMethodAllowed('_qwen/workspace/mcp')).toBe(false);
      expect(isServeSandboxAcpMethodAllowed('_qwen/workspace/skills')).toBe(
        false,
      );
      expect(isServeSandboxAcpMethodAllowed('_qwen/session/lsp')).toBe(false);
    });

    it('rejects blocked session create/restore fields', () => {
      expect(getServeSandboxSessionRequestError({})).toBeUndefined();
      expect(
        getServeSandboxSessionRequestError({ mcpServers: [] }),
      ).toBeUndefined();
      expect(
        getServeSandboxSessionRequestError({
          mcpServers: [{ name: 'bad' }],
        }),
      ).toContain('MCP');
      expect(
        getServeSandboxSessionRequestError({ branch: { name: 'feat/x' } }),
      ).toContain('branch');
      expect(
        getServeSandboxSessionRequestError({ worktree: { slug: 'wt' } }),
      ).toContain('Worktree');
      expect(
        getServeSandboxSessionRequestError({ executionEngine: 'managed' }),
      ).toContain('Managed');
      expect(
        getServeSandboxSessionRequestError({
          _meta: { 'qwen.initialWorkingDir': '/tmp' },
        }),
      ).toContain('working directories');
      expect(
        getServeSandboxSessionRequestError({ workingDir: '/tmp/sub' }),
      ).toContain('working directories');
      expect(
        getServeSandboxSessionRequestError({ initialCwd: '/tmp/sub' }),
      ).toContain('working directories');
      expect(
        getServeSandboxSessionRequestError({
          _meta: { 'qwen.session.initialCwd': { path: '/tmp/sub' } },
        }),
      ).toContain('working directories');
    });
  });

  describe('delegated bridge filesystem adapter', () => {
    it('fails closed on writeText without touching disk when blockDelegatedWrites is enabled', async () => {
      const workspace = makeTempWorkspace();
      const target = path.join(workspace, 'escape.txt');
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [workspace],
        trusted: true,
        emit: () => {},
      });
      const adapter = createBridgeFileSystemAdapter(factory, {
        allowSameHostToolWritesOutsideWorkspace: false,
        blockDelegatedWrites: true,
      });

      await expect(
        adapter.writeText({
          sessionId: 'sess-1',
          path: target,
          content: 'should-not-write',
        }),
      ).rejects.toThrow(SANDBOX_DELEGATED_WRITE_MESSAGE);
      expect(fs.existsSync(target)).toBe(false);
    });
  });

  describe('createServeApp sandbox enforcement', () => {
    it('blocks excluded HTTP routes, file rewind, branch/worktree session creation, /terminal WS, and excluded /acp methods', async () => {
      const workspace = makeTempWorkspace();
      const bridge = makeFakeBridge();
      let actualPort = 0;
      const app = createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace,
          serveWebShell: false,
          enableSessionShell: true,
        },
        () => actualPort,
        {
          bridge,
          executionSandbox: WORKSPACE_WRITE_POLICY,
        },
      );
      const httpServer = createServer(app);
      const acpHandle = app.locals['acpHandle'] as {
        attachServer?: (server: ReturnType<typeof createServer>) => void;
      };
      acpHandle.attachServer?.(httpServer);
      await new Promise<void>((resolve) =>
        httpServer.listen(0, '127.0.0.1', resolve),
      );
      actualPort = (httpServer.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${actualPort}`;
      try {
        // Capabilities advertise disabled surfaces accurately.
        const capsRes = await request(baseUrl).get('/capabilities');
        expect(capsRes.status).toBe(200);
        expect(capsRes.body.features).not.toContain('session_shell_command');
        expect(capsRes.body.features).not.toContain('mcp_workspace_pool');
        expect(capsRes.body.features).not.toContain('voice_transcribe');
        expect(capsRes.body.features).not.toContain('web_terminal');
        expect(capsRes.body.features).not.toContain(
          'dynamic_workspace_registration',
        );
        expect(capsRes.body.features).not.toContain('session_pr_actions');
        expect(capsRes.body.features).not.toContain('session_pr_merge');
        expect(capsRes.body.features).not.toContain('session_pr_retarget');
        expect(capsRes.body.features).not.toContain(
          'workspace_github_pr_retarget',
        );

        // Blocked host-side routes return 400 unsupported_operation.
        for (const [method, url, body] of [
          ['post', '/file/write', { path: 'a.txt', content: 'x' }],
          ['post', '/workspace/settings', { key: 'ui.theme', value: 'dark' }],
          ['get', '/workspace/git', undefined],
          ['post', '/session/sess-1/shell', { command: 'id' }],
          ['get', '/session/sess-1/rewind/snapshots', undefined],
        ] as const) {
          const req = request(baseUrl)[method](url);
          const res = body ? await req.send(body) : await req;
          expect(res.status).toBe(400);
          expect(res.body.code).toBe('unsupported_operation');
        }

        // POST /session rejects worktree and branch creation before hitting the bridge.
        const wtRes = await request(baseUrl)
          .post('/session')
          .send({ worktree: { slug: 'wt' } });
        expect(wtRes.status).toBe(400);
        expect(wtRes.body.code).toBe('unsupported_operation');
        expect(bridge.spawnOrAttach).not.toHaveBeenCalled();

        // POST /session/:id/rewind fails closed (daemon rewind depends on file checkpoints).
        const fileRewindRes = await request(baseUrl)
          .post('/session/sess-1/rewind')
          .send({ promptId: 'p1' });
        expect(fileRewindRes.status).toBe(400);
        expect(fileRewindRes.body.code).toBe('unsupported_operation');
        const convRewindRes = await request(baseUrl)
          .post('/session/sess-1/rewind')
          .send({ promptId: 'p1', rewindFiles: false });
        expect(convRewindRes.status).toBe(400);
        expect(convRewindRes.body.code).toBe('unsupported_operation');
        expect(bridge.rewindSession).not.toHaveBeenCalled();

        // /acp initialize advertises mcpCapabilities disabled and excludes mutating vendor methods.
        const initRes = await request(baseUrl)
          .post('/acp')
          .set('Accept', 'application/json')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: 1 },
          });
        expect(initRes.status).toBe(200);
        expect(initRes.body.result.agentCapabilities.mcpCapabilities).toEqual({
          sse: false,
          http: false,
        });
        const methods: string[] =
          initRes.body.result.agentCapabilities._meta[QWEN_META_KEY].methods;
        expect(methods).toContain('_qwen/file/read');
        expect(methods).not.toContain('_qwen/file/write');
        expect(methods).not.toContain('_qwen/file/edit');
        expect(methods).not.toContain('_qwen/session/shell');
        expect(methods).not.toContain('_qwen/workspace/mcp');

        // /acp rejects blocked vendor methods and session/new with mcpServers.
        const connId = initRes.headers['acp-connection-id'] as string;
        const sseController = new AbortController();
        const sseResponse = await fetch(`${baseUrl}/acp`, {
          headers: {
            Accept: 'text/event-stream',
            'Acp-Connection-Id': connId,
          },
          signal: sseController.signal,
        });
        expect(sseResponse.status).toBe(200);
        const reader = sseResponse.body!.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';
        const readNextJsonRpc = async (): Promise<Record<string, unknown>> => {
          while (true) {
            const idx = sseBuffer.indexOf('\n\n');
            if (idx !== -1) {
              const block = sseBuffer.slice(0, idx);
              sseBuffer = sseBuffer.slice(idx + 2);
              const dataLine = block
                .split('\n')
                .find((line) => line.startsWith('data:'));
              if (dataLine) {
                return JSON.parse(
                  dataLine.slice('data:'.length).trim(),
                ) as Record<string, unknown>;
              }
            }
            const chunk = await reader.read();
            if (chunk.done) throw new Error('SSE stream ended unexpectedly');
            sseBuffer += decoder.decode(chunk.value, { stream: true });
          }
        };

        const blockedWriteAck = await fetch(`${baseUrl}/acp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Acp-Connection-Id': connId,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: '_qwen/file/write',
            params: { path: 'escape.txt', content: 'nope' },
          }),
        });
        expect(blockedWriteAck.status).toBe(202);
        const blockedWriteFrame = await readNextJsonRpc();
        expect(blockedWriteFrame['id']).toBe(2);
        expect(
          (
            blockedWriteFrame['error'] as {
              code?: number;
              data?: { errorKind?: string };
            }
          )?.code,
        ).toBe(-32602);
        expect(
          (
            blockedWriteFrame['error'] as {
              code?: number;
              data?: { errorKind?: string };
            }
          )?.data?.errorKind,
        ).toBe('unsupported_operation');

        const blockedMcpAck = await fetch(`${baseUrl}/acp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Acp-Connection-Id': connId,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'session/new',
            params: { mcpServers: [{ name: 'bad' }] },
          }),
        });
        expect(blockedMcpAck.status).toBe(202);
        const blockedMcpFrame = await readNextJsonRpc();
        expect(blockedMcpFrame['id']).toBe(3);
        expect(
          (
            blockedMcpFrame['error'] as {
              code?: number;
              data?: { errorKind?: string };
            }
          )?.code,
        ).toBe(-32602);
        expect(
          (
            blockedMcpFrame['error'] as {
              code?: number;
              data?: { errorKind?: string };
            }
          )?.data?.errorKind,
        ).toBe('unsupported_operation');
        sseController.abort();

        // WS /terminal closes with 4003 under tools.executionSandbox.
        const closeEvent = await new Promise<{ code: number; reason: string }>(
          (resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${actualPort}/terminal`);
            ws.once('close', (code, reason) =>
              resolve({ code, reason: reason.toString() }),
            );
            ws.once('error', reject);
          },
        );
        expect(closeEvent.code).toBe(4003);
        expect(closeEvent.reason).toBe(SANDBOX_WEB_TERMINAL_MESSAGE);
      } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    });
  });

  describe('runQwenServe sandbox startup probe', () => {
    it('omits sandbox-disabled features from the bootstrap /capabilities envelope', () => {
      const features = currentServeFeaturesForRunQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          enableSessionShell: true,
        },
        true,
        true,
        true,
        true,
        true,
        {},
        {
          localPathOpenAvailable: true,
          localTerminalOpenAvailable: true,
          nativeDirectoryPickerAvailable: true,
          worktreeArtifactReleaseAvailable: true,
        },
        true,
        { executionSandboxEnabled: true },
      );
      for (const forbidden of [
        'session_shell_command',
        'mcp_workspace_pool',
        'workspace_settings',
        'channel_control',
        'dynamic_workspace_registration',
        'git_workspace_clone',
        'workspace_local_open',
        'workspace_local_file_open',
        'workspace_local_terminal',
        'workspace_git_worktree_artifact_release',
        'voice_transcribe',
        'web_terminal',
        'session_pr_refresh',
        'session_pr_actions',
        'session_pr_merge',
        'workspace_model_preferences',
        'workspace_skills_config_runtime',
        'skill_archive_install',
        'skill_zip_file_source',
        'workspace_skill_files',
      ]) {
        expect(features).not.toContain(forbidden);
      }
      expect(features).toContain('health');
      expect(features).toContain('daemon_status');
      // These share a predicate toggle with the suppressed tags above, so
      // their presence proves the sandbox gate, not an unset toggle, hid them.
      expect(features).toContain('session_message_deletion');
      expect(features).toContain('session_context_usage');
      expect(features).toContain('workspace_runtime');
    });

    it('fails closed with exitCode 52 before listening when the sandbox probe fails', async () => {
      const workspace = makeTempWorkspace();
      const probe = vi.fn(async () => {
        throw new InvalidExecutionSandboxConfigError(
          'Sandbox capability probe failed: bwrap missing',
        );
      });
      await expect(
        runQwenServe(
          {
            port: 0,
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            workspace,
            serveWebShell: false,
          },
          {
            bridge: makeFakeBridge(),
            bootSettings: {
              tools: { executionSandbox: WORKSPACE_WRITE_POLICY },
            },
            probeExecutionSandbox: probe,
          },
        ),
      ).rejects.toMatchObject({
        exitCode: 52,
        message: expect.stringContaining('Sandbox capability probe failed'),
      });
      expect(probe).toHaveBeenCalledWith(WORKSPACE_WRITE_POLICY, [workspace]);
    });

    it('runs the production probe when neither a bridge nor a probe is injected', async () => {
      const workspace = makeTempWorkspace();
      const bootSettings = {
        tools: { executionSandbox: LANDLOCK_CLOSED_NETWORK_POLICY },
      };
      const makeOpts = (): ServeOptions => ({
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
      });
      await expect(
        createServeExecutionSandboxController(
          {},
          bootSettings,
          {},
        ).finalizeBoot(makeOpts(), undefined, [{ cwd: workspace }]),
      ).rejects.toThrow(InvalidExecutionSandboxConfigError);
      // Same policy and options with an injected probe: boot succeeds, so the
      // rejection above is the unstubbed probe failing closed, not validation.
      const probe = vi.fn(async () => {});
      await expect(
        createServeExecutionSandboxController({}, bootSettings, {
          bridge: makeFakeBridge(),
          probeExecutionSandbox: probe,
        }).finalizeBoot(makeOpts(), undefined, [{ cwd: workspace }]),
      ).resolves.toBeDefined();
      expect(probe).toHaveBeenCalledWith(LANDLOCK_CLOSED_NETWORK_POLICY, [
        workspace,
      ]);
    });

    it('starts cleanly when the sandbox probe succeeds and enforces sandbox boundaries', async () => {
      const workspace = makeTempWorkspace();
      const qwenHome = makeTempWorkspace();
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          $version: 3,
          tools: { executionSandbox: WORKSPACE_WRITE_POLICY },
        }),
      );
      const prevQwenHome = process.env['QWEN_HOME'];
      process.env['QWEN_HOME'] = qwenHome;
      const probe = vi.fn(async () => {});
      try {
        const handle = await runQwenServe(
          {
            port: 0,
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            workspace,
            serveWebShell: false,
          },
          {
            bridge: makeFakeBridge(),
            probeExecutionSandbox: probe,
          },
        );
        try {
          expect(probe).toHaveBeenCalledWith(WORKSPACE_WRITE_POLICY, [
            workspace,
          ]);
          const healthRes = await fetch(`${handle.url}/health`);
          expect(healthRes.status).toBe(200);
          const writeRes = await fetch(`${handle.url}/file/write`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'a.txt', content: 'blocked' }),
          });
          expect(writeRes.status).toBe(400);
          const writeBody = (await writeRes.json()) as { code?: string };
          expect(writeBody.code).toBe('unsupported_operation');
        } finally {
          await handle.close();
        }
      } finally {
        if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = prevQwenHome;
      }
    });
  });

  describe('sandbox WebSocket route table', () => {
    it('drops /voice/stream and keeps the other routes', () => {
      const onConnection = () => {};
      const routes: ExtraWsRoute[] = [
        { path: '/voice/stream', onConnection },
        { path: '/terminal', onConnection },
        { path: '/ide', onConnection },
      ];
      const paths = (sandboxed: boolean) =>
        applyServeSandboxWsRoutes(sandboxed, routes).map((route) => route.path);
      expect(paths(true)).toEqual(['/terminal', '/ide']);
      expect(paths(false)).toEqual(['/voice/stream', '/terminal', '/ide']);
    });
  });

  describe('acp child spawn policy drift', () => {
    it('refuses a fresh ACP child once the operator policy no longer matches', async () => {
      const workspace = makeTempWorkspace();
      const qwenHome = makeTempWorkspace();
      const operatorSettings = path.join(qwenHome, 'settings.json');
      const writeOperatorPolicy = (policy?: ExecutionSandboxSettings) =>
        fs.writeFileSync(
          operatorSettings,
          JSON.stringify({
            $version: 3,
            ...(policy ? { tools: { executionSandbox: policy } } : {}),
          }),
        );
      writeOperatorPolicy(WORKSPACE_WRITE_POLICY);
      const prevQwenHome = process.env['QWEN_HOME'];
      process.env['QWEN_HOME'] = qwenHome;
      try {
        const controller = createServeExecutionSandboxController(
          {},
          { tools: { executionSandbox: WORKSPACE_WRITE_POLICY } },
          {
            bridge: makeFakeBridge(),
            probeExecutionSandbox: vi.fn(async () => {}),
          },
        );
        const pinned = await controller.finalizeBoot(
          { port: 0, hostname: '127.0.0.1', mode: 'http-bridge' },
          undefined,
          [{ cwd: workspace }],
        );
        const spawn = vi.fn(async () => ({}) as AcpChannel);
        const guarded = guardServeSandboxChannelSpawns(spawn, pinned);
        await expect(guarded(workspace)).resolves.toBeDefined();
        expect(spawn).toHaveBeenCalledTimes(1);

        writeOperatorPolicy();
        await expect(guarded(workspace)).rejects.toThrow(
          InvalidExecutionSandboxConfigError,
        );
        await expect(
          controller.assertRuntime(undefined, 'acp child spawn', true),
        ).rejects.toThrow(InvalidExecutionSandboxConfigError);
        expect(spawn).toHaveBeenCalledTimes(1);
      } finally {
        if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = prevQwenHome;
      }
    });

    it('binds the spawned child to the pinned policy', async () => {
      const workspace = makeTempWorkspace();
      const qwenHome = makeTempWorkspace();
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          $version: 3,
          tools: { executionSandbox: WORKSPACE_WRITE_POLICY },
        }),
      );
      const prevQwenHome = process.env['QWEN_HOME'];
      process.env['QWEN_HOME'] = qwenHome;
      try {
        const spawn = vi.fn(async () => ({}) as AcpChannel);
        await guardServeSandboxChannelSpawns(spawn, WORKSPACE_WRITE_POLICY)(
          workspace,
          { QWEN_SERVE_MCP_CLIENT_BUDGET: '4' },
        );
        expect(spawn).toHaveBeenCalledWith(
          workspace,
          {
            QWEN_SERVE_MCP_CLIENT_BUDGET: '4',
            [SERVE_EXECUTION_SANDBOX_BINDING_ENV]:
              executionSandboxPolicyBinding(WORKSPACE_WRITE_POLICY),
          },
          undefined,
          undefined,
        );
        expect(executionSandboxPolicyBinding(READ_ONLY_POLICY)).not.toBe(
          executionSandboxPolicyBinding(WORKSPACE_WRITE_POLICY),
        );
        const unpinned = vi.fn(async () => ({}) as AcpChannel);
        expect(guardServeSandboxChannelSpawns(unpinned, undefined)).toBe(
          unpinned,
        );
      } finally {
        if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
        else process.env['QWEN_HOME'] = prevQwenHome;
      }
    });
  });

  describe('sandbox capability suppression', () => {
    // Each tag is paired with the smallest toggle set that advertises it, so
    // the sandboxed assertion has a control proving the tag is reachable.
    const suppressed: Array<[string, AdvertiseFeatureToggles]> = [
      ['session_pr_actions', {}],
      ['session_pr_merge', {}],
      [
        'session_context_usage_content',
        { sessionContextUsageItemAvailable: true },
      ],
      [
        'session_context_usage_messages',
        { sessionContextUsageMessagesAvailable: true },
      ],
      [
        'multi_workspace_session_rewind',
        { multiWorkspaceSessionsEnabled: true },
      ],
      [
        'workspace_qualified_memory',
        { acpHttpEnabled: true, multiWorkspaceSessionsEnabled: true },
      ],
      ['workspace_model_preferences', { modelPreferencesAvailable: true }],
      ['user_language_sync', { persistSettingAvailable: true }],
      ['workspace_skills_config_runtime', { workspaceRuntimeAvailable: true }],
      ['skill_archive_install', { workspaceRuntimeAvailable: true }],
      ['skill_zip_file_source', { workspaceRuntimeAvailable: true }],
      ['workspace_skill_files', { workspaceRuntimeAvailable: true }],
    ];

    it.each(suppressed)(
      'hides %s under the sandbox but advertises it without',
      (feature, toggles) => {
        expect(getAdvertisedServeFeatures(undefined, toggles)).toContain(
          feature,
        );
        expect(
          getAdvertisedServeFeatures(undefined, {
            ...toggles,
            executionSandboxEnabled: true,
          }),
        ).not.toContain(feature);
      },
    );

    it('keeps the tags sharing a suppressed toggle advertised', () => {
      const features = getAdvertisedServeFeatures(undefined, {
        executionSandboxEnabled: true,
        acpHttpEnabled: true,
        multiWorkspaceSessionsEnabled: true,
        workspaceRuntimeAvailable: true,
      });
      expect(features).toContain('session_message_deletion');
      expect(features).toContain('multi_workspace_sessions');
      expect(features).toContain('workspace_runtime');
      expect(features).toContain('workspace_qualified_acp');
    });
  });
});
