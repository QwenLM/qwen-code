/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient, previewSessionBundle } from '../../src/daemon/index.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

const features = [
  'workspace_session_bundle_export_v1',
  'workspace_session_import_v1',
];
const baseUrl = 'https://daemon.example/base';
const options = { workspaceGeneration: 'gen/?', includeArtifacts: false };
const workspaceId = 'registered/id';
const workspacePath = '/workspaces/registered%2Fid';
const sessionId = '32516961-ef0f-40db-b690-632da08f7c80';

function setup(
  respond: (path: string, init: RequestInit) => Response,
  tags = features,
) {
  const requests = vi.fn(respond);
  const transport: DaemonTransport = {
    type: 'acp-http',
    supportsReplay: true,
    connected: true,
    async fetch() {
      throw new Error('Must use native REST');
    },
    async *subscribeEvents() {},
    dispose() {},
  };
  const client = new DaemonClient({
    baseUrl,
    token: 'session-test',
    transport,
    fetch: async (input, init = {}) => {
      expect(new Headers(init.headers).get('authorization')).toBe(
        'Bearer session-test',
      );
      const path = String(input).slice(baseUrl.length);
      if (path === '/capabilities') {
        return Response.json({
          features: tags,
          workspaces: [
            {
              id: workspaceId,
              workspaceGeneration: options.workspaceGeneration,
            },
          ],
        });
      }
      return requests(path, init);
    },
  });
  return { client, workspace: client.workspaceById(workspaceId), requests };
}

const summary = {
  title: '分析报告',
  sourceSessionId: sessionId,
  artifactMode: 'excluded',
  artifacts: [
    { artifactId: '1', title: '图表', status: 'excluded' },
    { artifactId: '2', title: '链接', status: 'reference' },
    { artifactId: '3', title: '记录', status: 'changed' },
  ],
};

// Only the first ZIP local entry is required for the preview.
function manifestPrefix(overrides: Record<string, unknown> = {}) {
  const data = Buffer.from(
    JSON.stringify({
      format: 'qwen-session',
      version: 1,
      ...summary,
      ...overrides,
    }),
  );
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(0x0800, 6);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE('manifest.json'.length, 26);
  header.writeUInt16LE(2, 28);
  return Buffer.concat([
    header,
    Buffer.from('manifest.json'),
    Buffer.alloc(2),
    data,
  ]);
}

describe('session bundles', () => {
  it('reads a fragmented preview before EOF and preserves the complete binary download', async () => {
    const prefix = manifestPrefix();
    const tail = Buffer.from([0x00, 0xff, 0x88, 0x0d, 0x0a]);
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        writer = controller;
        for (const byte of prefix) controller.enqueue(Uint8Array.of(byte));
      },
    });
    const { workspace, requests } = setup(
      () =>
        new Response(stream, {
          headers: {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="example.zip"',
          },
        }),
    );
    const bundle = await workspace.exportSessionBundle(sessionId, options);
    expect(requests.mock.calls[0]?.[0]).toBe(
      `${workspacePath}/session/${sessionId}/bundle?workspaceGeneration=gen%2F%3F&includeArtifacts=false`,
    );
    expect(bundle.summary).toEqual(summary);
    expect(bundle.filename).toBe('example.zip');
    writer.enqueue(tail);
    writer.close();
    const file = await new Response(bundle.body).blob();
    expect(Buffer.from(await file.arrayBuffer())).toEqual(
      Buffer.concat([prefix, tail]),
    );
    await expect(previewSessionBundle(file)).resolves.toEqual(summary);
  }, 5000);

  it('exposes only validated preview fields from a local manifest', async () => {
    const prefix = manifestPrefix({
      artifacts: summary.artifacts.map((item) => ({
        ...item,
        relativePath: { unexpected: true },
        reason: { unexpected: true },
      })),
    });
    await expect(
      previewSessionBundle(new Blob([prefix])),
    ).resolves.toStrictEqual(summary);
  });

  it('cancels the incoming stream when the caller stops a download', async () => {
    const cancel = vi.fn();
    const { workspace } = setup(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(manifestPrefix());
            },
            cancel,
          }),
          { headers: { 'content-type': 'application/zip' } },
        ),
    );
    const bundle = await workspace.exportSessionBundle(sessionId, options);
    await bundle.body.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  }, 5000);

  it('rejects invalid, compressed, truncated and oversized previews', async () => {
    const compressed = manifestPrefix();
    compressed.writeUInt16LE(8, 8);
    const oversized = manifestPrefix();
    oversized.writeUInt32LE(4 * 1024 * 1024 + 1, 18);
    oversized.writeUInt32LE(4 * 1024 * 1024 + 1, 22);
    for (const data of [
      compressed,
      oversized,
      manifestPrefix().subarray(0, 42),
      manifestPrefix({ version: 2 }),
      manifestPrefix({ requiredFeatures: ['unknown'] }),
      manifestPrefix({ artifactMode: 'partial' }),
      manifestPrefix({ artifactMode: 'complete' }),
      manifestPrefix({
        artifacts: [{ ...summary.artifacts[0], status: 'included' }],
      }),
      manifestPrefix({ artifacts: [{ ...summary.artifacts[0], file: {} }] }),
    ]) {
      await expect(previewSessionBundle(new Blob([data]))).rejects.toThrow();
    }
  });

  it('requests registered files explicitly and exposes display paths from the preview only', async () => {
    const entry = {
      artifactId: '1',
      title: '报告',
      status: 'included',
      file: { relativePath: '报告.md' },
      relativePath: 'ignore',
    };
    const data = manifestPrefix({
      artifactMode: 'partial',
      artifacts: [entry, { ...summary.artifacts[2], status: 'missing' }],
    });
    const { workspace, requests } = setup(
      () =>
        new Response(data, { headers: { 'content-type': 'application/zip' } }),
      [...features, 'workspace_session_bundle_export_files_v1'],
    );
    const download = await workspace.exportSessionBundle(sessionId, {
      ...options,
      includeArtifacts: true,
    });
    expect(requests.mock.calls[0]?.[0]).toContain('includeArtifacts=true');
    expect(download.summary.artifacts).toEqual([
      {
        artifactId: '1',
        title: '报告',
        status: 'included',
        relativePath: '报告.md',
      },
      { ...summary.artifacts[2], status: 'missing' },
    ]);
    await download.body.cancel();
    await expect(
      workspace.exportSessionBundle(sessionId, options),
    ).rejects.toThrow('file selection');
    const empty = manifestPrefix({ artifactMode: 'complete', artifacts: [] });
    expect((await previewSessionBundle(new Blob([empty]))).artifactMode).toBe(
      'complete',
    );
  });

  it('rejects a download from another session', async () => {
    const { workspace } = setup(
      () =>
        new Response(manifestPrefix({ sourceSessionId: 'different' }), {
          headers: { 'content-type': 'application/zip' },
        }),
    );
    await expect(
      workspace.exportSessionBundle(sessionId, options),
    ).rejects.toThrow('requested session');
  });

  it('refuses unsupported exports, stale workspace generations and file selections before downloading', async () => {
    const unsupported = setup(() => Response.json({}), []);
    await expect(
      unsupported.workspace.exportSessionBundle(sessionId, options),
    ).rejects.toMatchObject({
      capability: 'workspace_session_bundle_export_v1',
    });
    expect(unsupported.requests).not.toHaveBeenCalled();

    const { workspace, client, requests } = setup(() => Response.json({}));
    await expect(
      workspace.exportSessionBundle(sessionId, {
        ...options,
        includeArtifacts: true,
      }),
    ).rejects.toMatchObject({
      capability: 'workspace_session_bundle_export_files_v1',
    });
    await expect(
      workspace.exportSessionBundle(sessionId, {
        ...options,
        workspaceGeneration: 'old',
      }),
    ).rejects.toThrow('registered workspace');
    await expect(
      client.workspaceByCwd('/other').exportSessionBundle(sessionId, options),
    ).rejects.toThrow('registered workspace');
    expect(requests).not.toHaveBeenCalled();
  });
});

function imported(operationId: string) {
  return {
    operationId,
    workspaceId,
    workspaceCwd: '/analysis',
    sessionId,
    status: 'succeeded',
    artifacts: [],
  };
}

describe('session imports', () => {
  it('requires an import-capable workspace and rejects artifact requests before posting', async () => {
    const file = new File(['example'], 'example.zip');
    const items = [{ operationId: 'test', file }];
    const config = { ...options, idPolicy: 'preserve' as const };
    const unsupported = setup(
      () => Response.json({}),
      ['workspace_session_bundle_export_v1'],
    );
    await expect(
      unsupported.workspace.importSessions(items, config),
    ).rejects.toMatchObject({
      capability: 'workspace_session_import_v1',
    });
    expect(unsupported.requests).not.toHaveBeenCalled();

    const { workspace, requests } = setup(() => Response.json({}));
    await expect(
      workspace.importSessions(items, { ...config, includeArtifacts: true }),
    ).rejects.toMatchObject({
      capability: 'workspace_session_import_files_v1',
    });
    await expect(
      workspace.importSessions(items, {
        ...config,
        workspaceGeneration: 'old',
      }),
    ).rejects.toThrow('registered workspace');
    expect(requests).not.toHaveBeenCalled();
  });

  it('uploads the explicit file selection to a capable destination', async () => {
    const { workspace, requests } = setup(
      () =>
        Response.json({
          ...imported('copy'),
          artifacts: [
            {
              artifactId: '1',
              title: 'Report',
              status: 'restored',
              relativePath: 'report.md',
            },
          ],
        }),
      [...features, 'workspace_session_import_files_v1'],
    );
    const config = {
      ...options,
      idPolicy: 'preserve' as const,
      includeArtifacts: true,
    };
    const result = await workspace.importSessions(
      [{ operationId: 'copy', file: new File(['bytes'], 'report.zip') }],
      config,
    );
    const form = requests.mock.calls[0]![1].body as FormData;
    expect(JSON.parse(String(form.get('options')))).toEqual(config);
    expect(result[0]?.artifacts).toMatchObject([
      { status: 'restored', relativePath: 'report.md' },
    ]);
  });

  it('checks the requested operation and workspace before returning a receipt', async () => {
    const { workspace, requests } = setup(() =>
      Response.json(imported('first')),
    );
    await expect(workspace.getSessionImport('..')).rejects.toThrow(
      'operation ID',
    );
    expect(requests).not.toHaveBeenCalled();
    await expect(workspace.getSessionImport('other')).rejects.toThrow(
      'Invalid session import receipt',
    );
    await expect(workspace.getSessionImport('first')).resolves.toEqual(
      imported('first'),
    );
  });

  it('skips invalid keys without abandoning later items or polling a direct success', async () => {
    const { workspace, requests } = setup(() =>
      Response.json(imported('valid')),
    );
    const file = new File(['sample'], 'report.zip');
    const results = await workspace.importSessions(
      [
        { file, operationId: 'bad/key' },
        { file, operationId: 'valid' },
      ],
      { ...options, idPolicy: 'preserve' },
    );
    expect(results).toMatchObject([
      {
        operationId: 'bad/key',
        status: 'failed',
        error: { code: 'invalid_operation_id' },
      },
      imported('valid'),
    ]);
    expect(requests).toHaveBeenCalledOnce();
  });

  it('uploads each file with an independent key, polls acceptance and recovers a lost reply without reposting', async () => {
    let polls = 0;
    const { workspace, requests } = setup((path, init) => {
      if (path.endsWith('/legacy'))
        return Response.json(
          ++polls === 1
            ? { operationId: 'legacy', status: 'pending' }
            : imported('legacy'),
        );
      if (path.endsWith('/new')) return Response.json(imported('new'));
      const key = new Headers(init.headers).get('idempotency-key');
      if (key === 'legacy')
        return Response.json({ operationId: key }, { status: 202 });
      if (key === 'bad')
        return Response.json(
          { code: 'incompatible', error: 'Invalid ZIP', retryable: false },
          { status: 422 },
        );
      throw new TypeError('connection lost');
    });
    const files = ['legacy', 'bad', 'new'].map((operationId) => ({
      operationId,
      file: new File(
        [operationId],
        operationId === 'legacy' ? `${sessionId}.jsonl` : '报告.zip',
      ),
    }));
    const config = { ...options, idPolicy: 'regenerate' as const };
    const results = await workspace.importSessions(files, config);
    expect(results).toEqual([
      imported('legacy'),
      {
        operationId: 'bad',
        status: 'failed',
        error: {
          code: 'incompatible',
          message: 'Invalid ZIP',
          retryable: false,
        },
      },
      imported('new'),
    ]);
    const posts = requests.mock.calls.filter(
      ([, init]) => init.method === 'POST',
    );
    expect(posts).toHaveLength(3);
    for (const [index, [path, init]] of posts.entries()) {
      expect(path).toBe(`${workspacePath}/session-imports`);
      const headers = new Headers(init.headers);
      expect(headers.get('idempotency-key')).toBe(files[index]?.operationId);
      expect(headers.has('content-type')).toBe(false);
      const form = init.body as FormData;
      expect(JSON.parse(String(form.get('options')))).toEqual(config);
      const file = form.get('file') as File;
      expect(file.name).toBe(files[index]?.file.name);
      expect(await file.text()).toBe(files[index]?.operationId);
    }
    expect(requests.mock.calls.at(-1)?.[0]).toBe(
      `${workspacePath}/session-imports/new`,
    );
  });

  it('keeps an uncertain upload pending and never exposes a different workspace receipt', async () => {
    const { workspace, requests } = setup((_, init) => {
      if (init.method === 'POST') throw new Error('timeout');
      return Response.json({ ...imported('new'), workspaceId: 'wrong' });
    });
    const results = await workspace.importSessions(
      [{ operationId: 'new', file: new File(['file'], 'test.zip') }],
      { ...options, idPolicy: 'preserve' },
    );
    expect(results).toMatchObject([
      {
        operationId: 'new',
        status: 'pending',
        error: { code: 'session_import_unconfirmed' },
      },
    ]);
    expect(results[0]?.sessionId).toBeUndefined();
    expect(requests).toHaveBeenCalledTimes(2);
  });
});

describe('cross-daemon session transfers', () => {
  const capability = 'workspace_session_transfer_v1';
  const receiverId = '9ef86110-392b-42aa-b07f-fdd62abd9091';
  const target = {
    workspaceId: '0123456789abcdef',
    workspaceCwd: '/analysis',
    workspaceGeneration: 'remote-generation',
  };
  const selection = {
    ...options,
    linkName: 'analysis.eu',
    receiverId,
    targetWorkspaceId: target.workspaceId,
    targetWorkspaceGeneration: target.workspaceGeneration,
  };
  const operationId = 'original-key';
  const receipt = {
    operationId,
    sessionId,
    status: 'cleanup_pending',
    sourceWorkspaceId: workspaceId,
    workspaceId: target.workspaceId,
    receiverId,
    linkName: selection.linkName,
    includeArtifacts: false,
    artifacts: [
      { artifactId: 'report', status: 'excluded', source: 'retained' },
    ],
  };

  it('discovers the selected link through the source workspace', async () => {
    const discovery = { receiverId, workspaces: [target] };
    const { workspace, requests } = setup(
      (path) =>
        Response.json(
          path.endsWith('/session-transfer-targets')
            ? { links: [selection.linkName] }
            : discovery,
        ),
      [capability],
    );
    await expect(workspace.listSessionTransferLinks()).resolves.toEqual([
      selection.linkName,
    ]);
    await expect(
      workspace.discoverSessionTransferTarget(selection.linkName),
    ).resolves.toEqual(discovery);
    expect(requests.mock.calls.map(([path]) => path)).toEqual([
      workspacePath + '/session-transfer-targets',
      workspacePath + '/session-transfer-targets/analysis.eu',
    ]);
  });

  it.each([false, true])(
    'queries a lost response without re-posting until explicit retry (includeArtifacts=%s)',
    async (includeArtifacts) => {
      const body = { ...selection, includeArtifacts };
      const pending = {
        ...receipt,
        includeArtifacts,
        artifacts: includeArtifacts
          ? [
              {
                artifactId: 'report',
                status: 'restored',
                source: 'retained',
                reason: 'shared',
              },
            ]
          : receipt.artifacts,
      };
      let posts = 0;
      const { workspace, requests } = setup(
        (_, init) => {
          if (init.method !== 'POST') return Response.json(pending);
          if (++posts === 1) throw new Error('lost response');
          return Response.json({ ...pending, status: 'completed' });
        },
        [capability],
      );
      const move = () =>
        workspace.moveSessionToDaemon(sessionId, { operationId, ...body });
      await expect(move()).rejects.toThrow('lost response');
      await expect(
        workspace.getSessionTransferStatus(operationId),
      ).resolves.toEqual(pending);
      expect(posts).toBe(1);
      await expect(move()).resolves.toMatchObject({ status: 'completed' });
      expect(requests.mock.calls.map(([path]) => path)).toEqual([
        workspacePath + '/session-transfers',
        workspacePath + '/session-transfers/' + operationId,
        workspacePath + '/session-transfers',
      ]);
      for (const [, init] of requests.mock.calls.filter(
        ([, r]) => r.method === 'POST',
      )) {
        expect(new Headers(init.headers).get('Idempotency-Key')).toBe(
          operationId,
        );
        expect(new Headers(init.headers).get('Content-Type')).toBe(
          'application/json',
        );
        expect(JSON.parse(String(init.body))).toEqual({ sessionId, ...body });
      }
    },
  );

  it('refuses unsupported, stale, invalid, and cancelled requests before sending', async () => {
    const input = { ...selection, operationId };
    const unsupported = setup(() => Response.json(receipt));
    await expect(
      unsupported.workspace.moveSessionToDaemon(sessionId, input),
    ).rejects.toMatchObject({ capability });
    expect(unsupported.requests).not.toHaveBeenCalled();
    const { client, workspace, requests } = setup(
      () => Response.json(receipt),
      [capability],
    );
    await expect(
      client.workspaceById('..').listSessionTransferLinks(),
    ).rejects.toThrow('workspace ID');
    await expect(
      workspace.moveSessionToDaemon(sessionId, {
        ...input,
        workspaceGeneration: 'old',
      }),
    ).rejects.toThrow('registered workspace');
    await expect(
      workspace.moveSessionToDaemon(sessionId, {
        ...input,
        operationId: 'bad/id',
      }),
    ).rejects.toThrow();
    await expect(
      workspace.moveSessionToDaemon(sessionId, {
        ...input,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      workspace.discoverSessionTransferTarget('..'),
    ).rejects.toThrow();
    await expect(
      workspace.getSessionTransferStatus('../other'),
    ).rejects.toThrow();
    expect(requests).not.toHaveBeenCalled();
  });

  it('does not accept a result for a different source, selection, or operation', async () => {
    let reply: unknown;
    const { workspace } = setup(() => Response.json(reply), [capability]);
    for (const change of [
      { sessionId: 'other' },
      { workspaceId: 'abcdef0123456789' },
      { receiverId: sessionId },
      { linkName: 'other' },
      { includeArtifacts: true },
    ]) {
      reply = { ...receipt, ...change };
      await expect(
        workspace.moveSessionToDaemon(sessionId, { ...selection, operationId }),
      ).rejects.toThrow('Invalid session transfer');
    }
    for (const change of [
      { operationId: 'wrong' },
      { sourceWorkspaceId: 'other' },
      { status: 'confirmed' },
      {
        artifacts: [
          { artifactId: 'report', status: 'restored', source: 'released' },
        ],
      },
      {
        artifacts: [
          { artifactId: 'report', status: 'restored', source: 'unknown' },
        ],
      },
    ]) {
      reply = { ...receipt, ...change };
      await expect(
        workspace.getSessionTransferStatus(operationId),
      ).rejects.toThrow('Invalid session transfer');
    }
    reply = { links: ['..'] };
    await expect(workspace.listSessionTransferLinks()).rejects.toThrow();
    reply = {
      receiverId,
      workspaces: [{ ...target, workspaceGeneration: '' }],
    };
    await expect(
      workspace.discoverSessionTransferTarget(selection.linkName),
    ).rejects.toThrow();
  });
});
