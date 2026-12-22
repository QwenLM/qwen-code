/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient, previewSessionBundle } from '../../src/daemon/index.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

const features = ['workspace_session_bundle_export_v1'];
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
    ).rejects.toThrow('includeArtifacts');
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
