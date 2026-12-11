/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  scanCatalogWithRust,
} from './session-scanner.js';
import {
  SessionService,
  type ListSessionsResult,
  type SessionArchiveState,
} from './sessionService.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;
const RECENCY_AT = '0001-02-03T04:05:06.007Z';

function reference(
  text: string,
  start: number,
  value: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'reference',
    start,
    end: start + text.length,
    text,
    reference: value,
  };
}

describe.skipIf(!hasLocalScanner)(
  'Rust catalog annotations and recency',
  () => {
    let root: string;
    let service: SessionService;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-catalog-annotations-'));
      service = new SessionService(root, {
        runtimeBaseDir: path.join(root, '.qwen'),
      });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      fs.rmSync(root, { recursive: true, force: true });
    });

    function writeSession(
      sessionId: string,
      systemPayload: Record<string, unknown>,
      archiveState: SessionArchiveState = 'active',
    ): string {
      const chatsDir = service.getChatsDirForArchiveState(archiveState);
      fs.mkdirSync(chatsDir, { recursive: true });
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({
          type: 'user',
          uuid: 'first-user-record',
          parentUuid: null,
          cwd: root,
          sessionId,
          timestamp: '2026-12-03T00:00:00.000Z',
          gitBranch: 'main',
          systemPayload,
        })}\n`,
      );
      return filePath;
    }

    async function listWithMode(
      useRust: boolean,
      archiveState: SessionArchiveState = 'active',
    ): Promise<ListSessionsResult> {
      if (useRust) {
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
        vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
      } else {
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      }
      return service.listSessions({
        forCatalog: true,
        size: 100,
        archiveState,
      });
    }

    function expectExistingFieldsToMatch(
      js: ListSessionsResult,
      rust: ListSessionsResult,
    ): void {
      expect({
        ...rust,
        items: rust.items.map((item) => {
          const { recencyAt: _recencyAt, ...existingFields } = item;
          return existingFields;
        }),
        catalogReadFallbacks: 0,
      }).toEqual({ ...js, catalogReadFallbacks: 0 });
    }

    it('projects diverse annotations through the authoritative TypeScript helper', async () => {
      const first = 'Internal deployment instructions';
      const unicode = '🚀 expanded 请联系 rollout';
      const longLabel = '标'.repeat(210);
      const rawLongPrompt = '🚀'.repeat(210);
      const multiplePrompt = 'AlphaExpansion BetaExpansion finish';
      const cases = [
        {
          prompt: first,
          annotations: [reference(first, 0, { id: 'deployment-checklist' })],
          expected: 'deployment-checklist',
        },
        {
          prompt: 'Provide the deployment guide',
          annotations: [
            reference('Provide the deployment guide', 0, {
              id: 'deployment-id',
              label: '   ',
              value: '   ',
            }),
          ],
          expected: 'deployment-id',
        },
        {
          prompt: multiplePrompt,
          annotations: [
            reference('AlphaExpansion', 0, { id: 'a', label: ' Alpha ' }),
            reference('BetaExpansion', 15, { id: 'b', value: ' Beta ' }),
          ],
          expected: 'Alpha Beta finish',
        },
        {
          prompt: unicode,
          annotations: [
            null,
            { type: 'reference', start: 0.5, text: unicode },
            reference('🚀 expanded', 0, { id: 'launch', label: '发布 🚀' }),
            reference('not-present', 200, { id: 'invalid' }),
          ],
          expected: '发布 🚀 请联系 rollout',
        },
        {
          prompt: '  keep\nthis   spacing ',
          annotations: [
            reference('  keep\nthis   spacing ', 0, {
              id: 'built-in',
              kind: 'session',
              label: 'Ignored built-in label',
            }),
          ],
          expected: '  keep\nthis   spacing ',
        },
        {
          prompt: 'short input',
          annotations: [
            reference('short input', 0, { id: 'long', label: longLabel }),
          ],
          expected: `${'标'.repeat(200)}...`,
        },
        {
          prompt: rawLongPrompt,
          annotations: [null, { type: 'not-a-reference' }],
          expected: `${'🚀'.repeat(200)}...`,
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        writeSession(
          `${String(index + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
          {
            displayText: testCase.prompt,
            inputAnnotations: testCase.annotations,
          },
        );
      }

      const js = await listWithMode(false);
      const rust = await listWithMode(true);
      expectExistingFieldsToMatch(js, rust);
      expect(rust.catalogReadFallbacks).toBe(0);
      expect(rust.items.every((item) => !('recencyAt' in item))).toBe(true);
      for (const testCase of cases) {
        expect(js.items.map((item) => item.prompt)).toContain(
          testCase.expected,
        );
      }

      const native = await scanCatalogWithRust(
        service.getChatsDirForArchiveState('active'),
        { maxFiles: 100 },
      );
      expect(native?.entries).toHaveLength(cases.length);
      expect(
        native?.entries.every(
          (entry) => entry.status === 'ok' && entry.promptInputAnnotations,
        ),
      ).toBe(true);
    });

    it.each(['active', 'archived'] as const)(
      'passes through a valid recency timestamp for %s sessions',
      async (archiveState) => {
        const sessionId = '11111111-1111-4111-8111-111111111111';
        writeSession(sessionId, { displayText: 'recency' }, archiveState);
        const chatsDir = service.getChatsDirForArchiveState(archiveState);
        fs.writeFileSync(
          path.join(chatsDir, `${sessionId}.recency.json`),
          JSON.stringify({
            version: 1,
            recencyAt: RECENCY_AT,
            turnId: 'turn-1',
          }),
        );

        const js = await listWithMode(false, archiveState);
        const rust = await listWithMode(true, archiveState);
        expectExistingFieldsToMatch(js, rust);
        expect(rust.items[0]?.recencyAt).toBe(RECENCY_AT);
      },
    );

    it.each([
      ['malformed', 'not-json'],
      ['wrong version', JSON.stringify({ version: 2, recencyAt: RECENCY_AT })],
      [
        'invalid timestamp',
        JSON.stringify({ version: 1, recencyAt: '2026-02-30T00:00:00.000Z' }),
      ],
      [
        'non-string turn ID',
        JSON.stringify({ version: 1, recencyAt: RECENCY_AT, turnId: 1 }),
      ],
      [
        'oversized',
        `${JSON.stringify({ version: 1, recencyAt: RECENCY_AT })}${' '.repeat(4096)}`,
      ],
      ['symlink', undefined],
    ])(
      'omits recencyAt for a %s sidecar without falling back',
      async (_label, contents) => {
        const sessionId = '11111111-1111-4111-8111-111111111111';
        writeSession(sessionId, { displayText: 'recency' });
        const chatsDir = service.getChatsDirForArchiveState('active');
        const sidecar = path.join(chatsDir, `${sessionId}.recency.json`);
        if (contents === undefined) {
          const target = path.join(chatsDir, 'recency-target.json');
          fs.writeFileSync(
            target,
            JSON.stringify({ version: 1, recencyAt: RECENCY_AT }),
          );
          fs.symlinkSync(target, sidecar);
        } else {
          fs.writeFileSync(sidecar, contents);
        }

        const js = await listWithMode(false);
        const rust = await listWithMode(true);
        expectExistingFieldsToMatch(js, rust);
        expect(rust.items[0]?.recencyAt).toBeUndefined();
        expect(rust.items[0]).not.toHaveProperty('recencyAt');
        expect(rust.catalogReadFallbacks).toBe(0);
      },
    );
  },
);
