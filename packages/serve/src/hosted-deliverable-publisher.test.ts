/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedSessionStoreHttpError,
  type ManagedDeliverableContentProvenance,
  type ManagedDeliverableRecord,
  type ManagedDeliverableRecordItem,
  type ManagedDeliverableStoreClient,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  checkHostedRecordArtifactInput,
  createHostedDeliverableTrackingState,
  HostedDeliverablePublisher,
  hostedDeliverableMaxContentBytes,
  hostedDeliverableTrackingOptions,
  HOSTED_RECORD_ARTIFACT_MAX_METADATA_KEYS,
  isHostedRecordArtifactEnabled,
  type HostedDeliverableChunkReader,
} from './hosted-deliverable-publisher.js';
import { MANAGED_DELIVERABLE_MAX_TOTAL_BYTES } from './managed-runtime-provider-protocol.js';

async function collectBody(
  body: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Buffer> {
  if (body instanceof Uint8Array) return Buffer.from(body);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe('hosted-deliverable-publisher', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults record_artifact off and enables only on explicit true', () => {
    vi.stubEnv('QWEN_MANAGED_AGENT_RECORD_ARTIFACT_ENABLED', '');
    expect(isHostedRecordArtifactEnabled()).toBe(false);
    vi.stubEnv('QWEN_MANAGED_AGENT_RECORD_ARTIFACT_ENABLED', '1');
    expect(isHostedRecordArtifactEnabled()).toBe(false);
    vi.stubEnv('QWEN_MANAGED_AGENT_RECORD_ARTIFACT_ENABLED', 'true');
    expect(isHostedRecordArtifactEnabled()).toBe(true);
    expect(isHostedRecordArtifactEnabled(false)).toBe(false);
    expect(isHostedRecordArtifactEnabled(true)).toBe(true);
  });

  it('clamps deliverableMaxContentBytes to the 128 MiB chunk protocol ceiling', () => {
    vi.stubEnv('QWEN_MANAGED_AGENT_DELIVERABLE_MAX_CONTENT_BYTES', '');
    expect(
      hostedDeliverableMaxContentBytes(MANAGED_DELIVERABLE_MAX_TOTAL_BYTES * 4),
    ).toBe(MANAGED_DELIVERABLE_MAX_TOTAL_BYTES);
    vi.stubEnv(
      'QWEN_MANAGED_AGENT_DELIVERABLE_MAX_CONTENT_BYTES',
      String(MANAGED_DELIVERABLE_MAX_TOTAL_BYTES * 2),
    );
    expect(hostedDeliverableMaxContentBytes()).toBe(
      MANAGED_DELIVERABLE_MAX_TOTAL_BYTES,
    );
    vi.stubEnv('QWEN_MANAGED_AGENT_DELIVERABLE_MAX_CONTENT_BYTES', '1048576');
    expect(hostedDeliverableMaxContentBytes()).toBe(1048576);
  });

  it('validates record_artifact inputs strictly', () => {
    expect(
      checkHostedRecordArtifactInput({
        title: 'Summary',
        workspacePath: 'reports/summary.md',
      }),
    ).toEqual({
      input: { title: 'Summary', workspacePath: 'reports/summary.md' },
    });
    expect(
      checkHostedRecordArtifactInput({
        title: 'Legacy',
        path: 'reports/summary.md',
      }).error,
    ).toContain('"path" is not supported');
    expect(
      checkHostedRecordArtifactInput({
        title: 'Escape',
        workspacePath: '../secret.txt',
      }).error,
    ).toContain('relative');
    expect(
      checkHostedRecordArtifactInput({
        title: 'Absolute',
        workspacePath: '/etc/passwd',
      }).error,
    ).toContain('relative');
    expect(
      checkHostedRecordArtifactInput({
        title: 'Root',
        workspacePath: '.',
      }).error,
    ).toContain('file inside the Session working directory');
    expect(
      checkHostedRecordArtifactInput({
        title: 'Bad URL',
        url: 'javascript:alert(1)',
      }).error,
    ).toContain('HTTP or HTTPS');
    expect(
      checkHostedRecordArtifactInput({
        title: 'Cred URL',
        url: 'https://user:pass@example.com/a',
      }).error,
    ).toContain('credentials');
    expect(
      checkHostedRecordArtifactInput({
        title: 'Both',
        workspacePath: 'a.md',
        url: 'https://example.com/a',
      }).error,
    ).toContain('exactly one');

    const tooManyMetadata: Record<string, string> = {};
    for (let i = 0; i <= HOSTED_RECORD_ARTIFACT_MAX_METADATA_KEYS; i++) {
      tooManyMetadata[`k${i}`] = 'v';
    }
    expect(
      checkHostedRecordArtifactInput({
        title: 'Too many keys',
        workspacePath: 'a.md',
        metadata: tooManyMetadata,
      }).error,
    ).toContain(`at most ${HOSTED_RECORD_ARTIFACT_MAX_METADATA_KEYS}`);
  });

  it('streams multi-chunk workspace deliverables without buffering whole file upfront', async () => {
    const recordedCalls: Array<readonly ManagedDeliverableRecordItem[]> = [];
    const uploadedPayloads: Array<{
      deliverableId: string;
      bytes: Buffer;
      expectedRevision?: number;
      mimeType?: string;
      provenance?: ManagedDeliverableContentProvenance;
    }> = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        recordedCalls.push(req.deliverables);
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, idx): ManagedDeliverableRecord => ({
              id: `deliv_${idx + 1}`,
              revision: 1,
              storage: item.storage ?? 'workspace',
              content_status: item.contentStatus ?? 'none',
              workspace_path: item.workspacePath,
            }),
          ),
        };
      },
      async uploadDeliverableContent(req) {
        const bytes = await collectBody(req.body);
        uploadedPayloads.push({
          deliverableId: req.deliverableId,
          bytes,
          expectedRevision: req.expectedRevision,
          mimeType: req.mimeType,
          provenance: req.provenance,
        });
        return {
          id: req.deliverableId,
          revision: 1,
          storage: 'workspace',
          content_status: 'available',
          size_bytes: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      },
    };

    const chunk1 = Buffer.from('A'.repeat(16));
    const chunk2 = Buffer.from('B'.repeat(12));
    const full = Buffer.concat([chunk1, chunk2]);
    const offsetsSeen: number[] = [];
    const readChunk: HostedDeliverableChunkReader = async (input) => {
      offsetsSeen.push(input.offset);
      if (input.offset === 0) {
        return {
          status: 'ok',
          workspacePath: 'reports/chart.png',
          sizeBytes: full.byteLength,
          offset: 0,
          bytesBase64: chunk1.toString('base64'),
          eof: false,
          fingerprint: 'fp-1',
          mimeType: 'image/png',
        };
      }
      expect(input.expectedFingerprint).toBe('fp-1');
      return {
        status: 'ok',
        workspacePath: 'reports/chart.png',
        sizeBytes: full.byteLength,
        offset: chunk1.byteLength,
        bytesBase64: chunk2.toString('base64'),
        eof: true,
        fingerprint: 'fp-1',
        mimeType: 'image/png',
      };
    };

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        source: 'hook',
        hookEventName: 'PostToolUse',
      },
      [
        {
          title: 'chart.png',
          kind: 'image',
          storage: 'workspace',
          workspacePath: 'reports/chart.png',
        },
        {
          title: 'PR Link',
          kind: 'link',
          storage: 'external_url',
          url: 'https://example.com/pull/42',
        },
      ],
    );

    expect(offsetsSeen).toEqual([0, 16]);
    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[0]![0]).toMatchObject({
      source: 'hook',
      hookEventName: 'PostToolUse',
      toolName: 'run_shell_command',
      toolCallId: 'call-1',
      workspacePath: 'reports/chart.png',
      mimeType: 'image/png',
    });
    expect(recordedCalls[0]![0]!.sizeBytes).toBeUndefined();
    expect(recordedCalls[1]![0]).toMatchObject({
      source: 'hook',
      storage: 'external_url',
      url: 'https://example.com/pull/42',
    });
    expect(uploadedPayloads).toHaveLength(1);
    expect(uploadedPayloads[0]!.bytes.equals(full)).toBe(true);
    expect(uploadedPayloads[0]!.mimeType).toBe('image/png');
    expect(uploadedPayloads[0]!.provenance).toEqual({
      turnId: 'turn-1',
      source: 'hook',
      toolName: 'run_shell_command',
      toolCallId: 'call-1',
      hookEventName: 'PostToolUse',
    });
  });

  it('records contentStatus=oversized when worker preflight or server 413 reports oversize without throwing', async () => {
    const recorded: ManagedDeliverableRecordItem[] = [];
    let uploadCalls = 0;
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        recorded.push(...req.deliverables);
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map((item) => ({
            id: 'deliv_1',
            revision: 1,
            storage: item.storage ?? 'workspace',
            content_status: item.contentStatus ?? 'none',
            workspace_path: item.workspacePath,
          })),
        };
      },
      async uploadDeliverableContent() {
        uploadCalls++;
        throw new ManagedSessionStoreHttpError(
          413,
          'deliverable_content_too_large',
          'Too large',
        );
      },
    };

    const readChunk: HostedDeliverableChunkReader = async (input) => {
      if (input.path === 'huge.bin') {
        return {
          status: 'oversized',
          workspacePath: 'huge.bin',
          sizeBytes: 64 * 1024 * 1024,
        };
      }
      return {
        status: 'ok',
        workspacePath: input.path,
        sizeBytes: 100,
        offset: 0,
        bytesBase64: Buffer.from('x'.repeat(100)).toString('base64'),
        eof: true,
        fingerprint: 'fp-2',
      };
    };

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        source: 'tool',
      },
      [
        {
          title: 'huge.bin',
          storage: 'workspace',
          workspacePath: 'huge.bin',
        },
        {
          title: 'server-oversized.md',
          storage: 'workspace',
          workspacePath: 'server-oversized.md',
        },
      ],
    );

    expect(uploadCalls).toBe(1);
    expect(recorded).toHaveLength(3);
    expect(recorded[0]).toMatchObject({
      workspacePath: 'huge.bin',
      contentStatus: 'oversized',
      sizeBytes: 64 * 1024 * 1024,
    });
    expect(recorded[1]).toMatchObject({
      workspacePath: 'server-oversized.md',
    });
    expect(recorded[2]).toMatchObject({
      workspacePath: 'server-oversized.md',
      contentStatus: 'oversized',
    });
  });

  it('skips readChunk and upload when updateOnly=true targets an untracked file and swallows transient errors', async () => {
    const uploads = vi.fn();
    let callCount = 0;
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        callCount++;
        if (req.deliverables[0]?.title === 'boom') {
          throw new Error('store unavailable');
        }
        return { turnId: 'turn-1', deliverables: [] };
      },
      uploadDeliverableContent: uploads,
    };
    const readChunk = vi.fn<HostedDeliverableChunkReader>(async (input) => ({
      status: 'ok',
      workspacePath: input.path,
      sizeBytes: 5,
      offset: 0,
      bytesBase64: Buffer.from('hello').toString('base64'),
      eof: true,
      fingerprint: 'fp-3',
    }));

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    await expect(
      publisher.publish(
        {
          promptId: 'prompt-1',
          toolCallId: 'call-1',
          toolName: 'write_file',
          source: 'tool',
        },
        [
          {
            title: 'boom',
            storage: 'external_url',
            url: 'https://example.com/1',
          },
          {
            title: 'app.ts',
            storage: 'workspace',
            workspacePath: 'src/app.ts',
            updateOnly: true,
          },
        ],
      ),
    ).resolves.toBeUndefined();

    expect(callCount).toBe(2);
    expect(readChunk).not.toHaveBeenCalled();
    expect(uploads).not.toHaveBeenCalled();
  });

  it('probes updateOnly=true tracked deliverables, uploads changes, and downgrades to oversized when grown', async () => {
    const recorded: ManagedDeliverableRecordItem[] = [];
    const uploaded: Array<{ id: string; bytes: Buffer; revision?: number }> =
      [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        recorded.push(...req.deliverables);
        return {
          turnId: 'turn-2',
          deliverables: req.deliverables.map((item) => ({
            id:
              item.workspacePath === 'src/tracked.ts'
                ? 'deliv_tracked'
                : 'deliv_grown',
            revision: 2,
            storage: 'workspace',
            content_status: item.contentStatus ?? 'available',
            workspace_path: item.workspacePath,
            sha256: '0'.repeat(64),
          })),
        };
      },
      async uploadDeliverableContent(req) {
        const bytes = await collectBody(req.body);
        uploaded.push({
          id: req.deliverableId,
          bytes,
          revision: req.expectedRevision,
        });
        return {
          id: req.deliverableId,
          revision: 3,
          storage: 'workspace',
          content_status: 'available',
          size_bytes: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      },
    };
    const readChunk = vi.fn<HostedDeliverableChunkReader>(async (input) => {
      if (input.path === 'src/grown.ts') {
        return {
          status: 'oversized',
          workspacePath: 'src/grown.ts',
          sizeBytes: 64 * 1024 * 1024,
        };
      }
      return {
        status: 'ok',
        workspacePath: input.path,
        sizeBytes: 12,
        offset: 0,
        bytesBase64: Buffer.from('export {};\n\n').toString('base64'),
        eof: true,
        fingerprint: 'fp-tracked',
        mimeType: 'text/typescript',
      };
    });

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    await publisher.publish(
      {
        promptId: 'prompt-2',
        toolCallId: 'call-2',
        toolName: 'edit',
        source: 'tool',
      },
      [
        {
          title: 'tracked.ts',
          storage: 'workspace',
          workspacePath: 'src/tracked.ts',
          updateOnly: true,
        },
        {
          title: 'grown.ts',
          storage: 'workspace',
          workspacePath: 'src/grown.ts',
          updateOnly: true,
        },
      ],
    );

    expect(readChunk).toHaveBeenCalledTimes(2);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.id).toBe('deliv_tracked');
    expect(uploaded[0]!.revision).toBe(2);
    expect(uploaded[0]!.bytes.toString('utf8')).toBe('export {};\n\n');
    expect(recorded).toHaveLength(3);
    expect(recorded[0]).toMatchObject({
      workspacePath: 'src/tracked.ts',
      updateOnly: true,
    });
    expect(recorded[1]).toMatchObject({
      workspacePath: 'src/grown.ts',
      updateOnly: true,
    });
    expect(recorded[2]).toMatchObject({
      workspacePath: 'src/grown.ts',
      contentStatus: 'oversized',
      sizeBytes: 64 * 1024 * 1024,
    });
  });

  it('normalizes leading ./ workspace paths and drops out-of-workspace hook paths', async () => {
    const recorded: ManagedDeliverableRecordItem[] = [];
    const uploaded: Buffer[] = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        recorded.push(...req.deliverables);
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map((item) => ({
            id: 'deliv_norm',
            revision: 1,
            storage: item.storage ?? 'workspace',
            content_status: item.contentStatus ?? 'none',
            workspace_path: item.workspacePath,
          })),
        };
      },
      async uploadDeliverableContent(req) {
        const bytes = await collectBody(req.body);
        uploaded.push(bytes);
        return {
          id: req.deliverableId,
          revision: 1,
          storage: 'workspace',
          content_status: 'available',
          size_bytes: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      },
    };
    const seenPaths: string[] = [];
    const readChunk: HostedDeliverableChunkReader = async (input) => {
      seenPaths.push(input.path);
      if (input.path === 'escape.bin') {
        return { status: 'outside_workspace' };
      }
      return {
        status: 'ok',
        workspacePath: input.path,
        sizeBytes: 3,
        offset: 0,
        bytesBase64: Buffer.from('abc').toString('base64'),
        eof: true,
        fingerprint: 'fp-norm',
      };
    };

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'read_file',
        source: 'hook',
        hookEventName: 'PostToolUse',
      },
      [
        {
          title: 'plot.png',
          storage: 'workspace',
          workspacePath: './charts/plot.png',
        },
        {
          title: 'dot',
          storage: 'workspace',
          workspacePath: '.',
        },
        {
          title: 'traversal',
          storage: 'workspace',
          workspacePath: '../secret.txt',
        },
        {
          title: 'symlink-escape',
          storage: 'workspace',
          workspacePath: 'escape.bin',
        },
      ],
    );

    expect(seenPaths).toEqual(['charts/plot.png', 'escape.bin']);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.workspacePath).toBe('charts/plot.png');
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.toString('utf8')).toBe('abc');
  });

  it('handles tracked empty workspace files on updateOnly probes based on stored content_status and digest', async () => {
    const emptySha = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    let storedStatus: 'available' | 'none' = 'available';
    let storedSha: string | undefined = emptySha;
    const uploaded: Buffer[] = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables() {
        return {
          turnId: 'turn-1',
          deliverables: [
            {
              id: 'deliv_empty',
              revision: 1,
              storage: 'workspace',
              content_status: storedStatus,
              workspace_path: 'notes/empty.txt',
              ...(storedSha ? { sha256: storedSha } : {}),
            },
          ],
        };
      },
      async uploadDeliverableContent(req) {
        const bytes = await collectBody(req.body);
        uploaded.push(bytes);
        storedStatus = 'available';
        storedSha = createHash('sha256').update(bytes).digest('hex');
        return {
          id: req.deliverableId,
          revision: 1,
          storage: 'workspace',
          content_status: 'available',
          size_bytes: bytes.byteLength,
          sha256: storedSha,
        };
      },
    };
    const readChunk: HostedDeliverableChunkReader = async (input) => ({
      status: 'ok',
      workspacePath: input.path,
      sizeBytes: 0,
      offset: 0,
      bytesBase64: '',
      eof: true,
      fingerprint: 'fp-empty',
    });

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    // Already available with matching empty-file sha256 -> skips redundant re-upload.
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'edit',
        source: 'tool',
      },
      [
        {
          title: 'empty.txt',
          storage: 'workspace',
          workspacePath: 'notes/empty.txt',
          updateOnly: true,
        },
      ],
    );
    expect(uploaded).toHaveLength(0);

    // Metadata-only row (content_status='none') -> uploads the 0-byte payload.
    storedStatus = 'none';
    storedSha = undefined;
    await publisher.publish(
      {
        promptId: 'prompt-2',
        toolCallId: 'call-2',
        toolName: 'edit',
        source: 'tool',
      },
      [
        {
          title: 'empty.txt',
          storage: 'workspace',
          workspacePath: 'notes/empty.txt',
          updateOnly: true,
        },
      ],
    );
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.byteLength).toBe(0);
  });

  it('uploads workspace bytes with resolved provenance when the tool call ID is blank', async () => {
    const bytes = Buffer.from('edited');
    const row = {
      id: 'deliv_notes',
      revision: 1,
      storage: 'workspace',
      content_status: 'available',
    };
    const uploadDeliverableContent = vi.fn().mockResolvedValue(row);
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables() {
        return { turnId: 'turn-1', deliverables: [row] };
      },
      uploadDeliverableContent,
    };
    const publisher = new HostedDeliverablePublisher(
      store,
      async ({ path }) => ({
        status: 'ok',
        workspacePath: path,
        sizeBytes: bytes.byteLength,
        offset: 0,
        bytesBase64: bytes.toString('base64'),
        eof: true,
        fingerprint: 'fp-edited',
      }),
    );
    await publisher.publish(
      {
        promptId: 'prompt-1',
        toolCallId: '   ',
        toolName: 'edit',
        source: 'tool',
      },
      [{ title: 'notes.txt', workspacePath: 'notes.txt', updateOnly: true }],
    );

    expect(uploadDeliverableContent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        body: bytes,
        provenance: { turnId: 'turn-1', source: 'tool', toolName: 'edit' },
      }),
    );
  });

  it('keeps updateOnly probe non-mutating on size/mime/revision when chunk read is outside_workspace or upload fails, and advances revision once on success', async () => {
    const oldBytes = Buffer.from('0123456789abcdefghi'); // 19 bytes
    const newBytes = Buffer.from('0123456789abcdefghijklmno'); // 25 bytes
    const oldSha = createHash('sha256').update(oldBytes).digest('hex');
    const newSha = createHash('sha256').update(newBytes).digest('hex');

    // Stateful mock faithfully mirroring JdbcManagedDeliverableStore.applyUpsert + attachContent.
    const row = {
      id: 'deliv_notes',
      title: 'Important Notes',
      storage: 'workspace',
      content_status: 'available',
      workspace_path: 'notes.txt',
      size_bytes: oldBytes.byteLength,
      mime_type: 'text/plain',
      sha256: oldSha,
      revision: 1,
    };
    const updatedEvents: Array<{
      revision: number;
      sizeBytes: number;
      sha256: string;
    }> = [];
    const probePayloads: ManagedDeliverableRecordItem[] = [];
    let failUpload = false;

    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        const item = req.deliverables[0]!;
        probePayloads.push(item);
        const nextSize = item.sizeBytes ?? row.size_bytes;
        const nextMime = item.mimeType ?? row.mime_type;
        const nextStatus =
          item.contentStatus === 'oversized' ||
          item.contentStatus === 'unavailable'
            ? item.contentStatus
            : row.content_status;
        const materialChanged =
          nextSize !== row.size_bytes ||
          nextMime !== row.mime_type ||
          nextStatus !== row.content_status ||
          item.description !== undefined ||
          item.metadata !== undefined;
        if (materialChanged) {
          row.revision += 1;
          row.size_bytes = nextSize;
          row.mime_type = nextMime;
          row.content_status = nextStatus;
          updatedEvents.push({
            revision: row.revision,
            sizeBytes: row.size_bytes,
            sha256: row.sha256,
          });
        }
        return { turnId: 'turn-2', deliverables: [{ ...row }] };
      },
      async uploadDeliverableContent(req) {
        if (failUpload) {
          throw new Error('transient upload error');
        }
        expect(req.provenance).toMatchObject({
          turnId: 'turn-2',
          source: 'tool',
          toolName: 'edit',
          toolCallId: 'call-ok',
        });
        const bytes = await collectBody(req.body);
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== row.sha256) {
          row.revision += 1;
          row.size_bytes = bytes.byteLength;
          row.sha256 = digest;
          row.content_status = 'available';
          if (req.mimeType) row.mime_type = req.mimeType;
          updatedEvents.push({
            revision: row.revision,
            sizeBytes: row.size_bytes,
            sha256: row.sha256,
          });
        }
        return { ...row };
      },
    };

    let chunkBehavior: 'outside_workspace' | 'ok' = 'outside_workspace';
    const readChunk: HostedDeliverableChunkReader = async (input) => {
      if (chunkBehavior === 'outside_workspace') {
        return { status: 'outside_workspace' };
      }
      return {
        status: 'ok',
        workspacePath: input.path,
        sizeBytes: newBytes.byteLength,
        offset: 0,
        bytesBase64: newBytes.toString('base64'),
        eof: true,
        fingerprint: 'fp-notes-v2',
        mimeType: 'text/plain',
      };
    };

    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    const candidate = {
      title: 'notes.txt',
      storage: 'workspace' as const,
      workspacePath: 'notes.txt',
      sizeBytes: newBytes.byteLength,
      mimeType: 'text/markdown',
      description: 'should not leak in probe',
      metadata: { extra: 'ignored' },
      updateOnly: true,
    };

    // Case 1: outside_workspace after probe -> row stays untouched at rev 1 / 19 bytes / oldSha.
    await publisher.publish(
      {
        promptId: 'prompt-2',
        toolCallId: 'call-outside',
        toolName: 'edit',
        source: 'tool',
      },
      [candidate],
    );
    expect(probePayloads[0]!.sizeBytes).toBeUndefined();
    expect(probePayloads[0]!.mimeType).toBeUndefined();
    expect(probePayloads[0]!.description).toBeUndefined();
    expect(probePayloads[0]!.metadata).toBeUndefined();
    expect(row).toMatchObject({
      revision: 1,
      size_bytes: 19,
      sha256: oldSha,
      content_status: 'available',
    });
    expect(updatedEvents).toHaveLength(0);

    // Case 2: chunk ok but upload fails -> row still stays untouched at rev 1 / 19 bytes / oldSha.
    chunkBehavior = 'ok';
    failUpload = true;
    await publisher.publish(
      {
        promptId: 'prompt-2',
        toolCallId: 'call-fail',
        toolName: 'edit',
        source: 'tool',
      },
      [candidate],
    );
    expect(row).toMatchObject({
      revision: 1,
      size_bytes: 19,
      sha256: oldSha,
      content_status: 'available',
    });
    expect(updatedEvents).toHaveLength(0);

    // Case 3: upload succeeds -> exactly ONE revision bump (1 -> 2) and ONE updated event.
    failUpload = false;
    await publisher.publish(
      {
        promptId: 'prompt-2',
        toolCallId: 'call-ok',
        toolName: 'edit',
        source: 'tool',
      },
      [candidate],
    );
    expect(row).toMatchObject({
      revision: 2,
      size_bytes: 25,
      sha256: newSha,
      content_status: 'available',
    });
    expect(updatedEvents).toEqual([
      { revision: 2, sizeBytes: 25, sha256: newSha },
    ]);
  });

  it('threads AbortSignal to recordDeliverables and readChunk', async () => {
    const recordSignals: Array<AbortSignal | undefined> = [];
    const chunkSignals: Array<AbortSignal | undefined> = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        recordSignals.push(req.signal);
        return {
          turnId: 'turn-1',
          deliverables: [
            {
              id: 'deliv_sig',
              revision: 1,
              storage: 'workspace',
              content_status: 'none',
              workspace_path: 'reports/sig.md',
            },
          ],
        };
      },
      async uploadDeliverableContent() {
        return {
          id: 'deliv_sig',
          revision: 1,
          storage: 'workspace',
          content_status: 'available',
        };
      },
    };
    const readChunk: HostedDeliverableChunkReader = async (input, sig) => {
      chunkSignals.push(sig);
      return {
        status: 'ok',
        workspacePath: input.path,
        sizeBytes: 3,
        offset: 0,
        bytesBase64: Buffer.from('abc').toString('base64'),
        eof: true,
        fingerprint: 'fp-sig',
      };
    };
    const controller = new AbortController();
    const publisher = new HostedDeliverablePublisher(store, readChunk, 1024);
    await publisher.publish(
      {
        promptId: 'prompt-sig',
        toolCallId: 'call-sig',
        toolName: 'write_file',
        source: 'tool',
      },
      [
        {
          title: 'sig.md',
          storage: 'workspace',
          workspacePath: 'reports/sig.md',
        },
      ],
      controller.signal,
    );
    expect(recordSignals).toEqual([controller.signal]);
    expect(chunkSignals).toEqual([controller.signal]);
  });

  it('caches untracked updateOnly misses on resumed sessions and clears cache when recorded or deleted', async () => {
    const trackedOnServer = new Set<string>();
    const recordedPaths: Array<{ path?: string; updateOnly?: boolean }> = [];
    const store: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        const item = req.deliverables[0]!;
        recordedPaths.push({
          path: item.workspacePath,
          updateOnly: item.updateOnly,
        });
        if (item.updateOnly) {
          if (!item.workspacePath || !trackedOnServer.has(item.workspacePath)) {
            return { turnId: 'turn-1', deliverables: [] };
          }
        } else if (item.workspacePath) {
          trackedOnServer.add(item.workspacePath);
        }
        return {
          turnId: 'turn-1',
          deliverables: [
            {
              id: 'deliv_resumed',
              revision: 1,
              storage: 'workspace',
              content_status: 'none',
              workspace_path: item.workspacePath,
            },
          ],
        };
      },
      async uploadDeliverableContent(req) {
        return {
          id: req.deliverableId,
          revision: (req.expectedRevision ?? 1) + 1,
          storage: 'workspace',
          content_status: 'available',
        };
      },
    };
    const readChunk: HostedDeliverableChunkReader = async (input) => ({
      status: 'ok',
      workspacePath: input.path,
      sizeBytes: 2,
      offset: 0,
      bytesBase64: Buffer.from('ok').toString('base64'),
      eof: true,
      fingerprint: 'fp-1',
    });

    const tracking = createHostedDeliverableTrackingState(false);
    const publisher = new HostedDeliverablePublisher(
      store,
      readChunk,
      1024,
      hostedDeliverableTrackingOptions(tracking),
    );
    const ctx = {
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'edit',
      source: 'tool' as const,
    };
    const editApp = {
      title: 'app.ts',
      storage: 'workspace' as const,
      workspacePath: 'src/app.ts',
      updateOnly: true,
    };

    // First edit on resumed session probes once and caches the miss.
    await publisher.publish(ctx, [editApp]);
    await publisher.publish(ctx, [editApp]);
    expect(recordedPaths).toEqual([{ path: 'src/app.ts', updateOnly: true }]);

    // Recording src/app.ts clears the negative cache and tracks it.
    await publisher.publish(ctx, [{ ...editApp, updateOnly: false }]);
    await publisher.publish(ctx, [editApp]);
    expect(recordedPaths).toHaveLength(3);

    // If removed on the server, the next updateOnly probe evicts tracked state.
    trackedOnServer.delete('src/app.ts');
    await publisher.publish(ctx, [editApp]);
    await publisher.publish(ctx, [editApp]);
    expect(recordedPaths).toHaveLength(4);
  });
});
