/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  setMemoryFilename,
} from '@qwen-code/qwen-code-core/utils/memory-constants.js';
import { createMutationGate } from './auth.js';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';
import {
  InvalidClientIdError,
  type WorkspaceEventBridge,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { mountWorkspaceMemoryRoutes } from './workspace-memory.js';

type RecordedEvent = Omit<BridgeEvent, 'id' | 'v'>;

function buildBridgeStub(
  opts: {
    knownIds?: Iterable<string>;
  } = {},
): WorkspaceEventBridge & { events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const known = new Set<string>(opts.knownIds ?? []);
  return {
    events,
    publishWorkspaceEvent(event: RecordedEvent) {
      events.push(event);
    },
    knownClientIds() {
      return new Set(known);
    },
  };
}

function buildApp(opts: {
  bridge: WorkspaceEventBridge;
  boundWorkspace: string;
  strictNoToken?: boolean;
  collectStatus?: Parameters<
    typeof mountWorkspaceMemoryRoutes
  >[1]['collectStatus'];
}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const mutate = createMutationGate({
    tokenConfigured: opts.strictNoToken !== true,
    requireAuth: false,
  });
  mountWorkspaceMemoryRoutes(app, {
    bridge: opts.bridge,
    boundWorkspace: opts.boundWorkspace,
    ...(opts.collectStatus ? { collectStatus: opts.collectStatus } : {}),
    mutate,
    parseClientId: (req, res) => {
      const raw = req.get('x-qwen-client-id');
      if (raw === undefined || raw === '') return undefined;
      if (raw.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(raw)) {
        res.status(400).json({
          error: '`X-Qwen-Client-Id` must be a non-empty token',
          code: 'invalid_client_id',
        });
        return null;
      }
      return raw;
    },
    safeBody: (req) => {
      const raw = req.body;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return Object.create(null) as Record<string, unknown>;
      }
      const out = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          continue;
        }
        out[k] = v;
      }
      return out;
    },
  });
  return app;
}

function resetContextFilenames(): void {
  setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
}

describe('workspace memory routes', () => {
  let tmp: string;
  let workspace: string;
  let globalDir: string;
  let getGlobalQwenDirSpy: MockInstance<typeof Storage.getGlobalQwenDir>;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-serve-memory-'));
    workspace = path.join(tmp, 'workspace');
    globalDir = path.join(tmp, 'global');
    await fs.mkdir(workspace, { recursive: true });
    getGlobalQwenDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(globalDir);
    resetContextFilenames();
  });

  afterEach(async () => {
    resetContextFilenames();
    getGlobalQwenDirSpy.mockRestore();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  describe('GET /workspace/memory', () => {
    it('returns idle status when no QWEN.md or AGENTS.md exists anywhere', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        v: 1,
        workspaceCwd: workspace,
        initialized: false,
        files: [],
        totalBytes: 0,
        fileCount: 0,
        ruleCount: 0,
      });
    });

    it('reports workspace and global QWEN.md files with byte counts', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      const wsContent = 'workspace memory\n';
      await fs.writeFile(wsFile, wsContent, 'utf8');

      await fs.mkdir(globalDir, { recursive: true });
      const globalFile = path.join(globalDir, 'QWEN.md');
      const globalContent = 'global memory\n';
      await fs.writeFile(globalFile, globalContent, 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory');

      expect(res.status).toBe(200);
      expect(res.body.initialized).toBe(true);
      expect(res.body.fileCount).toBe(2);
      expect(res.body.ruleCount).toBe(0);
      expect(res.body.totalBytes).toBe(
        Buffer.byteLength(wsContent) + Buffer.byteLength(globalContent),
      );
      const paths = (res.body.files as Array<{ path: string }>).map(
        (f) => f.path,
      );
      expect(paths).toEqual(expect.arrayContaining([wsFile, globalFile]));
      for (const file of res.body.files as Array<Record<string, unknown>>) {
        expect(file).not.toHaveProperty('content');
      }
    });

    it('returns the global file text with content=true', async () => {
      await fs.mkdir(globalDir, { recursive: true });
      const globalFile = path.join(globalDir, 'QWEN.md');
      await fs.writeFile(globalFile, 'global memory\n', 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      expect(res.body.files).toEqual([
        {
          kind: 'memory_file',
          path: globalFile,
          scope: 'global',
          bytes: Buffer.byteLength('global memory\n'),
          content: 'global memory\n',
        },
      ]);
    });

    it('marks content truncated past the 1 MB cap', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(1024 * 1024 + 5), 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      const [file] = res.body.files as Array<{
        content: string;
        truncated?: boolean;
      }>;
      expect(file.truncated).toBe(true);
      expect(file.content).toHaveLength(1024 * 1024);
    });

    it('returns complete BOM-free UTF-8 content at the 1 MB cap', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      const content = 'a'.repeat(1024 * 1024);
      await fs.writeFile(wsFile, content);
      const app = buildApp({
        bridge: buildBridgeStub(),
        boundWorkspace: workspace,
      });

      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      expect(res.body.files).toEqual([
        {
          kind: 'memory_file',
          path: wsFile,
          scope: 'workspace',
          bytes: content.length,
          content,
        },
      ]);
    });

    it.each(['workspace', 'global'] as const)(
      'refuses content outside the %s root while retaining metadata',
      async (scope) => {
        const root = scope === 'workspace' ? workspace : globalDir;
        await fs.mkdir(root, { recursive: true });
        const outside = path.join(tmp, 'outside.md');
        await fs.writeFile(outside, 'outside memory\n');
        const memoryFile = path.join(root, 'QWEN.md');
        await fs.symlink(outside, memoryFile);

        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
          { kind: 'memory_file', path: memoryFile, scope, bytes: 15 },
        ]);
        expect(res.body.errors).toEqual([
          expect.objectContaining({
            kind: 'memory_file',
            status: 'error',
            error: expect.any(String),
            hint: memoryFile,
          }),
        ]);
      },
    );

    it.each(['workspace', 'global'] as const)(
      'reads a symlink whose target stays within the %s root',
      async (scope) => {
        const root = scope === 'workspace' ? workspace : globalDir;
        await fs.mkdir(root, { recursive: true });
        const target = path.join(root, 'notes.md');
        await fs.writeFile(target, 'linked memory\n');
        const memoryFile = path.join(root, 'QWEN.md');
        await fs.symlink(target, memoryFile);

        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
          {
            kind: 'memory_file',
            path: memoryFile,
            scope,
            bytes: 14,
            content: 'linked memory\n',
          },
        ]);
        expect(res.body.errors).toBeUndefined();
      },
    );

    it('bounds large-file reads and completes short descriptor reads', async () => {
      const cap = 1024 * 1024;
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(8 * cap));
      const handle = await fs.open(wsFile, 'r');
      const read = handle.read.bind(handle);
      const readSpy = vi
        .spyOn(handle, 'read')
        .mockImplementation((async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) =>
          read(
            buffer,
            offset,
            Math.min(length, 64 * 1024),
            position,
          )) as typeof handle.read);
      const openSpy = vi.spyOn(fs, 'open').mockResolvedValue(handle);
      const readFileSpy = vi.spyOn(fs, 'readFile');
      try {
        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files[0]).toMatchObject({
          bytes: 8 * cap,
          content: 'x'.repeat(cap),
          truncated: true,
        });
        expect(readFileSpy).not.toHaveBeenCalled();
        expect(readSpy).toHaveBeenCalledWith(
          expect.objectContaining({ byteLength: cap + 1 }),
          0,
          cap + 1,
          0,
        );
        expect(readSpy.mock.calls.length).toBeGreaterThan(1);
      } finally {
        readFileSpy.mockRestore();
        openSpy.mockRestore();
        readSpy.mockRestore();
        await handle.close();
      }
    });

    it('returns a complete UTF-8 prefix when the cap splits a character', async () => {
      const prefix = 'x'.repeat(1024 * 1024 - 1);
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, `${prefix}中\n`);
      const app = buildApp({
        bridge: buildBridgeStub(),
        boundWorkspace: workspace,
      });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      expect(res.body.files[0]).toMatchObject({
        content: prefix,
        truncated: true,
      });
    });

    it('omits content for a memory file that is not valid UTF-8', async () => {
      await fs.mkdir(globalDir, { recursive: true });
      const globalFile = path.join(globalDir, 'QWEN.md');
      // What PowerShell `>` redirection writes. Serving it as lossy text
      // would still look complete to the panel, whose `mode=replace` save
      // then rewrites the real bytes with no backup.
      await fs.writeFile(
        globalFile,
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from('# Memory 中文\n', 'utf16le'),
        ]),
      );

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).get('/workspace/memory?content=true');

      expect(res.status).toBe(200);
      const [file] = res.body.files as Array<Record<string, unknown>>;
      expect(file['path']).toBe(globalFile);
      expect(file['truncated']).toBe(true);
      expect(file).not.toHaveProperty('content');
    });

    it.each(
      [
        { encoding: 'UTF-8 BOM', prefix: [0xef, 0xbb, 0xbf] },
        { encoding: 'UTF-16 BOM', prefix: [0xff, 0xfe] },
        { encoding: 'invalid UTF-8', prefix: [0x80] },
      ].flatMap((fixture) =>
        [32, 1024 * 1024].map((bytes) => ({ ...fixture, bytes })),
      ),
    )(
      'marks withheld $encoding workspace content read-only at $bytes bytes',
      async ({ prefix, bytes }) => {
        const wsFile = path.join(workspace, 'QWEN.md');
        const original = Buffer.alloc(bytes, 0x61);
        original.set(prefix);
        await fs.writeFile(wsFile, original);
        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });

        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([
          {
            kind: 'memory_file',
            path: wsFile,
            scope: 'workspace',
            bytes,
            truncated: true,
          },
        ]);
        expect(await fs.readFile(wsFile)).toEqual(original);
      },
    );

    it('flags a torn read (size changed between stat and open) as truncated', async () => {
      // Memory writes are truncate-then-write; a read landing inside that
      // window captures a prefix. The entry must not report that prefix
      // as the file's full text.
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(100), 'utf8');
      const resolved = await fs.realpath(wsFile);
      const realOpen = fs.open;
      const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
        target: Parameters<typeof fs.open>[0],
        ...rest: unknown[]
      ) => {
        if (String(target) === resolved) await fs.truncate(wsFile, 40);
        return Reflect.apply(realOpen, fs, [target, ...rest]);
      }) as typeof fs.open);
      try {
        const bridge = buildBridgeStub();
        const app = buildApp({ bridge, boundWorkspace: workspace });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        const [file] = res.body.files as Array<{
          content?: string;
          truncated?: boolean;
        }>;
        expect(file.truncated).toBe(true);
        expect(file.content).toBeUndefined();
      } finally {
        openSpy.mockRestore();
      }
    });

    it('does not certify a same-size rewrite during the read as complete', async () => {
      const wsFile = path.join(workspace, 'QWEN.md');
      await fs.writeFile(wsFile, 'x'.repeat(100));
      const handle = await fs.open(wsFile, 'r');
      const read = handle.read.bind(handle);
      const readSpy = vi.spyOn(handle, 'read').mockImplementation((async (
        ...args: unknown[]
      ) => {
        const result = await Reflect.apply(read, handle, args);
        await fs.writeFile(wsFile, 'y'.repeat(100));
        await fs.utimes(wsFile, new Date(), new Date(Date.now() + 2000));
        return result;
      }) as typeof handle.read);
      const openSpy = vi.spyOn(fs, 'open').mockResolvedValue(handle);
      try {
        const app = buildApp({
          bridge: buildBridgeStub(),
          boundWorkspace: workspace,
        });
        const res = await request(app).get('/workspace/memory?content=true');

        expect(res.status).toBe(200);
        expect(res.body.files[0]).toMatchObject({ truncated: true });
        expect(res.body.files[0]).not.toHaveProperty('content');
      } finally {
        openSpy.mockRestore();
        readSpy.mockRestore();
        await handle.close();
      }
    });
  });

  describe('POST /workspace/memory', () => {
    it('appends to workspace QWEN.md and emits memory_changed', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'append', content: '- entry one' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.mode).toBe('append');
      expect(res.body.filePath).toBe(path.join(workspace, 'QWEN.md'));

      const written = await fs.readFile(
        path.join(workspace, 'QWEN.md'),
        'utf8',
      );
      expect(written).toContain('- entry one');

      const events = (bridge as unknown as { events: RecordedEvent[] }).events;
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('memory_changed');
      const data = events[0]?.data as Record<string, unknown>;
      expect(data['scope']).toBe('workspace');
      expect(data['mode']).toBe('append');
      expect(data['filePath']).toBe(path.join(workspace, 'QWEN.md'));
    });

    it('replaces workspace QWEN.md when mode=replace', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const filePath = path.join(workspace, 'QWEN.md');
      await fs.writeFile(filePath, 'old\n', 'utf8');

      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'replace', content: 'new\n' });

      expect(res.status).toBe(200);
      const written = await fs.readFile(filePath, 'utf8');
      expect(written).toBe('new\n');
    });

    it('writes to the global ~/.qwen directory when scope=global', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'global', mode: 'append', content: '- global note' });

      expect(res.status).toBe(200);
      expect(res.body.filePath).toBe(path.join(globalDir, 'QWEN.md'));
      const written = await fs.readFile(
        path.join(globalDir, 'QWEN.md'),
        'utf8',
      );
      expect(written).toContain('- global note');
    });

    it('rejects 400 invalid_scope on unknown scope value', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'all', content: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_scope');
    });

    it('rejects 400 invalid_mode on unknown mode value', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'merge', content: 'x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_mode');
    });

    it('rejects 400 invalid_content for non-string content', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', content: 123 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_content');
    });

    it('rejects 400 content_too_large above the 1 MB limit', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const big = 'x'.repeat(1024 * 1024 + 1);
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', content: big });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('content_too_large');
    });

    it('returns token_required when the injected strict gate fails closed', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({
        bridge,
        boundWorkspace: workspace,
        strictNoToken: true,
      });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', content: '- x' });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
    });

    it('rejects 400 invalid_client_id when X-Qwen-Client-Id is unknown', async () => {
      const bridge = buildBridgeStub({ knownIds: ['client_known'] });
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .set('X-Qwen-Client-Id', 'client_unknown')
        .send({ scope: 'workspace', content: '- x' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });

    it('suppresses memory_changed event when append content is whitespace only', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'append', content: '\n\n  \n' });
      expect(res.status).toBe(200);
      expect(res.body.changed).toBe(false);
      const events = (bridge as unknown as { events: RecordedEvent[] }).events;
      expect(events).toHaveLength(0);
    });

    it('returns 413 memory_file_too_large when existing QWEN.md exceeds the 16 MB cap', async () => {
      // Write a 17 MB existing QWEN.md, then attempt append. The
      // helper's pre-read `fs.stat` must refuse with the typed
      // error → the route maps it to 413.
      const filePath = path.join(workspace, 'QWEN.md');
      // 17 MB of `x` characters. Bypass the helper's mutex / cap by
      // writing directly via fs (simulating an externally-grown file
      // outside the daemon's control).
      const big = 'x'.repeat(17 * 1024 * 1024);
      await fs.writeFile(filePath, big, 'utf8');

      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .send({ scope: 'workspace', mode: 'append', content: '- entry' });

      expect(res.status).toBe(413);
      expect(res.body.code).toBe('memory_file_too_large');
      expect(res.body.scope).toBe('workspace');
      expect(res.body.mode).toBe('append');
      expect(res.body.bytes).toBe(17 * 1024 * 1024);
      expect(res.body.limit).toBe(16 * 1024 * 1024);
      // Default response: no filePath, no path-embedding error message.
      expect(res.body.filePath).toBeUndefined();
      expect(res.body.error).not.toContain(filePath);
    });

    // Where permission bits do not bind (Windows ignores them; root
    // holding CAP_DAC_OVERRIDE bypasses them) the directory stays
    // writable, the POST succeeds with 200, and the EACCES path this test
    // exercises is unreachable. The route logic itself is
    // platform-agnostic; the Ubuntu + macOS runs cover it.
    it.skipIf(!arePermissionBitsEnforced())(
      'omits errorMessage + filePath in 500/413 responses unless QWEN_SERVE_DEBUG is on',
      async () => {
        // Default: production response carries no `errorMessage` or
        // `filePath` fields — operators read the daemon stderr log
        // for the path. Setting QWEN_SERVE_DEBUG=1 enables both.
        const bridge = buildBridgeStub();
        const app = buildApp({ bridge, boundWorkspace: workspace });

        // Force a 500 by making the workspace QWEN.md unwritable. We
        // chmod the WORKSPACE directory (not the file) so `mkdir` and
        // `writeFile` will fail with EACCES.
        const before = await fs.stat(workspace);
        await fs.chmod(workspace, 0o555);
        const prevDebug = process.env['QWEN_SERVE_DEBUG'];
        try {
          delete process.env['QWEN_SERVE_DEBUG'];
          const res = await request(app).post('/workspace/memory').send({
            scope: 'workspace',
            mode: 'append',
            content: '- entry',
          });
          expect(res.status).toBe(500);
          expect(res.body.code).toBe('file_error');
          expect(res.body.scope).toBe('workspace');
          expect(res.body.mode).toBe('append');
          // Default response: no errorMessage, no filePath.
          expect(res.body.errorMessage).toBeUndefined();
          expect(res.body.filePath).toBeUndefined();

          // Toggle debug back on; the same payload now carries the
          // detail.
          process.env['QWEN_SERVE_DEBUG'] = '1';
          const debugRes = await request(app).post('/workspace/memory').send({
            scope: 'workspace',
            mode: 'append',
            content: '- entry',
          });
          expect(debugRes.status).toBe(500);
          expect(typeof debugRes.body.errorMessage).toBe('string');
        } finally {
          if (prevDebug === undefined) delete process.env['QWEN_SERVE_DEBUG'];
          else process.env['QWEN_SERVE_DEBUG'] = prevDebug;
          await fs.chmod(workspace, before.mode);
        }
      },
    );

    it('returns 500 memory_discovery_failed when GET helper throws unexpectedly', async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({
        bridge,
        boundWorkspace: workspace,
        collectStatus: async () => {
          throw new Error('boom');
        },
      });
      const res = await request(app).get('/workspace/memory');
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('memory_discovery_failed');
    });

    it('stamps originatorClientId on the memory_changed event for known clients', async () => {
      const bridge = buildBridgeStub({ knownIds: ['client_a'] });
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app)
        .post('/workspace/memory')
        .set('X-Qwen-Client-Id', 'client_a')
        .send({ scope: 'workspace', mode: 'append', content: '- x' });
      expect(res.status).toBe(200);
      const events = (bridge as unknown as { events: RecordedEvent[] }).events;
      expect(events[0]?.originatorClientId).toBe('client_a');
    });

    // Reference InvalidClientIdError in case future refactors rename
    // it — keeps the import non-tree-shakeable surface a real symbol.
    it('exposes InvalidClientIdError from the bridge module', () => {
      expect(typeof InvalidClientIdError).toBe('function');
    });
  });
});
