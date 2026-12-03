/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from './sessionService.js';
import {
  getRustSessionScanMinFiles,
  isRustSessionScanDisabled,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  scanCatalogWithRust,
  scanProjectIdsWithRust,
  sessionScannerPath,
} from './session-scanner.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;

describe('session-scanner helper resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
  });

  it('computes platform-scoped vendor paths for supported targets', () => {
    expect(sessionScannerPath('linux', 'x64')).toMatch(
      /vendor[/\\]session-scan[/\\]x64-linux[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('linux', 'arm64')).toMatch(
      /vendor[/\\]session-scan[/\\]arm64-linux[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('darwin', 'arm64')).toMatch(
      /vendor[/\\]session-scan[/\\]arm64-darwin[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('win32', 'x64')).toMatch(
      /vendor[/\\]session-scan[/\\]x64-win32[/\\]qwen-session-scan\.exe$/,
    );
    expect(sessionScannerPath('freebsd', 'x64')).toBeUndefined();
  });

  it('ships valid executable prebuilt helpers for x64-linux, arm64-linux, and arm64-darwin', () => {
    for (const [arch, machine] of [
      ['x64', 62],
      ['arm64', 183],
    ] as const) {
      const linuxBinary = sessionScannerPath('linux', arch);
      expect(linuxBinary).toBeDefined();
      const linuxHeader = fs.readFileSync(linuxBinary!).subarray(0, 20);
      expect([...linuxHeader.subarray(0, 4)]).toEqual([0x7f, 0x45, 0x4c, 0x46]);
      expect(linuxHeader[4]).toBe(2);
      expect(linuxHeader[5]).toBe(1);
      expect(linuxHeader.readUInt16LE(18)).toBe(machine);
      if (process.platform !== 'win32') {
        expect(fs.statSync(linuxBinary!).mode & 0o111).not.toBe(0);
      }
    }

    const darwinBinary = sessionScannerPath('darwin', 'arm64');
    expect(darwinBinary).toBeDefined();
    const darwinHeader = fs.readFileSync(darwinBinary!).subarray(0, 8);
    expect([...darwinHeader.subarray(0, 4)]).toEqual([0xcf, 0xfa, 0xed, 0xfe]);
    expect(darwinHeader.readUInt32LE(4)).toBe(0x0100000c);
    if (process.platform !== 'win32') {
      expect(fs.statSync(darwinBinary!).mode & 0o111).not.toBe(0);
    }
  });

  it('honors QWEN_DISABLE_RUST_SESSION_SCAN and QWEN_SESSION_SCAN_MIN_FILES', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    expect(isRustSessionScanDisabled()).toBe(true);
    expect(resolveSessionScanner()).toBeUndefined();

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
    expect(getRustSessionScanMinFiles()).toBe(0);

    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', 'invalid');
    expect(getRustSessionScanMinFiles()).toBe(32);
  });

  it('returns undefined when binary path is missing or relative', async () => {
    expect(resolveSessionScanner('relative/path')).toBeUndefined();
    expect(
      resolveSessionScanner('/nonexistent/qwen-session-scan'),
    ).toBeUndefined();
    expect(
      await scanCatalogWithRust('/tmp', {
        binaryPath: '/nonexistent/qwen-session-scan',
      }),
    ).toBeUndefined();
    expect(
      await scanProjectIdsWithRust('/tmp', {
        binaryPath: '/nonexistent/qwen-session-scan',
      }),
    ).toBeUndefined();
  });

  it('pins Linux x86_64 and aarch64 O_NOFOLLOW constants against kernel headers', () => {
    const rsPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../vendor/session-scan/src/qwen-session-scan.rs',
    );
    const source = fs.readFileSync(rsPath, 'utf8');
    expect(source).toMatch(
      /target_arch = "x86_64"[\s\S]*?const OPEN_SAFE_FLAGS: i32 = (?:0x20000|0o400000) \| (?:0x800|0o4000);/,
    );
    expect(source).toMatch(
      /target_arch = "aarch64"[\s\S]*?const OPEN_SAFE_FLAGS: i32 = (?:0x8000|0o100000) \| (?:0x800|0o4000);/,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'caches permanent exit-127 failures without poisoning transient exit-1 errors and aborts mid-flight',
    async () => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-life-'));
      try {
        const count127 = path.join(dir, 'count127');
        const bin127 = path.join(dir, 'fail127.sh');
        fs.writeFileSync(
          bin127,
          `#!/bin/sh\necho x >> ${JSON.stringify(count127)}\nexit 127\n`,
          { mode: 0o755 },
        );
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin127 }),
        ).toBeUndefined();
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin127 }),
        ).toBeUndefined();
        expect(
          fs.readFileSync(count127, 'utf8').trim().split('\n'),
        ).toHaveLength(1);

        const count1 = path.join(dir, 'count1');
        const bin1 = path.join(dir, 'fail1.sh');
        fs.writeFileSync(
          bin1,
          `#!/bin/sh\necho x >> ${JSON.stringify(count1)}\nexit 1\n`,
          { mode: 0o755 },
        );
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin1 }),
        ).toBeUndefined();
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin1 }),
        ).toBeUndefined();
        expect(fs.readFileSync(count1, 'utf8').trim().split('\n')).toHaveLength(
          2,
        );

        const slowBin = path.join(dir, 'slow.sh');
        fs.writeFileSync(slowBin, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
        const ac = new AbortController();
        const reason = new Error('mid-flight-abort');
        setTimeout(() => ac.abort(reason), 50);
        await expect(
          scanCatalogWithRust(dir, { binaryPath: slowBin, signal: ac.signal }),
        ).rejects.toBe(reason);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(!hasLocalScanner)(
  'Rust dual-track SessionService parity',
  () => {
    let root: string;
    let otherRoot: string;
    let runtimeBaseDir: string;
    let service: SessionService;
    let chatsDir: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-rust-scan-'));
      otherRoot = path.join(root, 'other-project');
      runtimeBaseDir = path.join(root, '.qwen');
      service = new SessionService(root, { runtimeBaseDir });
      chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(chatsDir, { recursive: true });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      fs.rmSync(root, { recursive: true, force: true });
    });

    function makeLine(
      sessionId: string,
      type: string,
      fields: Record<string, unknown> = {},
      cwd = root,
    ): string {
      return JSON.stringify({
        type,
        uuid: 'rec-uuid',
        parentUuid: null,
        cwd,
        sessionId,
        timestamp: '2026-12-03T00:00:00.000Z',
        gitBranch: 'main',
        ...fields,
      });
    }

    function writeSession(
      sessionId: string,
      content: string,
      mtimeMs: number,
    ): string {
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      fs.writeFileSync(filePath, content);
      const sec = mtimeMs / 1000;
      fs.utimesSync(filePath, sec, sec);
      return filePath;
    }

    async function listWithMode(
      useRust: boolean,
      options: Parameters<SessionService['listSessions']>[0] = {},
    ) {
      if (useRust) {
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
        vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
      } else {
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      }
      return service.listSessions({ forCatalog: true, ...options });
    }

    it('matches JS output byte-for-byte across diverse transcript shapes', async () => {
      const baseTime = 1_760_000_000_000;
      const ids = {
        crlf: '11111111-1111-4111-8111-111111111111',
        unicode: '22222222-2222-4222-8222-222222222222',
        memSnap: '33333333-3333-4333-8333-333333333333',
        displayEmpty: '44444444-4444-4444-8444-444444444444',
        legacyEmptySource: '55555555-5555-4555-8555-555555555555',
        longTailSource: '66666666-6666-4666-8666-666666666666',
        sidecarOnly: '77777777-7777-4777-8777-777777777777',
        glued: '88888888-8888-4888-8888-888888888888',
        managedHeader: '99999999-9999-4999-8999-999999999999',
        managedOwner: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        longFirstLine: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        otherProject: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        tieA: 'dddddddd-dddd-4ddd-8ddd-ddddddddddda',
        tieB: 'dddddddd-dddd-4ddd-8ddd-dddddddddddb',
      };

      // 1. Short CRLF with parent_session, source, auto then manual title
      writeSession(
        ids.crlf,
        [
          makeLine(ids.crlf, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-001' },
          }),
          makeLine(ids.crlf, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'chan-1' },
          }),
          makeLine(ids.crlf, 'user', {
            message: { role: 'user', parts: [{ text: 'CRLF prompt' }] },
          }),
          makeLine(ids.crlf, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '自动标题', titleSource: 'auto' },
          }),
          makeLine(ids.crlf, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '手动标题 "引号" \\斜杠' },
          }),
        ].join('\r\n'),
        baseTime + 14_000,
      );

      // 2. Unicode + emoji surrogate pairs exceeding 200 code points
      const longEmojiPrompt = '🚀中文测试'.repeat(60);
      writeSession(
        ids.unicode,
        [
          makeLine(ids.unicode, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'default' },
          }),
          makeLine(ids.unicode, 'user', {
            message: { role: 'user', parts: [{ text: longEmojiPrompt }] },
          }),
          makeLine(ids.unicode, 'system', {
            subtype: 'custom_title',
            systemPayload: {
              customTitle: '🔥表情标题🎉',
              titleSource: 'manual',
            },
          }),
        ].join('\n'),
        baseTime + 13_000,
      );

      // 3. 55 KiB memory_catalog_snapshot at line 4 (stays fast path on both!)
      writeSession(
        ids.memSnap,
        [
          makeLine(ids.memSnap, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'default' },
          }),
          makeLine(ids.memSnap, 'user', {
            message: { role: 'user', parts: [{ text: 'Snapshot fast path' }] },
          }),
          makeLine(ids.memSnap, 'system', {
            subtype: 'memory_catalog_snapshot',
            padding: 'm'.repeat(55 * 1024),
          }),
          makeLine(ids.memSnap, 'assistant', {
            padding: 'a'.repeat(25 * 1024),
          }),
        ].join('\n'),
        baseTime + 12_000,
      );

      // 4. First user has displayText: "" (must skip to second user's displayText)
      writeSession(
        ids.displayEmpty,
        [
          makeLine(ids.displayEmpty, 'user', {
            systemPayload: { displayText: '' },
            message: { role: 'user', parts: [{ text: 'should-not-use' }] },
          }),
          makeLine(ids.displayEmpty, 'user', {
            systemPayload: { displayText: 'second-user-display' },
            message: { role: 'user', parts: [{ text: 'ignored-part' }] },
          }),
        ].join('\n'),
        baseTime + 11_000,
      );

      // 5. Legacy empty sourceType followed by tail session_source
      writeSession(
        ids.legacyEmptySource,
        [
          makeLine(ids.legacyEmptySource, 'user', {
            message: { role: 'user', parts: [{ text: 'Legacy source' }] },
          }),
          makeLine(ids.legacyEmptySource, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: '', sourceId: 'old-id' },
          }),
          makeLine(ids.legacyEmptySource, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'new-id' },
          }),
        ].join('\n'),
        baseTime + 10_000,
      );

      // 6. Long >128 KiB file with head title and boundary-aligned tail source
      const tailSource = `${makeLine(ids.longTailSource, 'system', {
        subtype: 'session_source',
        systemPayload: { sourceType: 'channel', sourceId: 'tail-chan' },
      })}\n`;
      const emptyTail = `${makeLine(ids.longTailSource, 'assistant', { padding: '' })}\n`;
      const padLen = 64 * 1024 - Buffer.byteLength(tailSource + emptyTail);
      const tail =
        tailSource +
        makeLine(ids.longTailSource, 'assistant', {
          padding: 'x'.repeat(padLen),
        }) +
        '\n';
      writeSession(
        ids.longTailSource,
        [
          makeLine(ids.longTailSource, 'user', {
            message: { role: 'user', parts: [{ text: 'Long transcript' }] },
          }),
          makeLine(ids.longTailSource, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '头部标题', titleSource: 'manual' },
          }),
          ...Array(8).fill(makeLine(ids.longTailSource, 'assistant')),
          makeLine(ids.longTailSource, 'assistant', {
            padding: 'z'.repeat(130 * 1024),
          }),
          tail,
        ].join('\n'),
        baseTime + 9_000,
      );

      // 7. Assistant-only transcript backed by .title.json sidecar
      writeSession(
        ids.sidecarOnly,
        makeLine(ids.sidecarOnly, 'assistant'),
        baseTime + 8_000,
      );
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(chatsDir, ids.sidecarOnly),
        '侧车恢复标题',
        'manual',
      );

      // 8. Glued `}{` line -> fallback
      writeSession(
        ids.glued,
        makeLine(ids.glued, 'user', {
          message: { role: 'user', parts: [{ text: 'Glued prompt' }] },
        }) +
          makeLine(ids.glued, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '粘连恢复标题' },
          }),
        baseTime + 7_000,
      );

      // 9. Managed header -> fallback
      writeSession(
        ids.managedHeader,
        [
          makeLine(ids.managedHeader, 'system', {
            subtype: 'managed_session_header_v1',
          }),
          makeLine(ids.managedHeader, 'user', {
            message: { role: 'user', parts: [{ text: 'Managed header' }] },
          }),
        ].join('\n'),
        baseTime + 6_000,
      );

      // 10. Managed execution engine owner -> fallback
      writeSession(
        ids.managedOwner,
        [
          makeLine(ids.managedOwner, 'system', {
            subtype: 'session_execution_engine',
            systemPayload: { engine: 'managed' },
          }),
          makeLine(ids.managedOwner, 'user', {
            message: { role: 'user', parts: [{ text: 'Managed owner' }] },
          }),
        ].join('\n'),
        baseTime + 5_000,
      );

      // 11. Oversized first line (>64 KiB) -> fallback
      writeSession(
        ids.longFirstLine,
        [
          makeLine(ids.longFirstLine, 'user', {
            message: { role: 'user', parts: [{ text: '字'.repeat(30_000) }] },
          }),
          makeLine(ids.longFirstLine, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '超长首行' },
          }),
        ].join('\n'),
        baseTime + 4_000,
      );

      // 12. Another project's session -> filtered out by TS project ownership
      writeSession(
        ids.otherProject,
        makeLine(
          ids.otherProject,
          'user',
          { message: { role: 'user', parts: [{ text: 'Other project' }] } },
          otherRoot,
        ),
        baseTime + 3_000,
      );

      // 13 & 14. Equal mtime tie-break pair
      writeSession(
        ids.tieA,
        makeLine(ids.tieA, 'user', {
          message: { role: 'user', parts: [{ text: 'Tie A' }] },
        }),
        baseTime + 2_000,
      );
      writeSession(
        ids.tieB,
        makeLine(ids.tieB, 'user', {
          message: { role: 'user', parts: [{ text: 'Tie B' }] },
        }),
        baseTime + 2_000,
      );

      // 15. Symlink outside chatsDir -> skipped without fallback on Unix
      if (process.platform !== 'win32') {
        const outside = path.join(root, 'outside.jsonl');
        const symId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        fs.writeFileSync(
          outside,
          makeLine(symId, 'user', {
            message: { role: 'user', parts: [{ text: 'Symlink target' }] },
          }),
        );
        fs.symlinkSync(outside, path.join(chatsDir, `${symId}.jsonl`));
      }

      const jsFull = await listWithMode(false, { size: 100 });
      const rustFull = await listWithMode(true, { size: 100 });
      expect(rustFull).toEqual(jsFull);
      // Only the 4 expected fallback shapes (glued, managedHeader, managedOwner, longFirstLine)
      expect(rustFull.catalogReadFallbacks).toBe(4);
      expect(rustFull.items).toHaveLength(13);

      // Verify excludeSourceTypes parity
      const jsFiltered = await listWithMode(false, {
        size: 100,
        excludeSourceTypes: ['channel'],
      });
      const rustFiltered = await listWithMode(true, {
        size: 100,
        excludeSourceTypes: ['channel'],
      });
      expect(rustFiltered).toEqual(jsFiltered);

      // Verify paginated cursor traversal including equal-mtime tie group
      const rustPagedIds: string[] = [];
      let cursor: number | string | undefined;
      for (;;) {
        const page = await listWithMode(true, { size: 3, cursor });
        rustPagedIds.push(...page.items.map((item) => item.sessionId));
        cursor = page.nextCursor;
        if (!page.hasMore || cursor === undefined) break;
      }
      expect(rustPagedIds).toEqual(jsFull.items.map((item) => item.sessionId));
    });

    it('matches JS output for listAllProjectSessionIds', async () => {
      const own1 = '11111111-1111-4111-8111-111111111111';
      const ownLong = '22222222-2222-4222-8222-222222222222';
      const other = '33333333-3333-4333-8333-333333333333';
      const empty = '44444444-4444-4444-8444-444444444444';

      writeSession(
        own1,
        makeLine(own1, 'user', {
          message: { role: 'user', parts: [{ text: 'hi' }] },
        }),
        1_760_000_001_000,
      );
      writeSession(
        ownLong,
        makeLine(ownLong, 'user', {
          message: { role: 'user', parts: [{ text: '长'.repeat(30_000) }] },
        }),
        1_760_000_002_000,
      );
      writeSession(
        other,
        makeLine(
          other,
          'user',
          { message: { role: 'user', parts: [{ text: 'other' }] } },
          otherRoot,
        ),
        1_760_000_003_000,
      );
      writeSession(empty, '', 1_760_000_004_000);

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const jsIds = await service.listAllProjectSessionIds('active');

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
      const rustIds = await service.listAllProjectSessionIds('active');

      expect(rustIds).toEqual(jsIds);
      expect(rustIds).toEqual([own1, ownLong]);
    });

    it('propagates exact AbortSignal reason and falls back cleanly when binary fails', async () => {
      const id = '11111111-1111-4111-8111-111111111111';
      writeSession(
        id,
        makeLine(id, 'user', {
          message: { role: 'user', parts: [{ text: 'ok' }] },
        }),
        1_760_000_001_000,
      );

      const controller = new AbortController();
      const reason = new Error('caller aborted rust scan');
      controller.abort(reason);
      await expect(
        listWithMode(true, { signal: controller.signal }),
      ).rejects.toBe(reason);

      // Pointing QWEN_SESSION_SCAN_BIN to a broken path falls back cleanly to JS
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/broken-scanner');
      const fallbackResult = await listWithMode(true);
      expect(fallbackResult.items).toHaveLength(1);
      expect(fallbackResult.items[0]?.sessionId).toBe(id);
    });

    it('matches JS on adversarial records, non-regular files, deep nesting, BOM, and UTF-8 64 KiB boundaries', async () => {
      const base = 1_760_100_000_000;
      const ids = {
        inlineThenText: '21111111-1111-4111-8111-111111111101',
        escapedTitleSource: '21111111-1111-4111-8111-111111111102',
        utf8Boundary: '21111111-1111-4111-8111-111111111103',
        deepNested: '21111111-1111-4111-8111-111111111104',
        bomPrefix: '21111111-1111-4111-8111-111111111105',
        crOnly: '21111111-1111-4111-8111-111111111106',
        nulAndLineSep: '21111111-1111-4111-8111-111111111107',
        dirSession: '21111111-1111-4111-8111-111111111108',
        fifoSession: '21111111-1111-4111-8111-111111111109',
      };

      // Non-text first part followed by text part
      writeSession(
        ids.inlineThenText,
        `${makeLine(ids.inlineThenText, 'user', {
          message: {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'AA==' } },
              { text: 'from part 1' },
            ],
          },
        })}\n`,
        base + 1_000,
      );

      // Escaped `"titleSource":"auto"` inside customTitle value
      writeSession(
        ids.escapedTitleSource,
        `${makeLine(ids.escapedTitleSource, 'user', {
          message: { role: 'user', parts: [{ text: 'escaped title' }] },
        })}\n${makeLine(ids.escapedTitleSource, 'system', {
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 'say "titleSource":"auto"',
            titleSource: 'manual',
          },
        })}\n`,
        base + 2_000,
      );

      // Multi-byte UTF-8 CJK character straddling byte 65535..65537
      const l0 = makeLine(ids.utf8Boundary, 'system', {
        subtype: 'session_source',
        systemPayload: { sourceType: 'default' },
      });
      const l1 = makeLine(ids.utf8Boundary, 'user', {
        message: { role: 'user', parts: [{ text: 'utf8 boundary' }] },
      });
      const padLen = Math.max(
        1,
        65_535 - Buffer.byteLength(`${l0}\n${l1}\n`) - 20,
      );
      const l2 = makeLine(ids.utf8Boundary, 'assistant', {
        padding: `${'a'.repeat(padLen)}${'中'.repeat(500)}`,
      });
      writeSession(
        ids.utf8Boundary,
        `${[l0, l1, l2].join('\n')}\n`,
        base + 3_000,
      );

      // 400-deep nested array -> Rust depth guard falls back cleanly without stack overflow
      writeSession(
        ids.deepNested,
        `{"type":"user","cwd":${JSON.stringify(root)},"sessionId":"${ids.deepNested}","timestamp":"2026-12-03T00:00:00.000Z","deep":${'['.repeat(400)}0${']'.repeat(400)},"message":{"role":"user","parts":[{"text":"deep ok"}]}}\n`,
        base + 4_000,
      );

      // UTF-8 BOM prefix -> Rust falls back cleanly and matches JS
      const bomPath = path.join(chatsDir, `${ids.bomPrefix}.jsonl`);
      fs.writeFileSync(
        bomPath,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(
            `${makeLine(ids.bomPrefix, 'user', {
              message: { role: 'user', parts: [{ text: 'bom ok' }] },
            })}\n`,
          ),
        ]),
      );
      const bomSec = (base + 5_000) / 1000;
      fs.utimesSync(bomPath, bomSec, bomSec);

      // CR-only line endings
      writeSession(
        ids.crOnly,
        `${makeLine(ids.crOnly, 'user', {
          message: { role: 'user', parts: [{ text: 'cr only' }] },
        })}\r${makeLine(ids.crOnly, 'assistant')}\r`,
        base + 6_000,
      );

      // NUL byte and Unicode line/paragraph separators
      writeSession(
        ids.nulAndLineSep,
        `${makeLine(ids.nulAndLineSep, 'user', {
          message: {
            role: 'user',
            parts: [{ text: 'hello\u0000world\u2028line\u2029sep' }],
          },
        })}\n${makeLine(ids.nulAndLineSep, 'system', {
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 't\u0000itle\u2028x',
            titleSource: 'manual',
          },
        })}\n`,
        base + 7_000,
      );

      // Directory and FIFO pretending to be session transcripts -> skipped cleanly without hanging
      fs.mkdirSync(path.join(chatsDir, `${ids.dirSession}.jsonl`));
      if (process.platform !== 'win32') {
        execFileSync('mkfifo', [
          path.join(chatsDir, `${ids.fifoSession}.jsonl`),
        ]);
      }

      const jsRes = await listWithMode(false, { size: 100 });
      const rustRes = await listWithMode(true, { size: 100 });
      expect(rustRes.items).toEqual(jsRes.items);
      expect(
        rustRes.items.find((i) => i.sessionId === ids.inlineThenText)?.prompt,
      ).toBe('from part 1');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.escapedTitleSource)
          ?.titleSource,
      ).toBe('manual');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.utf8Boundary)?.prompt,
      ).toBe('utf8 boundary');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.deepNested)?.prompt,
      ).toBe('deep ok');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.bomPrefix)?.prompt,
      ).toBe('bom ok');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.crOnly)?.prompt,
      ).toBe('cr only');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.nulAndLineSep)?.prompt,
      ).toBe('hello\u0000world\u2028line\u2029sep');
    });

    it.skipIf(process.platform === 'win32')(
      'delegates to JS pagination when Rust cap truncation splits an equal-mtime group, but stays on Rust when mtime decreases strictly',
      async () => {
        const lowerId = 'a0000000-0000-4000-8000-000000000001';
        const upperId = 'B0000000-0000-4000-8000-000000000001';
        const sameMtime = 1_760_500_000_000;
        writeSession(
          lowerId,
          makeLine(lowerId, 'user', {
            message: { role: 'user', parts: [{ text: 'lower-a' }] },
          }),
          sameMtime,
        );
        writeSession(
          upperId,
          makeLine(upperId, 'user', {
            message: { role: 'user', parts: [{ text: 'upper-B' }] },
          }),
          sameMtime,
        );

        // Stub binary emitting 10,001 entries where entries[9999] and entries[10000]
        // share the same mtimeMs (simulating 10,000 uppercase 'B*' + 1 lowercase 'a*').
        const tieBin = path.join(root, 'stub-tie-cap.mjs');
        fs.writeFileSync(
          tieBin,
          `#!${process.execPath}\nconst entries = [];\nfor (let i = 0; i < 10001; i++) {\n  const id = 'B' + String(i).padStart(7, '0') + '-0000-4000-8000-000000000000';\n  entries.push({ name: id + '.jsonl', mtimeMs: ${sameMtime}, status: 'ok', sessionId: id, cwd: ${JSON.stringify(root)}, startTime: '2026-12-03T00:00:00.000Z', promptText: 'stub-' + i });\n}\nprocess.stdout.write(JSON.stringify({ version: 1, truncated: true, entries }) + '\\n');\n`,
          { mode: 0o755 },
        );

        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
        vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', tieBin);
        const tieRes = await service.listSessions({
          forCatalog: true,
          size: 10_000,
        });
        // Equal-mtime cap split must fall back to JS, which reads disk in
        // localeCompare order ('a...' before 'B...'), never dropping lowercase 'a'.
        expect(tieRes.items.map((i) => i.sessionId)).toEqual([
          lowerId,
          upperId,
        ]);

        // Contrast: when entries[9999].mtimeMs > entries[10000].mtimeMs (strictly
        // decreasing mtime across the cap boundary), the top 10,000 set is order-invariant
        // and stays on the Rust fast track with hasMore=true.
        const strictBin = path.join(root, 'stub-strict-cap.mjs');
        fs.writeFileSync(
          strictBin,
          `#!${process.execPath}\nconst entries = [];\nfor (let i = 0; i < 10001; i++) {\n  const id = 'B' + String(i).padStart(7, '0') + '-0000-4000-8000-000000000000';\n  entries.push({ name: id + '.jsonl', mtimeMs: ${sameMtime} - (i === 10000 ? 1000 : 0), status: 'ok', sessionId: id, cwd: ${JSON.stringify(root)}, startTime: '2026-12-03T00:00:00.000Z', promptText: 'stub-' + i });\n}\nprocess.stdout.write(JSON.stringify({ version: 1, truncated: true, entries }) + '\\n');\n`,
          { mode: 0o755 },
        );
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', strictBin);
        const strictRes = await service.listSessions({
          forCatalog: true,
          size: 5,
        });
        expect(strictRes.items).toHaveLength(5);
        expect(strictRes.items[0]?.prompt).toBe('stub-0');
        expect(strictRes.hasMore).toBe(true);
      },
    );
  },
);
