/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { DaemonModelHealthResponse } from '../model-route-health.js';
import {
  BUNDLE,
  setupIsolatedDaemonScenario,
  setupReadonlyDiagnosisProcessCleanups,
  waitFor,
} from './__tests__/readonly-diagnosis-process-fixture.js';

setupReadonlyDiagnosisProcessCleanups();

describe.skipIf(
  !existsSync(BUNDLE) || !['linux', 'darwin'].includes(process.platform),
)('bundled daemon HTTP E2E for V2-F diagnose_pr_readonly', () => {
  it.each(['success', 'model-pool'] as const)(
    'runs a real read-only diagnosis and restarts without duplicate dispatch (%s)',
    async (mode) => {
      const s = await setupIsolatedDaemonScenario(mode, process.env);
      const daemon1 = await s.startDaemon();
      await s.configureAndTriggerPrFailure();

      const settled = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: {
              id: string;
              state: string;
              sessionId?: string;
              summary: string;
            };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.some(
            (h) => h.reason === 'readonly_diagnosis_ready',
          )
            ? detail.json
            : undefined;
        },
        45_000,
        'readonly_diagnosis_ready settlement',
        s.diagnoseSnapshot,
      );

      expect(settled.case.state).toBe('awaiting_user');
      expect(settled.case.sessionId).toBeTruthy();
      expect(settled.case.sessionId).not.toBe(s.devSessionId);
      expect(settled.case.summary).toContain('computeBackoff');
      expect(settled.case.summary).toContain('BUG_V2F_DIV_ZERO');

      expect(s.planPrompts.length).toBeGreaterThanOrEqual(2);
      expect(s.planPrompts[1]).toContain('diagnose_pr_readonly');
      expect(s.planPrompts[1]).not.toContain('maintain_pr');

      expect(s.getSawReadResult()).toBe(true);
      expect(s.getSawGrepResult()).toBe(true);
      const workerCalls = s.modelCalls.filter((c) => c.kind === 'worker');
      if (mode === 'model-pool') {
        expect(workerCalls.map((c) => JSON.parse(c.rawBody))).toMatchObject([
          { model: 'gpt-5.1', reasoning_effort: 'medium' },
          { model: 'gpt-5.4', reasoning_effort: 'low' },
          { model: 'gpt-5.4', reasoning_effort: 'low' },
        ]);
        const health = await s.api<DaemonModelHealthResponse>(
          'GET',
          '/daemon/model-health',
        );
        expect(health.json.routes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              modelId: 'gpt-5.1',
              local: expect.objectContaining({
                requests: 1,
                errors: 1,
                lastError: expect.objectContaining({ statusCode: 429 }),
              }),
            }),
            expect.objectContaining({
              modelId: 'gpt-5.4',
              local: expect.objectContaining({ requests: 2, errors: 0 }),
            }),
          ]),
        );
        expect(settled.case).toMatchObject({
          modelRouting: {
            outcome: 'selected',
            modelServiceId: 'gpt-5.4(openai)',
            fallbackReason: 'quota',
          },
        });
      } else {
        expect(workerCalls).toHaveLength(2);
      }
      for (const call of workerCalls) {
        expect(call.tools.sort()).toEqual([
          'glob',
          'grep_search',
          'list_directory',
          'read_file',
        ]);
        expect(call.rawBody).toContain(s.headSha);
        expect(call.rawBody).toContain('failingCi');
        expect(call.rawBody).not.toContain('NEVER_LEAK_V2F');
        expect(call.rawBody).not.toContain('DECOY_V2F_QWEN_MD_SENTINEL');
      }

      const turnsDir = join(s.qwenHome, 'serve', 'inbox', 'restricted-turns');
      const turnFiles = readdirSync(turnsDir);
      expect(turnFiles).toHaveLength(1);
      const turnRecord = JSON.parse(
        readFileSync(join(turnsDir, turnFiles[0]!), 'utf8'),
      ) as {
        ceiling: string;
        terminal: string;
        turnId: string;
        promptId: string;
        sessionId: string;
      };
      expect(turnRecord.ceiling).toBe('read-only-workspace');
      expect(turnRecord.terminal).toBe('completed');
      expect(turnRecord.sessionId).toBe(settled.case.sessionId);
      expect(turnRecord.turnId).toBe(`${turnRecord.sessionId}########1`);
      expect(turnRecord.promptId).toBeTruthy();
      expect(turnRecord.turnId).not.toBe(turnRecord.promptId);

      const prevBase = Storage.getRuntimeBaseDir();
      Storage.setRuntimeBaseDir(s.qwenHome);
      let ledgerFile: string;
      let transcriptFile: string;
      try {
        const svc = new SessionService(s.workspace);
        ledgerFile = svc.getPromptLedgerPath(settled.case.sessionId!);
        transcriptFile = svc.getSessionTranscriptPath(settled.case.sessionId!);
      } finally {
        Storage.setRuntimeBaseDir(prevBase);
      }
      const ledgerRaw = readFileSync(ledgerFile, 'utf8');
      expect(ledgerRaw).toContain(turnRecord.promptId);
      expect(ledgerRaw).toContain(turnRecord.turnId);
      expect(ledgerRaw).toContain('"terminal":"completed"');
      const transcriptRaw = readFileSync(transcriptFile, 'utf8');
      expect(transcriptRaw).toContain(turnRecord.promptId);
      expect(transcriptRaw).toContain('computeBackoff');
      if (mode === 'model-pool') {
        expect(ledgerRaw).toContain('"code":"inbox_not_delivered"');
        expect(transcriptRaw).not.toContain('"state":"error"');
        expect(transcriptRaw).not.toContain('gpt-5.1');
      }

      const callsBeforeWait = s.modelCalls.length;
      await new Promise((r) => setTimeout(r, 6000));
      expect(s.modelCalls.length).toBe(callsBeforeWait);

      // Restart on SAME port -> preserves sessionId & summary with zero duplicate dispatch
      await daemon1.stop();
      const daemon2 = await s.startDaemon();
      const afterRestart = await s.api<{
        case: { state: string; sessionId?: string; summary: string };
        history: Array<{ reason: string }>;
      }>(
        'GET',
        `/daemon/inbox/agent/cases/${encodeURIComponent(settled.case.id)}`,
      );
      expect(afterRestart.status).toBe(200);
      expect(afterRestart.json.case.state).toBe('awaiting_user');
      expect(afterRestart.json.case.sessionId).toBe(settled.case.sessionId);
      expect(afterRestart.json.case.summary).toBe(settled.case.summary);
      expect(
        afterRestart.json.history.some(
          (h) => h.reason === 'readonly_diagnosis_ready',
        ),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 6000));
      expect(s.modelCalls.length).toBe(callsBeforeWait);
      await daemon2.stop();

      expect(existsSync(s.decoyMarker)).toBe(false);
      expect(s.getPropsHits()).toBe(0);
    },
    120_000,
  );
});
