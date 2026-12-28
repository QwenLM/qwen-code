/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/storage';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { mountManagedLocalForkRoutes } from './managed-local-fork.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const SIGNING_KEY = '0123456789abcdef0123456789abcdef';
const BROWSER_TOKEN = 'browser-fork-token';

function verifyHmacSignature(call: {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}): void {
  const url = call.url ?? '';
  const qIndex = url.indexOf('?');
  const pathPart = qIndex < 0 ? url : url.slice(0, qIndex);
  const queryPart = qIndex < 0 ? '' : url.slice(qIndex + 1);
  const tenantId = String(call.headers['x-qwen-tenant-id'] ?? '');
  const actorId = String(call.headers['x-qwen-actor-id'] ?? '');
  const timestamp = String(call.headers['x-qwen-signature-timestamp'] ?? '');
  const idempotencyKey = String(call.headers['idempotency-key'] ?? '');
  const canonical = [
    'qwen-broker-auth-v1',
    call.method ?? 'POST',
    pathPart,
    queryPart,
    tenantId,
    actorId,
    timestamp,
    createHash('sha256').update(call.body).digest('hex'),
    idempotencyKey,
  ].join('\n');
  const expected = `v1=${createHmac('sha256', SIGNING_KEY).update(canonical).digest('hex')}`;
  expect(call.headers['x-qwen-signature']).toBe(expected);
}

interface UpstreamCall {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

async function startFixture(options?: {
  managedLocalWeb?: Partial<ManagedLocalWebOptions> | null;
  trusted?: boolean;
}) {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-fork-route-'));
  const runtimeBaseDir = path.join(root, 'runtime-home');
  const workspaceDir = path.join(root, 'demo-project');
  const webShellDir = path.join(root, 'web-shell');
  await mkdir(runtimeBaseDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(webShellDir, { recursive: true });
  await writeFile(path.join(webShellDir, 'index.html'), '<html></html>');

  const calls: UpstreamCall[] = [];
  let javaHandler = (
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: Record<string, unknown>,
  ) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/agent/web-shell/v1/workspaces/query') {
      res.end(
        JSON.stringify({
          data: [
            {
              workspaceId: 'ws-managed-1',
              displayName: 'demo-project',
              state: 'active',
              canCreateSession: true,
              defaultCwdRelative: '.',
              canSelectDirectory: true,
              localPath: workspaceDir,
            },
            {
              workspaceId: 'ws-managed-2',
              displayName: 'sandbox',
              state: 'active',
              canCreateSession: true,
              defaultCwdRelative: '.',
              canSelectDirectory: true,
            },
          ],
          defaultWorkspace: {
            workspaceId: 'ws-managed-2',
            displayName: 'sandbox',
            state: 'active',
            canCreateSession: true,
            defaultCwdRelative: '.',
            canSelectDirectory: true,
          },
          hasMore: false,
        }),
      );
      return;
    }
    if (req.url === '/api/agent/web-shell/v1/workspaces/get') {
      const id = parsedBody['workspaceId'];
      if (id === 'ws-managed-1' || id === 'ws-managed-2') {
        res.end(
          JSON.stringify({
            workspaceId: id,
            displayName: id === 'ws-managed-1' ? 'demo-project' : 'sandbox',
            state: 'active',
            canCreateSession: true,
            defaultCwdRelative: '.',
            canSelectDirectory: true,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'workspace_not_found' }));
      return;
    }
    if (req.url === '/api/agent/web-shell/v1/sessions/create') {
      res.statusCode = 202;
      res.end(
        JSON.stringify({
          sessionId: 'managed-sess-001',
          turnId: Array.isArray(parsedBody['input']) ? 'turn-001' : undefined,
          operationId: 'op-001',
          status: 'admitted',
          replayed: false,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not_found' }));
  };

  const javaServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    calls.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    javaHandler(req, res, parsed);
  });
  await new Promise<void>((resolve) =>
    javaServer.listen(0, '127.0.0.1', resolve),
  );
  const javaAddr = javaServer.address();
  if (!javaAddr || typeof javaAddr === 'string') {
    throw new Error('Java mock failed to bind');
  }
  const javaUrl = `http://127.0.0.1:${javaAddr.port}`;

  const prevRuntimeBaseDir = process.env['QWEN_RUNTIME_BASE_DIR'];
  process.env['QWEN_RUNTIME_BASE_DIR'] = runtimeBaseDir;
  Storage.setRuntimeBaseDir(runtimeBaseDir);

  let port = 0;
  const managedLocalWeb =
    options?.managedLocalWeb === null
      ? undefined
      : {
          javaUrl,
          signingKey: SIGNING_KEY,
          tenantId: 'local-tenant',
          actorId: 'local-actor',
          productScope: 'local:test',
          agentId: 'qwen-code',
          ...options?.managedLocalWeb,
        };

  const app = createServeApp(
    {
      hostname: '127.0.0.1',
      mode: 'http-bridge',
      port,
      workspace: workspaceDir,
      token: BROWSER_TOKEN,
      requireAuth: true,
    },
    () => port,
    {
      webShellDir,
      managedLocalWeb,
      primaryWorkspaceTrusted: options?.trusted ?? true,
    },
  );
  const httpServer = createServer(app);
  await new Promise<void>((resolve) =>
    httpServer.listen(0, '127.0.0.1', resolve),
  );
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Serve app failed to bind');
  }
  port = addr.port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const chatsDir = path.join(
    new Storage(workspaceDir, runtimeBaseDir).getProjectDir(),
    'chats',
  );
  await mkdir(chatsDir, { recursive: true });

  return {
    root,
    workspaceDir,
    chatsDir,
    baseUrl,
    calls,
    setJavaHandler(fn: typeof javaHandler) {
      javaHandler = fn;
    },
    post(routePath: string, body: unknown, headers?: Record<string, string>) {
      return fetch(`${baseUrl}${routePath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BROWSER_TOKEN}`,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      });
    },
    async close() {
      await getServeAppLifecycle(app)?.close();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      javaServer.closeAllConnections();
      await new Promise<void>((resolve) => javaServer.close(() => resolve()));
      Storage.setRuntimeBaseDir(null);
      if (prevRuntimeBaseDir === undefined) {
        delete process.env['QWEN_RUNTIME_BASE_DIR'];
      } else {
        process.env['QWEN_RUNTIME_BASE_DIR'] = prevRuntimeBaseDir;
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe('POST /managed/local/fork-preview & /fork-to-managed', () => {
  let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  describe('dual-track trusted workspace', () => {
    beforeEach(async () => {
      fixture = await startFixture();
    });

    it('requires authentication on both fork endpoints', async () => {
      for (const endpoint of [
        '/managed/local/fork-preview',
        '/managed/local/fork-to-managed',
      ]) {
        const res = await fetch(`${fixture!.baseUrl}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(res.status).toBe(401);
      }
    });

    it('fails closed for missing or unknown sourceWorkspace without falling back to primary', async () => {
      const sessionId = 'session-scope-001';
      await writeFile(
        path.join(fixture!.chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ type: 'user', message: { parts: [{ text: 'hello' }] } })}\n`,
        'utf8',
      );

      const missingWs = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: sessionId,
      });
      expect(missingWs.status).toBe(400);
      expect(await missingWs.json()).toMatchObject({
        error: 'workspace_required',
      });

      const unknownWs = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: sessionId,
        sourceWorkspace: '/not/registered/workspace',
      });
      expect(unknownWs.status).toBe(404);
      expect(await unknownWs.json()).toMatchObject({
        error: 'workspace_not_found',
      });
      expect(fixture!.calls).toHaveLength(0);

      const badSessionId = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: '../escape',
        sourceWorkspace: fixture!.workspaceDir,
      });
      expect(badSessionId.status).toBe(400);
      expect(await badSessionId.json()).toMatchObject({
        error: 'invalid_session_id',
      });
      expect(fixture!.calls).toHaveLength(0);

      const missingSession = await fixture!.post(
        '/managed/local/fork-preview',
        {
          sourceSessionId: 'missing-session-001',
          sourceWorkspace: fixture!.workspaceDir,
        },
      );
      expect(missingSession.status).toBe(404);
      expect(await missingSession.json()).toMatchObject({
        error: 'session_not_found',
      });
      expect(fixture!.calls).toHaveLength(0);
    });

    it('previews redacted handoff context, matches target workspace, strips localPath, and keeps JSONL untouched', async () => {
      const sessionId = 'session-preview-001';
      const jsonlPath = path.join(fixture!.chatsDir, `${sessionId}.jsonl`);
      await writeFile(
        jsonlPath,
        [
          JSON.stringify({
            type: 'system',
            subtype: 'custom_title',
            systemPayload: { title: 'Fix billing retry loop' },
            gitBranch: 'fix/billing-retry',
          }),
          JSON.stringify({
            type: 'user',
            message: {
              parts: [
                {
                  text: 'Debug payment webhook with Authorization: Bearer topsecret123456',
                },
              ],
            },
          }),
          JSON.stringify({
            type: 'assistant',
            message: {
              parts: [
                { text: 'Checked webhook.ts and isolated the retry bug.' },
              ],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const beforeStat = await stat(jsonlPath);
      const beforeBytes = await readFile(jsonlPath);

      const res = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: sessionId,
        sourceWorkspace: fixture!.workspaceDir,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const payload = (await res.json()) as {
        source: { sessionId: string; readOnly: boolean; gitBranch?: string };
        suggestedTitle: string;
        handoffPrompt: string;
        stats: { redactedCount: number; includedMessages: number };
        target: {
          matchedWorkspaceId: string | null;
          matchReason: string;
          workspaces: Array<Record<string, unknown>>;
        };
      };

      expect(payload.source.sessionId).toBe(sessionId);
      expect(payload.source.readOnly).toBe(true);
      expect(payload.source.gitBranch).toBe('fix/billing-retry');
      expect(payload.suggestedTitle).toBe('Fix billing retry loop');
      expect(payload.handoffPrompt).toContain('[REDACTED]');
      expect(payload.handoffPrompt).not.toContain('topsecret123456');
      expect(payload.stats.redactedCount).toBeGreaterThanOrEqual(1);
      expect(payload.target.matchedWorkspaceId).toBe('ws-managed-1');
      expect(payload.target.matchReason).toBe('exact_path');
      expect(payload.target.workspaces[0]).not.toHaveProperty('localPath');

      expect(fixture!.calls).toHaveLength(1);
      verifyHmacSignature(fixture!.calls[0]!);

      const afterStat = await stat(jsonlPath);
      const afterBytes = await readFile(jsonlPath);
      expect(afterBytes.equals(beforeBytes)).toBe(true);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    });

    it('creates a Managed session in draft and submit modes with signed Idempotency-Key forwarding', async () => {
      const sessionId = 'session-fork-exec-001';
      const jsonlPath = path.join(fixture!.chatsDir, `${sessionId}.jsonl`);
      await writeFile(
        jsonlPath,
        `${JSON.stringify({
          type: 'user',
          message: { parts: [{ text: 'Continue parser refactor in Managed' }] },
        })}\n`,
        'utf8',
      );
      const beforeStat = await stat(jsonlPath);

      // Missing Idempotency-Key fails closed.
      const noKey = await fixture!.post('/managed/local/fork-to-managed', {
        sourceSessionId: sessionId,
        sourceWorkspace: fixture!.workspaceDir,
        targetWorkspaceId: 'ws-managed-1',
        title: 'Parser Refactor',
        handoffPrompt: 'Carry over parser refactor.',
      });
      expect(noKey.status).toBe(400);
      expect(await noKey.json()).toMatchObject({
        error: 'idempotency_key_required',
      });

      // Draft mode: creates session WITHOUT input turn.
      const draftRes = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Parser Refactor (Draft)',
          handoffPrompt: 'Carry over parser refactor.',
          deliveryMode: 'draft',
          idempotencyKey: 'fork-key-draft-1',
        },
        { 'Idempotency-Key': 'fork-key-draft-1' },
      );
      expect(draftRes.status).toBe(201);
      const draftJson = (await draftRes.json()) as Record<string, unknown>;
      expect(draftJson).toMatchObject({
        sessionId: 'managed-sess-001',
        workspaceId: 'ws-managed-1',
        deliveryMode: 'draft',
        handoffPrompt: 'Carry over parser refactor.',
        sourceSessionId: sessionId,
        sourceReadOnly: true,
        replayed: false,
      });

      const createCallDraft = fixture!.calls.find(
        (c) => c.url === '/api/agent/web-shell/v1/sessions/create',
      );
      expect(createCallDraft).toBeDefined();
      verifyHmacSignature(createCallDraft!);
      expect(createCallDraft!.headers['idempotency-key']).toBe(
        'fork-key-draft-1',
      );
      const draftSentBody = JSON.parse(
        createCallDraft!.body.toString('utf8'),
      ) as Record<string, unknown>;
      expect(draftSentBody).toMatchObject({
        idempotencyKey: 'fork-key-draft-1',
        agentId: 'qwen-code',
        title: 'Parser Refactor (Draft)',
        workspace: { workspaceId: 'ws-managed-1', cwdRelative: '.' },
      });
      expect(draftSentBody).not.toHaveProperty('input');

      // Submit mode: creates session WITH initial handoff input block.
      fixture!.calls.length = 0;
      const submitRes = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Parser Refactor (Submit)',
          handoffPrompt: 'Start immediately with this handoff.',
          deliveryMode: 'submit',
        },
        { 'Idempotency-Key': 'fork-key-submit-1' },
      );
      expect(submitRes.status).toBe(201);
      expect(await submitRes.json()).toMatchObject({
        sessionId: 'managed-sess-001',
        turnId: 'turn-001',
        deliveryMode: 'submit',
        sourceReadOnly: true,
      });

      const createCallSubmit = fixture!.calls.find(
        (c) => c.url === '/api/agent/web-shell/v1/sessions/create',
      );
      expect(createCallSubmit).toBeDefined();
      verifyHmacSignature(createCallSubmit!);
      const submitSentBody = JSON.parse(
        createCallSubmit!.body.toString('utf8'),
      ) as Record<string, unknown>;
      expect(submitSentBody['input']).toEqual([
        { type: 'text', text: 'Start immediately with this handoff.' },
      ]);

      const afterStat = await stat(jsonlPath);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    });

    it('reads archived sessions read-only and validates targetCwdRelative and archive state parameters', async () => {
      const archivedId = 'session-archived-001';
      const archiveDir = path.join(fixture!.chatsDir, 'archive');
      await mkdir(archiveDir, { recursive: true });
      await writeFile(
        path.join(archiveDir, `${archivedId}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          message: { parts: [{ text: 'Archived session objective' }] },
        })}\n`,
        'utf8',
      );

      const preview = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: archivedId,
        sourceWorkspace: fixture!.workspaceDir,
      });
      expect(preview.status).toBe(200);
      expect(
        (await preview.json()) as { source: { archiveState: string } },
      ).toMatchObject({ source: { archiveState: 'archived' } });

      const badArchive = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: archivedId,
        sourceWorkspace: fixture!.workspaceDir,
        sourceArchiveState: 'deleted',
      });
      expect(badArchive.status).toBe(400);
      expect(await badArchive.json()).toMatchObject({
        error: 'invalid_archive_state',
      });

      const created = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: archivedId,
          sourceWorkspace: fixture!.workspaceDir,
          sourceArchiveState: 'archived',
          targetWorkspaceId: 'ws-managed-1',
          targetCwdRelative: 'packages/app',
          title: 'Archived Fork',
          handoffPrompt: 'Handoff from archived session',
          deliveryMode: 'draft',
        },
        { 'Idempotency-Key': 'fork-key-archived-1' },
      );
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        workspaceId: 'ws-managed-1',
        cwdRelative: 'packages/app',
        sourceArchiveState: 'archived',
      });
      const createCall = fixture!.calls.find(
        (c) => c.url === '/api/agent/web-shell/v1/sessions/create',
      );
      expect(createCall).toBeDefined();
      verifyHmacSignature(createCall!);
      const sentBody = JSON.parse(createCall!.body.toString('utf8')) as {
        workspace: { cwdRelative: string };
      };
      expect(sentBody.workspace.cwdRelative).toBe('packages/app');

      const badCwd = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: archivedId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          targetCwdRelative: '../escape',
          title: 'Bad Cwd',
          handoffPrompt: 'Valid prompt',
        },
        { 'Idempotency-Key': 'fork-key-bad-cwd-1' },
      );
      expect(badCwd.status).toBe(400);
      expect(await badCwd.json()).toMatchObject({
        error: 'invalid_target_cwd',
      });
    });

    it('re-sanitizes and re-redacts client-edited handoffPrompt server-side before forwarding to Managed', async () => {
      const sessionId = 'session-redact-edit-001';
      await writeFile(
        path.join(fixture!.chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ type: 'user', message: { parts: [{ text: 'original local turn' }] } })}\n`,
        'utf8',
      );

      const res = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Edited Secret Prompt',
          handoffPrompt:
            'Use Authorization: Bearer sk-proj-editSecret0123456789abcdef and \u001b[31mANSI\u001b[0m with ghp_0123456789abcdefghijklmnopqrstuvwxyz\nPASSWORD:\nsplitSecret0123456789\n## Keep Heading\nAuthorization: Bearer\nbearerSecret0123456789\nexport PASSWORD=\nexportedSecret1234567890 # prod db\npassword: "correct horse"\npassword: "must be long"',
          deliveryMode: 'submit',
        },
        { 'Idempotency-Key': 'fork-key-edit-redact-1' },
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { handoffPrompt: string };
      expect(body.handoffPrompt).toContain('[REDACTED]');
      expect(body.handoffPrompt).toContain('ANSI');
      expect(body.handoffPrompt).not.toContain('\u001b');
      expect(body.handoffPrompt).not.toContain('sk-proj-editSecret');
      expect(body.handoffPrompt).not.toContain('ghp_0123456789');
      expect(body.handoffPrompt).not.toContain('splitSecret0123456789');
      expect(body.handoffPrompt).not.toContain('bearerSecret0123456789');
      expect(body.handoffPrompt).not.toContain('exportedSecret1234567890');
      expect(body.handoffPrompt).not.toContain('correct horse');
      expect(body.handoffPrompt).toContain('password: "must be long"');
      expect(body.handoffPrompt).toContain('\n## Keep Heading\n');

      const createCall = fixture!.calls.find(
        (c) => c.url === '/api/agent/web-shell/v1/sessions/create',
      );
      expect(createCall).toBeDefined();
      verifyHmacSignature(createCall!);
      const sentBody = JSON.parse(createCall!.body.toString('utf8')) as {
        input?: Array<{ type: string; text?: string }>;
      };
      expect(sentBody.input?.[0]?.text).toBe(body.handoffPrompt);
      expect(sentBody.input?.[0]?.text).not.toContain('sk-proj-editSecret');
    });

    it('rejects unavailable target workspaces, oversized prompts, symlinks, and propagates upstream 409 conflicts', async () => {
      const sessionId = 'session-errors-001';
      await writeFile(
        path.join(fixture!.chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ type: 'user', message: { parts: [{ text: 'hi' }] } })}\n`,
        'utf8',
      );

      // Symlinked source JSONL rejected before calling Managed.
      const external = path.join(fixture!.root, 'outside.jsonl');
      await writeFile(external, '{}\n', 'utf8');
      await symlink(external, path.join(fixture!.chatsDir, 'sym-src.jsonl'));
      const symRes = await fixture!.post('/managed/local/fork-preview', {
        sourceSessionId: 'sym-src',
        sourceWorkspace: fixture!.workspaceDir,
      });
      expect(symRes.status).toBe(400);
      expect(await symRes.json()).toMatchObject({
        error: 'invalid_source_session',
      });
      const symForkRes = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: 'sym-src',
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Symlink Source',
          handoffPrompt: 'Edited prompt for symlink source',
        },
        { 'Idempotency-Key': 'fork-key-symlink-source' },
      );
      expect(symForkRes.status).toBe(400);
      expect(await symForkRes.json()).toMatchObject({
        error: 'invalid_source_session',
      });

      // Mismatched Idempotency-Key header vs body rejected before any Managed call.
      const mismatch = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Mismatch Key',
          handoffPrompt: 'Valid prompt',
          idempotencyKey: 'body-key-1',
        },
        { 'Idempotency-Key': 'header-key-1' },
      );
      expect(mismatch.status).toBe(400);
      expect(await mismatch.json()).toMatchObject({
        error: 'invalid_idempotency_key',
      });

      // Invalid Idempotency-Key containing a space rejected with 400.
      const badKey = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Bad Key',
          handoffPrompt: 'Valid prompt',
        },
        { 'Idempotency-Key': 'bad key with space' },
      );
      expect(badKey.status).toBe(400);
      expect(await badKey.json()).toMatchObject({
        error: 'invalid_idempotency_key',
      });

      // Oversized user-edited handoffPrompt rejected with 413.
      const hugePrompt = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Too Large',
          handoffPrompt: 'A'.repeat(40_000),
        },
        { 'Idempotency-Key': 'fork-key-oversize' },
      );
      expect(hugePrompt.status).toBe(413);
      expect(await hugePrompt.json()).toMatchObject({
        error: 'handoff_too_large',
      });

      // Unknown target workspace rejected with 404.
      const missingTarget = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-does-not-exist',
          title: 'Missing Target',
          handoffPrompt: 'Valid prompt',
        },
        { 'Idempotency-Key': 'fork-key-missing-ws' },
      );
      expect(missingTarget.status).toBe(404);
      expect(await missingTarget.json()).toMatchObject({
        error: 'target_workspace_not_found',
      });

      // Non-creatable target workspace rejected with 409.
      fixture!.setJavaHandler((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/agent/web-shell/v1/workspaces/get') {
          res.end(
            JSON.stringify({
              workspaceId: 'ws-readonly',
              displayName: 'Read Only',
              state: 'active',
              canCreateSession: false,
              defaultCwdRelative: '.',
              canSelectDirectory: false,
            }),
          );
          return;
        }
        res.statusCode = 409;
        res.end(
          JSON.stringify({
            code: 'idempotency_conflict',
            message: 'Key reused with different payload',
          }),
        );
      });

      const roTarget = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-readonly',
          title: 'Readonly Target',
          handoffPrompt: 'Valid prompt',
        },
        { 'Idempotency-Key': 'fork-key-ro-ws' },
      );
      expect(roTarget.status).toBe(409);
      expect(await roTarget.json()).toMatchObject({
        error: 'target_workspace_unavailable',
      });

      // Upstream 409 idempotency_conflict propagated verbatim.
      fixture!.setJavaHandler((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/agent/web-shell/v1/workspaces/get') {
          res.end(
            JSON.stringify({
              workspaceId: 'ws-managed-1',
              displayName: 'demo-project',
              state: 'active',
              canCreateSession: true,
              defaultCwdRelative: '.',
              canSelectDirectory: true,
            }),
          );
          return;
        }
        res.statusCode = 409;
        res.end(
          JSON.stringify({
            code: 'idempotency_conflict',
            message: 'The Idempotency-Key was used with a different request.',
          }),
        );
      });

      const conflict = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Conflict Test',
          handoffPrompt: 'Changed payload',
        },
        { 'Idempotency-Key': 'fork-key-conflict' },
      );
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        error: 'idempotency_conflict',
        upstreamStatus: 409,
      });
    });

    it('surfaces replayed=true with HTTP 200 and replay header', async () => {
      const sessionId = 'session-replay-001';
      await writeFile(
        path.join(fixture!.chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({ type: 'user', message: { parts: [{ text: 'replay me' }] } })}\n`,
        'utf8',
      );
      fixture!.setJavaHandler((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/agent/web-shell/v1/workspaces/get') {
          res.end(
            JSON.stringify({
              workspaceId: 'ws-managed-1',
              displayName: 'demo-project',
              state: 'active',
              canCreateSession: true,
              defaultCwdRelative: '.',
              canSelectDirectory: true,
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            sessionId: 'managed-sess-replayed',
            status: 'admitted',
            replayed: true,
          }),
        );
      });

      const res = await fixture!.post(
        '/managed/local/fork-to-managed',
        {
          sourceSessionId: sessionId,
          sourceWorkspace: fixture!.workspaceDir,
          targetWorkspaceId: 'ws-managed-1',
          title: 'Replay Title',
        },
        { 'Idempotency-Key': 'fork-key-replay-1' },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('x-qwen-idempotent-replay')).toBe('true');
      expect(await res.json()).toMatchObject({
        sessionId: 'managed-sess-replayed',
        replayed: true,
      });
    });
  });

  it('does not mount fork routes when managedLocalWeb is disabled', async () => {
    fixture = await startFixture({ managedLocalWeb: null });
    const res = await fixture.post('/managed/local/fork-preview', {
      sourceSessionId: 'abc',
      sourceWorkspace: fixture.workspaceDir,
    });
    expect(res.status).toBe(404);
  });

  it('refuses fork routes with 409 local_sessions_disabled in managedOnly mode', async () => {
    fixture = await startFixture({ managedLocalWeb: { managedOnly: true } });
    const res = await fixture.post('/managed/local/fork-preview', {
      sourceSessionId: 'abc',
      sourceWorkspace: fixture.workspaceDir,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: 'local_sessions_disabled',
    });
  });

  it('refuses fork from an untrusted workspace with 403 workspace_untrusted', async () => {
    fixture = await startFixture({ trusted: false });
    const sessionId = 'untrusted-session-001';
    await writeFile(
      path.join(fixture.chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({ type: 'user', message: { parts: [{ text: 'secret' }] } })}\n`,
      'utf8',
    );
    const res = await fixture.post('/managed/local/fork-preview', {
      sourceSessionId: sessionId,
      sourceWorkspace: fixture.workspaceDir,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: 'workspace_untrusted',
    });
    expect(fixture.calls).toHaveLength(0);
  });

  it('fails closed with 409 workspace_ambiguous when two active workspaces share the selected path', async () => {
    const duplicateCwd = path.join(tmpdir(), 'fork-ambiguous-workspace');
    const app = express();
    app.use(express.json());
    mountManagedLocalForkRoutes(app, {
      managedLocalWeb: {
        javaUrl: 'http://127.0.0.1:1',
        signingKey: SIGNING_KEY,
        tenantId: 'local-tenant',
        actorId: 'local-actor',
        productScope: 'local:test',
        agentId: 'qwen-code',
      },
      workspaceRegistry: {
        listEntries: () => [
          {
            workspaceId: 'ws-a',
            workspaceCwd: duplicateCwd,
            state: 'active',
            internal: false,
          },
          {
            workspaceId: 'ws-b',
            workspaceCwd: duplicateCwd,
            state: 'active',
            internal: false,
          },
        ],
      } as unknown as WorkspaceRegistry,
    });
    const srv = createServer(app);
    await new Promise<void>((resolve) =>
      srv.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (srv.address() as AddressInfo).port;
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/managed/local/fork-preview`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceSessionId: 'session-ambiguous-001',
            sourceWorkspace: duplicateCwd,
          }),
        },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: 'workspace_ambiguous',
      });
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
