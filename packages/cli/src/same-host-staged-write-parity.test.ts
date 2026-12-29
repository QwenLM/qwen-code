/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { createAcpSessionBridge } from '@qwen-code/acp-bridge/bridge';
import {
  parseSameHostStagingCapability,
  STAGED_WRITE_META_KEY,
} from '@qwen-code/acp-bridge/sameHostStaging';
import type { FileSystemService } from '@qwen-code/qwen-code-core';
import { AcpFileSystemService } from './acp-integration/service/filesystem.js';
import { createBridgeFileSystemAdapter } from '@qwen-code/serve/bridge-file-system-adapter.js';
import { createSameHostBridgeOptions } from '@qwen-code/serve/same-host-bridge-options.js';
import { resolveBridgeFsFactory } from '@qwen-code/serve/server/fs-factory.js';

function createFallbackFs(): FileSystemService {
  return {
    readTextFile: vi.fn(),
    writeTextFile: vi.fn(),
    findFiles: vi.fn(),
  };
}

describe('same-host staged vs inline writeTextFile parity through real WorkspaceFileSystem', () => {
  it('matches bytes, permissions, errors, and audit events identically and separates staging errors from workspace ENOENT', async () => {
    const tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'acp-fs-wfs-parity-')),
    );
    const workspaceDir = path.join(tmpRoot, 'ws');
    const outsideDir = path.join(tmpRoot, 'outside');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideTarget = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideTarget, 'outside', 'utf8');
    const escapeLink = path.join(workspaceDir, 'escape-link.txt');
    await fs.symlink(outsideTarget, escapeLink);

    async function createRealPipeHarness(opts: {
      staged: boolean;
      trusted: boolean;
    }) {
      const auditEvents: Array<{
        type?: string;
        data?: Record<string, unknown>;
      }> = [];
      const wireBytes: number[] = [];
      let initMeta: unknown;
      let agentConn: AgentSideConnection | undefined;
      const sessionId = '11111111-2222-4333-8444-555555555555';
      const fsFactory = resolveBridgeFsFactory({
        boundWorkspaces: [workspaceDir],
        trusted: opts.trusted,
        emit: (event) => {
          auditEvents.push(
            event as unknown as {
              type?: string;
              data?: Record<string, unknown>;
            },
          );
        },
      });
      const bridge = createAcpSessionBridge({
        boundWorkspace: workspaceDir,
        channelFactory: async () => {
          const clientToAgent = new PassThrough();
          const agentToClient = new PassThrough();
          let resolveClosed!: () => void;
          const closed = new Promise<void>((r) => {
            resolveClosed = r;
          });
          agentToClient.on('data', (chunk: Buffer) => {
            for (const line of chunk.toString('utf8').split('\n')) {
              if (line.includes('fs/write_text_file')) {
                wireBytes.push(Buffer.byteLength(line, 'utf8'));
              }
            }
          });
          agentConn = new AgentSideConnection(
            () => ({
              initialize: async (req) => {
                initMeta = req.clientCapabilities?._meta;
                return {
                  protocolVersion: req.protocolVersion,
                  agentCapabilities: {},
                };
              },
              authenticate: async () => ({}),
              newSession: async () => ({ sessionId }),
              loadSession: async () => ({}),
              prompt: async () => ({ stopReason: 'end_turn' as const }),
              cancel: async () => {},
            }),
            ndJsonStream(
              Writable.toWeb(agentToClient) as WritableStream<Uint8Array>,
              Readable.toWeb(clientToAgent) as ReadableStream<Uint8Array>,
            ),
          );
          return {
            stream: ndJsonStream(
              Writable.toWeb(clientToAgent) as WritableStream<Uint8Array>,
              Readable.toWeb(agentToClient) as ReadableStream<Uint8Array>,
            ),
            exited: closed.then(() => ({ exitCode: 0, signalCode: null })),
            killSync: () => {
              clientToAgent.end();
              agentToClient.end();
              resolveClosed();
            },
            kill: async () => {
              clientToAgent.end();
              agentToClient.end();
              resolveClosed();
            },
          };
        },
        ...(opts.staged
          ? createSameHostBridgeOptions({
              workspaceCwd: workspaceDir,
              fsFactory,
              isWorkspaceTrusted: () => opts.trusted,
              sessionRuntimeBaseDir: tmpRoot,
            })
          : {
              delegateReadTextFileToClient: false,
              fileSystem: createBridgeFileSystemAdapter(fsFactory, {
                allowSameHostToolWritesOutsideWorkspace: true,
              }),
            }),
      });
      await bridge.spawnOrAttach({ workspaceCwd: workspaceDir });
      const stagingCap = parseSameHostStagingCapability(initMeta);
      const svc = new AcpFileSystemService(
        agentConn!,
        sessionId,
        { readTextFile: false, writeTextFile: true },
        createFallbackFs(),
        stagingCap ? { writeStaging: stagingCap } : undefined,
      );
      return {
        svc,
        bridge,
        agentConn: agentConn!,
        sessionId,
        stagingCap,
        auditEvents,
        wireBytes,
      };
    }

    try {
      const inlineTrusted = await createRealPipeHarness({
        staged: false,
        trusted: true,
      });
      const stagedTrusted = await createRealPipeHarness({
        staged: true,
        trusted: true,
      });
      try {
        // 1. Exact bytes & BOM parity on disk + >99% wire reduction.
        const payload = `中文测试\n${'A'.repeat(160 * 1024)}`;
        const inlineFile = path.join(workspaceDir, 'inline.txt');
        const stagedFile = path.join(workspaceDir, 'staged.txt');
        await inlineTrusted.svc.writeTextFile({
          path: inlineFile,
          content: payload,
          _meta: { bom: true },
        });
        await stagedTrusted.svc.writeTextFile({
          path: stagedFile,
          content: payload,
          _meta: { bom: true },
        });
        expect(await fs.readFile(stagedFile, 'utf8')).toBe(
          await fs.readFile(inlineFile, 'utf8'),
        );
        expect(inlineTrusted.wireBytes[0]!).toBeGreaterThan(160 * 1024);
        expect(stagedTrusted.wireBytes[0]!).toBeLessThan(512);
        expect(await fs.readdir(stagedTrusted.stagingCap!.dir)).toEqual([]);

        // 2. Oversized >5 MiB write hits the exact same WFS file_too_large error & audit event.
        const over5Mib = 'X'.repeat(5 * 1024 * 1024 + 1024);
        let inlineTooLarge: unknown;
        let stagedTooLarge: unknown;
        try {
          await inlineTrusted.svc.writeTextFile({
            path: path.join(workspaceDir, 'big-inline.txt'),
            content: over5Mib,
          });
        } catch (e) {
          inlineTooLarge = e;
        }
        try {
          await stagedTrusted.svc.writeTextFile({
            path: path.join(workspaceDir, 'big-staged.txt'),
            content: over5Mib,
          });
        } catch (e) {
          stagedTooLarge = e;
        }
        expect((stagedTooLarge as Error).message).toBe(
          (inlineTooLarge as Error).message,
        );
        expect(
          stagedTrusted.auditEvents.some(
            (e) => e.data?.['errorKind'] === 'file_too_large',
          ),
        ).toBe(true);
        expect(
          inlineTrusted.auditEvents.some(
            (e) => e.data?.['errorKind'] === 'file_too_large',
          ),
        ).toBe(true);

        // 3. Symlink escape hits the exact same WFS symlink_escape error & protects outside file.
        let inlineSymlinkErr: unknown;
        let stagedSymlinkErr: unknown;
        try {
          await inlineTrusted.svc.writeTextFile({
            path: escapeLink,
            content: payload,
          });
        } catch (e) {
          inlineSymlinkErr = e;
        }
        try {
          await stagedTrusted.svc.writeTextFile({
            path: escapeLink,
            content: payload,
          });
        } catch (e) {
          stagedSymlinkErr = e;
        }
        expect((stagedSymlinkErr as Error).message).toBe(
          (inlineSymlinkErr as Error).message,
        );
        expect(await fs.readFile(outsideTarget, 'utf8')).toBe('outside');

        // 4. Daemon-side missing staged file rejects with staged_write_failed (-32602),
        //    never misclassified as workspace ENOENT (-32002).
        let stagedMissingErr: unknown;
        try {
          await stagedTrusted.agentConn.writeTextFile({
            sessionId: stagedTrusted.sessionId,
            path: path.join(workspaceDir, 'target.txt'),
            content: '',
            _meta: {
              [STAGED_WRITE_META_KEY]: {
                v: 1,
                fileName: `${'f'.repeat(32)}.txt`,
                byteLength: 100,
              },
            },
          });
        } catch (e) {
          stagedMissingErr = e;
        }
        expect(stagedMissingErr).toMatchObject({
          code: -32602,
          data: { errorKind: 'staged_write_failed' },
        });
      } finally {
        await inlineTrusted.bridge.shutdown({ reason: 'daemon_shutdown' });
        await stagedTrusted.bridge.shutdown({ reason: 'daemon_shutdown' });
      }

      // 5. Untrusted workspace rejects both inline and staged identically with audit parity.
      const inlineUntrusted = await createRealPipeHarness({
        staged: false,
        trusted: false,
      });
      const stagedUntrusted = await createRealPipeHarness({
        staged: true,
        trusted: false,
      });
      try {
        const payload = 'U'.repeat(160 * 1024);
        let inlineUntrustedErr: unknown;
        let stagedUntrustedErr: unknown;
        try {
          await inlineUntrusted.svc.writeTextFile({
            path: path.join(workspaceDir, 'u-inline.txt'),
            content: payload,
          });
        } catch (e) {
          inlineUntrustedErr = e;
        }
        try {
          await stagedUntrusted.svc.writeTextFile({
            path: path.join(workspaceDir, 'u-staged.txt'),
            content: payload,
          });
        } catch (e) {
          stagedUntrustedErr = e;
        }
        expect((stagedUntrustedErr as Error).message).toBe(
          (inlineUntrustedErr as Error).message,
        );
        expect(
          stagedUntrusted.auditEvents.some(
            (e) => e.data?.['errorKind'] === 'untrusted_workspace',
          ),
        ).toBe(true);
        expect(
          inlineUntrusted.auditEvents.some(
            (e) => e.data?.['errorKind'] === 'untrusted_workspace',
          ),
        ).toBe(true);
      } finally {
        await inlineUntrusted.bridge.shutdown({ reason: 'daemon_shutdown' });
        await stagedUntrusted.bridge.shutdown({ reason: 'daemon_shutdown' });
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
