/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLE,
  setupIsolatedDaemonScenario,
  setupReadonlyDiagnosisProcessCleanups,
  waitFor,
} from './__tests__/readonly-diagnosis-process-fixture.js';

setupReadonlyDiagnosisProcessCleanups();

describe.skipIf(!existsSync(BUNDLE) || process.platform !== 'linux')(
  'bundled daemon HTTP E2E for V2-F diagnose_pr_readonly',
  () => {
    it('fails closed without completedTurn proof or retry when worker model requests run_shell_command', async () => {
      const s = await setupIsolatedDaemonScenario(
        'forbidden_tool',
        process.env,
      );
      const daemon1 = await s.startDaemon();
      const { refreshPath } = await s.configureAndTriggerPrFailure();

      const held = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.some((h) => h.reason === 'dispatch_failed')
            ? detail.json
            : undefined;
        },
        120_000,
        'verified failed turn settlement on forbidden tool',
        s.diagnoseSnapshot,
      );

      expect(held.case.state).toBe('awaiting_user');
      expect(
        held.history.some((h) => h.reason === 'readonly_diagnosis_ready'),
      ).toBe(false);
      expect(
        (
          await s.api<{ running: number; queued: number }>(
            'GET',
            '/daemon/inbox/agent/status',
          )
        ).json.running,
      ).toBe(0);
      expect(existsSync(s.decoyMarker)).toBe(false);

      const turnsDir = join(s.qwenHome, 'serve', 'inbox', 'restricted-turns');
      const turnFiles = readdirSync(turnsDir);
      expect(turnFiles).toHaveLength(1);
      const turnRecord = JSON.parse(
        readFileSync(join(turnsDir, turnFiles[0]!), 'utf8'),
      ) as { ceiling: string; terminal: string };
      expect(turnRecord.ceiling).toBe('read-only-workspace');
      expect(turnRecord.terminal).toBe('error');

      expect(s.modelCalls.filter((c) => c.kind === 'worker')).toHaveLength(1);

      const plansBeforeV2 = s.planPrompts.length;
      writeFileSync(s.stateFile, JSON.stringify({ mode: 'failing_review' }));
      expect((await s.api('POST', refreshPath)).status).toBe(200);
      const replanned = await waitFor(
        async () => {
          const workerCalls = s.modelCalls.filter(
            (c) => c.kind === 'worker',
          ).length;
          if (workerCalls < 2) return undefined;
          const detail = await s.api<{
            case: { state: string };
            history: Array<{ reason: string }>;
          }>(
            'GET',
            `/daemon/inbox/agent/cases/${encodeURIComponent(held.case.id)}`,
          );
          return detail.json.history.filter(
            (h) => h.reason === 'dispatch_failed',
          ).length >= 2
            ? detail.json
            : undefined;
        },
        180_000,
        'same-PR v2 event re-enters planning after a failed turn',
        s.diagnoseSnapshot,
      );
      expect(replanned.case.state).toBe('awaiting_user');
      expect(s.planPrompts.length).toBeGreaterThan(plansBeforeV2);
      expect(
        replanned.history.some((h) => h.reason === 'readonly_diagnosis_ready'),
      ).toBe(false);
      const workerCallsBefore = s.modelCalls.filter(
        (c) => c.kind === 'worker',
      ).length;
      expect(workerCallsBefore).toBe(2);

      await daemon1.stop();
      const daemon2 = await s.startDaemon();
      await new Promise((r) => setTimeout(r, 6000));
      expect(s.modelCalls.filter((c) => c.kind === 'worker').length).toBe(
        workerCallsBefore,
      );
      const afterRestart = await s.api<{
        case: { state: string };
        history: Array<{ reason: string }>;
      }>(
        'GET',
        `/daemon/inbox/agent/cases/${encodeURIComponent(held.case.id)}`,
      );
      expect(afterRestart.json.case.state).toBe('awaiting_user');
      expect(
        afterRestart.json.history.some(
          (h) =>
            h.reason === 'readonly_diagnosis_ready' ||
            h.reason === 'receipt_unknown',
        ),
      ).toBe(false);
      expect(
        (
          await s.api<{ running: number; queued: number }>(
            'GET',
            '/daemon/inbox/agent/status',
          )
        ).json.running,
      ).toBe(0);
      await daemon2.stop();
      expect(s.getPropsHits()).toBe(0);
    }, 420_000);
  },
);
