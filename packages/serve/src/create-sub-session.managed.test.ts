/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createManagedLocalSubSessionClient,
  createManagedLocalSubSessionCoordinatorFromWebOptions,
} from './managed-local-sub-session.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const WS = '/tmp/ws-dw1-managed';
const SECRET_SIGNING = 'secret-dw1-signing-never-leak';
const SECRET_OPERATOR = 'secret-dw1-operator-never-leak';

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req)
    chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

function verifySig(
  req: IncomingMessage,
  pathname: string,
  body: Buffer,
  key: string,
) {
  const h = (name: string) => {
    const v = req.headers[name];
    return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
  };
  const canonical = [
    'qwen-broker-auth-v1',
    req.method ?? 'POST',
    pathname,
    '',
    h('x-qwen-tenant-id'),
    h('x-qwen-actor-id'),
    h('x-qwen-signature-timestamp'),
    createHash('sha256').update(body).digest('hex'),
    h('idempotency-key'),
  ].join('\n');
  const expected = `v1=${createHmac('sha256', key).update(canonical).digest('hex')}`;
  return h('x-qwen-signature') === expected;
}

describe('createSubSessionLauncher — Managed workspace delegation (DW1 Slice 1)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'dw1-managed-sub-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('fails closed when --managed is off, caller is untrusted, or --team/--managed-only is enabled without consulting local WorkspaceRegistry', async () => {
    const fake = makeFakeBridge();
    const resolveWorkspace = vi.fn(() => {
      throw new Error('local WorkspaceRegistry must not be consulted');
    });

    const noManaged = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => true,
    });
    await expect(
      noManaged.resolveDestination('parent-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/qwen serve --managed/);
    await expect(
      noManaged.launch({
        callerSessionId: 'parent-1',
        prompt: 'hello',
        workspace: 'managed:ws_alpha',
        completion: 'first-turn',
      }),
    ).rejects.toThrow(/qwen serve --managed/);
    expect(resolveWorkspace).not.toHaveBeenCalled();

    const dummyClient = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:18080',
      signingKey: SECRET_SIGNING,
      tenantId: 'tenant-dw1',
      actorId: 'actor-dw1',
      agentId: 'qwen-code',
      productScope: 'scope-dw1',
      fetch: vi.fn(),
    });
    const untrusted = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => false,
      managedLocal: dummyClient,
    });
    await expect(
      untrusted.resolveDestination('parent-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/not trusted/i);

    const teamBridge = createManagedLocalSubSessionCoordinatorFromWebOptions({
      javaUrl: 'http://127.0.0.1:18080',
      signingKey: SECRET_SIGNING,
      tenantId: 'tenant-dw1',
      actorId: 'actor-dw1',
      agentId: 'qwen-code',
      productScope: 'scope-team',
      managedOnly: true,
    });
    const teamLauncher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      resolveWorkspace,
      isTrusted: () => true,
      managedLocal: teamBridge,
    });
    await expect(
      teamLauncher.resolveDestination('parent-1', 'managed:ws_alpha'),
    ).rejects.toThrow(/--team/i);
  });

  it('sends a person’s Managed prompt only to Java and reports a replay once', async () => {
    const fake = makeFakeBridge({ approvalModes: { 'parent-1': 'default' } });
    const keys: string[] = [];
    const managedLocal = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:18080',
      signingKey: SECRET_SIGNING,
      tenantId: 'tenant',
      actorId: 'actor',
      agentId: 'qwen',
      productScope: 'local',
      fetch: async (url, init) => {
        const path = String(url);
        if (path.endsWith('/workspaces/get'))
          return Response.json({ workspaceId: 'ws_alpha' });
        if (path.endsWith('/session-options/query'))
          return Response.json({
            approvalMode: 'default',
            availableApprovalModes: ['default'],
          });
        if (path.endsWith('/sessions/create')) {
          keys.push(new Headers(init?.headers).get('idempotency-key')!);
          return Response.json({
            sessionId: 'ms_person',
            turnId: 'mt_person',
            replayed: keys.length === 2,
          });
        }
        if (path.endsWith('/events/stream'))
          return new Response(
            'data:{"sequence":1,"turnId":"mt_person","type":"turn.completed"}\n\n',
          );
        return Response.json({ coveredSequence: 1 });
      },
    });
    const resolveWorkspace = vi.fn(() => {
      throw new Error('unexpected local lookup');
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      isTrusted: () => true,
      resolveWorkspace,
      managedLocal,
    });
    try {
      const req = {
        callerSessionId: 'parent-1',
        workspace: 'managed:ws_alpha',
        prompt: 'look',
        idempotencyKey: 'send-1',
      };
      const first = await launcher.launchForPerson(req);
      expect(first.managedTurnId).toBe('mt_person');
      await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
      expect(await launcher.launchForPerson(req)).toEqual(first);
      expect(launcher.listOutgoing('parent-1')).toHaveLength(1);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
      expect(resolveWorkspace).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
    }
    expect(fake.notifications).toHaveLength(1);
  });

  it('runs real loopback HTTP + HMAC + SSE mixed local/managed wait_sub_sessions and persists zero secrets on disk', async () => {
    let releaseManaged!: () => void;
    const managedGate = new Promise<void>((r) => {
      releaseManaged = r;
    });
    let verifiedCount = 0;

    const server = createServer(
      async (req: IncomingMessage, res: ServerResponse) => {
        const body = await readBody(req);
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (!verifySig(req, url.pathname, body, SECRET_SIGNING)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { code: 'bad_sig', message: 'bad signature' },
            }),
          );
          return;
        }
        verifiedCount += 1;
        const sendJson = (data: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        };
        if (url.pathname.endsWith('/workspaces/get')) {
          return sendJson({
            workspaceId: 'ws_alpha',
            displayName: 'Managed Alpha',
            state: 'ACTIVE',
            canCreateSessions: true,
          });
        }
        if (url.pathname.endsWith('/session-options/query')) {
          return sendJson({
            approvalMode: 'yolo',
            availableApprovalModes: ['default', 'auto-edit', 'yolo'],
          });
        }
        if (url.pathname.endsWith('/sessions/create')) {
          const payload = JSON.parse(body.toString('utf8')) as Record<
            string,
            unknown
          >;
          expect(payload['approvalMode']).toBe('default');
          return sendJson({ sessionId: 'ms_mix_1', turnId: 'mt_mix_1' });
        }
        if (url.pathname.endsWith('/events/stream')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          await managedGate;
          res.write(
            'data: {"sequenceId":1,"turnId":"mt_mix_1","type":"item.output_text.delta","data":{"text":"managed ok"}}\n\n',
          );
          res.write(
            'data: {"sequenceId":2,"turnId":"mt_mix_1","type":"turn.completed","data":{}}\n\n',
          );
          res.end();
          return;
        }
        return sendJson({});
      },
    );

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string')
      throw new Error('expected tcp address');

    try {
      const fake = makeFakeBridge({
        approvalModes: { 'parent-1': 'default' },
        events: (promptId) => [chunk('local ok'), turnComplete(promptId)],
      });
      const resolveWorkspace = vi.fn(() => {
        throw new Error('WorkspaceRegistry should not be called for managed:');
      });
      const bridge = createManagedLocalSubSessionCoordinatorFromWebOptions({
        javaUrl: `http://127.0.0.1:${addr.port}`,
        signingKey: SECRET_SIGNING,
        tenantId: 'tenant-dw1',
        actorId: 'actor-dw1',
        agentId: 'qwen-code',
        productScope: 'scope-dw1',
        localOps: {
          harnessToken: 'ht',
          startedAt: new Date().toISOString(),
          redactedSecrets: [SECRET_OPERATOR],
        },
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: WS,
        runtimeBaseDir: root,
        resolveWorkspace,
        isTrusted: () => true,
        managedLocal: bridge,
      });

      const binding = await launcher.resolveDestination(
        'parent-1',
        'managed:ws_alpha',
      );
      expect(binding).toMatchObject({
        managedWorkspaceId: 'ws_alpha',
        managedWorkspaceDisplayName: 'Managed Alpha',
        managedApprovalMode: 'default',
      });
      expect(binding.workspaceGeneration).toHaveLength(36);
      expect(resolveWorkspace).not.toHaveBeenCalled();

      const localLaunch = await launcher.launch({
        callerSessionId: 'parent-1',
        prompt: 'local work',
        completion: 'sent',
      });
      const managedLaunch = await launcher.launch({
        callerSessionId: 'parent-1',
        prompt: 'managed work',
        completion: 'sent',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: binding.workspaceGeneration,
      });
      expect(managedLaunch).toMatchObject({
        sessionId: 'ms_mix_1',
        taskId: 'ms_mix_1:mt_mix_1',
        managedWorkspaceId: 'ws_alpha',
        managedWorkspaceDisplayName: 'Managed Alpha',
        managedTurnId: 'mt_mix_1',
      });
      expect(managedLaunch.workspaceCwd).toBeUndefined();

      const listed = await launcher.queryOutgoing(
        { callerSessionId: 'parent-1' },
        new AbortController().signal,
      );
      expect(listed.tasks).toHaveLength(2);

      const waitPromise = launcher.queryOutgoing(
        {
          callerSessionId: 'parent-1',
          mode: 'all',
          taskIds: [
            localLaunch.taskId ?? localLaunch.sessionId,
            managedLaunch.taskId!,
          ],
          timeoutMs: 5_000,
        },
        new AbortController().signal,
      );
      releaseManaged();
      const snapshot = await waitPromise;
      expect(snapshot.timedOut).toBe(false);
      expect(snapshot.tasks).toHaveLength(2);
      expect(
        snapshot.tasks.find((t) => t.taskId === managedLaunch.taskId),
      ).toMatchObject({
        status: 'completed',
        managedWorkspaceId: 'ws_alpha',
        managedWorkspaceDisplayName: 'Managed Alpha',
        managedTurnId: 'mt_mix_1',
      });
      expect(verifiedCount).toBeGreaterThanOrEqual(4);
      expect(
        fake.notifications.some(
          (n) =>
            n.notification.displayText.includes('Managed workspace') &&
            n.notification.modelText.includes(
              '<managed-workspace-id>ws_alpha</managed-workspace-id>',
            ) &&
            n.notification.modelText.includes('managed ok'),
        ),
      ).toBe(true);

      await launcher.stop();
      // Include state flushed on shutdown.
      const stack = [root];
      while (stack.length > 0) {
        const dir = stack.pop()!;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else {
            const text = fs.readFileSync(full, 'utf8');
            expect(text).not.toContain(SECRET_SIGNING);
            expect(text).not.toContain(SECRET_OPERATOR);
          }
        }
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
