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
      [
        'duplicate version keys 1 then 2',
        `{"version":1,"version":2,"recencyAt":"${RECENCY_AT}"}`,
      ],
      [
        'duplicate turnId keys string then number',
        `{"version":1,"recencyAt":"${RECENCY_AT}","turnId":"turn","turnId":1}`,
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

    it('falls back on whitespace-only annotated prompts so later prompts and title sidecars match JS', async () => {
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(chatsDir, { recursive: true });
      const wsAnnotations = [reference('   ', 0, { id: '   ' })];

      const twoPromptId = '22222222-1111-4111-8111-111111111111';
      fs.writeFileSync(
        path.join(chatsDir, `${twoPromptId}.jsonl`),
        [
          {
            type: 'user',
            uuid: 'u1',
            parentUuid: null,
            cwd: root,
            sessionId: twoPromptId,
            timestamp: '2026-12-03T00:00:00.000Z',
            systemPayload: {
              displayText: '   ',
              inputAnnotations: wsAnnotations,
            },
          },
          {
            type: 'user',
            uuid: 'u2',
            parentUuid: 'u1',
            cwd: root,
            sessionId: twoPromptId,
            timestamp: '2026-12-03T00:00:01.000Z',
            systemPayload: { displayText: 'Second user prompt' },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join('\n') + '\n',
      );

      const titledId = '33333333-1111-4111-8111-111111111111';
      fs.writeFileSync(
        path.join(chatsDir, `${titledId}.jsonl`),
        [
          {
            type: 'user',
            uuid: 'u1',
            parentUuid: null,
            cwd: root,
            sessionId: titledId,
            timestamp: '2026-12-03T00:00:02.000Z',
            systemPayload: {
              displayText: '   ',
              inputAnnotations: wsAnnotations,
            },
          },
          {
            type: 'system',
            subtype: 'custom_title',
            uuid: 's1',
            parentUuid: 'u1',
            cwd: root,
            sessionId: titledId,
            timestamp: '2026-12-03T00:00:03.000Z',
            systemPayload: { customTitle: 'Explicit Title', source: 'manual' },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(chatsDir, `${titledId}.title.json`),
        JSON.stringify({
          version: 1,
          displayName: 'Sidecar Prompt Label',
          source: 'prompt',
          updatedAt: '2026-12-03T00:00:04.000Z',
        }),
      );

      const js = await listWithMode(false);
      const rust = await listWithMode(true);
      expectExistingFieldsToMatch(js, rust);
      expect(rust.catalogReadFallbacks).toBe(2);
      expect(
        rust.items.find((item) => item.sessionId === twoPromptId)?.prompt,
      ).toBe('Second user prompt');
      expect(
        rust.items.find((item) => item.sessionId === titledId)?.prompt,
      ).toBe('Sidecar Prompt Label');
    });

    it('falls back cleanly when raw invalid UTF-8 appears inside inputAnnotations', async () => {
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sessionId = '44444444-1111-4111-8111-111111111111';
      const prefix = Buffer.from(
        `{"type":"user","uuid":"u1","parentUuid":null,"cwd":${JSON.stringify(root)},"sessionId":"${sessionId}","timestamp":"2026-12-03T00:00:00.000Z","systemPayload":{"displayText":"hello","inputAnnotations":[{"type":"reference","start":0,"end":5,"text":"hello","reference":{"id":"x","label":"bad`,
        'utf8',
      );
      const suffix = Buffer.from('"}}]}}\n', 'utf8');
      fs.writeFileSync(
        path.join(chatsDir, `${sessionId}.jsonl`),
        Buffer.concat([prefix, Buffer.from([0xff, 0xfe]), suffix]),
      );

      const native = await scanCatalogWithRust(chatsDir, { maxFiles: 100 });
      expect(native?.entries[0]?.status).toBe('fallback');

      const js = await listWithMode(false);
      const rust = await listWithMode(true);
      expectExistingFieldsToMatch(js, rust);
      expect(rust.catalogReadFallbacks).toBe(1);
    });

    it('checks the annotated budget after the first-record read window', async () => {
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(chatsDir, { recursive: true });
      const annotations = [reference('x', 0, { id: 'budget-label' })];
      const annotationBytes = Buffer.byteLength(JSON.stringify(annotations));
      const atBudgetBytes = 64 * 1024;
      const atBudgetId = '66666666-1111-4111-8111-111111111111';
      const overBudgetId = '77777777-1111-4111-8111-111111111111';
      const firstRecordId = '88888888-1111-4111-8111-111111111111';
      const writeBudgetSession = (sessionId: string, textBytes: number) => {
        const metadata = {
          cwd: root,
          sessionId,
          timestamp: '2026-12-03T00:00:00.000Z',
        };
        fs.writeFileSync(
          path.join(chatsDir, `${sessionId}.jsonl`),
          [
            {
              type: 'assistant',
              uuid: 'a0',
              parentUuid: null,
              ...metadata,
              message: { role: 'model', parts: [] },
            },
            {
              type: 'user',
              uuid: 'u1',
              parentUuid: sessionId === firstRecordId ? null : 'a0',
              ...metadata,
              systemPayload: {
                displayText: 'x'.repeat(textBytes - annotationBytes),
                inputAnnotations: annotations,
              },
            },
          ]
            .slice(sessionId === firstRecordId ? 1 : 0)
            .map((record) => JSON.stringify(record))
            .join('\n') + '\n',
        );
      };
      writeBudgetSession(atBudgetId, atBudgetBytes);
      writeBudgetSession(overBudgetId, atBudgetBytes + 1);
      writeBudgetSession(firstRecordId, atBudgetBytes);

      const native = await scanCatalogWithRust(chatsDir, { maxFiles: 100 });
      const nativeByName = new Map(
        native?.entries.map((entry) => [entry.name, entry]),
      );
      expect(nativeByName.get(`${atBudgetId}.jsonl`)).toMatchObject({
        status: 'ok',
        promptInputAnnotations: annotations,
      });
      expect(nativeByName.get(`${overBudgetId}.jsonl`)).toMatchObject({
        status: 'fallback',
      });
      expect(nativeByName.get(`${firstRecordId}.jsonl`)).toMatchObject({
        status: 'fallback',
      });

      const js = await listWithMode(false);
      const rust = await listWithMode(true);
      expectExistingFieldsToMatch(js, rust);
      expect(rust.items).toHaveLength(3);
      expect(rust.catalogReadFallbacks).toBe(2);
      expect(js.items.map((item) => item.prompt)).toEqual(
        rust.items.map((item) => item.prompt),
      );
      expect(rust.items[0]?.prompt).toMatch(/^budget-labelx*\.\.\.$/);
    });

    it('keeps unannotated sessions native after the directory budget is spent', async () => {
      const chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(chatsDir, { recursive: true });
      const annotations = [null];
      const annotationBytes = Buffer.byteLength(JSON.stringify(annotations));
      const capBytes = 64 * 1024;
      // 256 heads at the per-entry cap spend the whole 16 MiB directory budget.
      const fillerCount = (16 * 1024 * 1024) / capBytes;
      const baseMtime = Date.now() - 600_000;
      const write = (
        sessionId: string,
        payload: Record<string, unknown>,
        mtimeMs: number,
      ) => {
        const metadata = {
          cwd: root,
          sessionId,
          timestamp: '2026-12-03T00:00:00.000Z',
        };
        const file = path.join(chatsDir, `${sessionId}.jsonl`);
        fs.writeFileSync(
          file,
          [
            {
              type: 'assistant',
              uuid: 'a0',
              parentUuid: null,
              ...metadata,
              message: { role: 'model', parts: [] },
            },
            {
              type: 'user',
              uuid: 'u1',
              parentUuid: 'a0',
              ...metadata,
              systemPayload: payload,
            },
          ]
            .map((record) => JSON.stringify(record))
            .join('\n') + '\n',
        );
        const mtime = new Date(mtimeMs);
        fs.utimesSync(file, mtime, mtime);
      };
      const absentId = 'aaaaaaaa-9999-4999-8999-999999999999';
      const emptyId = 'bbbbbbbb-9999-4999-8999-999999999999';
      const overId = 'cccccccc-9999-4999-8999-999999999999';
      const probeId = 'dddddddd-9999-4999-8999-999999999999';
      // Candidates are ordered by descending mtime, so the plain prompts must be
      // the oldest entries: only then are they examined after the at-cap heads
      // have spent the whole directory budget, which is this case's premise.
      write(absentId, { displayText: 'PLAIN_ABSENT_KEY' }, baseMtime);
      write(
        emptyId,
        { displayText: 'PLAIN_EMPTY_ARRAY', inputAnnotations: [] },
        baseMtime + 1,
      );
      const fillerIds: string[] = [];
      for (let i = 0; i < fillerCount; i += 1) {
        const sessionId = `${String(i).padStart(8, '0')}-9999-4999-8999-999999999999`;
        fillerIds.push(sessionId);
        write(
          sessionId,
          {
            displayText: 'x'.repeat(capBytes - annotationBytes),
            inputAnnotations: annotations,
          },
          baseMtime + 10 + i,
        );
      }
      // At the per-entry cap, so only a failed reserve can demote it. Its mtime
      // sits between the heads and the plain prompts, which makes "the budget is
      // spent" an assertion rather than an assumption about fillerCount.
      write(
        probeId,
        {
          displayText: 'z'.repeat(capBytes - annotationBytes),
          inputAnnotations: annotations,
        },
        baseMtime + 5,
      );
      write(
        overId,
        {
          displayText: 'y'.repeat(capBytes - annotationBytes + 1),
          inputAnnotations: annotations,
        },
        baseMtime + 10 + fillerCount,
      );

      const native = await scanCatalogWithRust(chatsDir, { maxFiles: 1000 });
      const byName = new Map(
        native?.entries.map((entry) => [entry.name, entry]),
      );
      expect(native?.entries).toHaveLength(fillerCount + 4);
      expect(byName.get(`${probeId}.jsonl`)?.status).toBe('fallback');
      for (const [sessionId, text] of [
        [absentId, 'PLAIN_ABSENT_KEY'],
        [emptyId, 'PLAIN_EMPTY_ARRAY'],
      ] as const) {
        const entry = byName.get(`${sessionId}.jsonl`);
        expect(entry).toMatchObject({ status: 'ok', promptText: text });
        if (entry?.status !== 'ok') throw new Error(`${sessionId} fell back`);
        expect(entry.promptInputAnnotations).toBeUndefined();
      }
      expect(byName.get(`${overId}.jsonl`)?.status).toBe('fallback');
      for (const sessionId of fillerIds) {
        expect(byName.get(`${sessionId}.jsonl`)?.status).toBe('ok');
      }
      expect(
        native?.entries.filter((entry) => entry.status === 'ok'),
      ).toHaveLength(fillerCount + 2);
    });

    it.each([
      ['numeric 1.0', `{"version":1.0,"recencyAt":"${RECENCY_AT}"}`],
      ['numeric 1e0', `{"version":1e0,"recencyAt":"${RECENCY_AT}"}`],
      ['numeric 1.00E+0', `{"version":1.00E+0,"recencyAt":"${RECENCY_AT}"}`],
      [
        'deeply nested unknown field (300 levels)',
        `{"version":1,"recencyAt":"${RECENCY_AT}","x":${'['.repeat(300)}${']'.repeat(300)}}`,
      ],
      [
        'lone surrogate in turnId',
        `{"version":1,"recencyAt":"${RECENCY_AT}","turnId":"\\uD800"}`,
      ],
      [
        'lone surrogate in unknown key',
        `{"\\uD800":1,"version":1,"recencyAt":"${RECENCY_AT}"}`,
      ],
      [
        'overwritten lone-surrogate recencyAt',
        `{"version":1,"recencyAt":"\\uD800","recencyAt":"${RECENCY_AT}"}`,
      ],
      [
        'duplicate version keys 2 then 1',
        `{"version":2,"version":1,"recencyAt":"${RECENCY_AT}"}`,
      ],
      [
        'duplicate turnId keys number then string',
        `{"version":1,"recencyAt":"${RECENCY_AT}","turnId":1,"turnId":"turn"}`,
      ],
    ])(
      'matches JS JSON.parse recency acceptance for %s',
      async (_label, contents) => {
        const sessionId = '55555555-1111-4111-8111-111111111111';
        writeSession(sessionId, { displayText: 'recency-json-parity' });
        const chatsDir = service.getChatsDirForArchiveState('active');
        fs.writeFileSync(
          path.join(chatsDir, `${sessionId}.recency.json`),
          contents,
        );

        const js = await listWithMode(false);
        const rust = await listWithMode(true);
        expectExistingFieldsToMatch(js, rust);
        expect(rust.items[0]?.recencyAt).toBe(RECENCY_AT);
        expect(rust.catalogReadFallbacks).toBe(0);
      },
    );
  },
);
