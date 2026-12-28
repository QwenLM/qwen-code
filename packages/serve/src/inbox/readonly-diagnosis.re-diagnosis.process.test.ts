/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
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
    it('automatically re-diagnoses head B through the daemon scheduler without manual retry', async () => {
      const s = await setupIsolatedDaemonScenario('success', process.env);
      const daemon = await s.startDaemon();
      const { refreshPath } = await s.configureAndTriggerPrFailure();

      const first = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string; summary: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.filter(
            (h) => h.reason === 'readonly_diagnosis_ready',
          ).length === 1
            ? detail.json
            : undefined;
        },
        120_000,
        'first readonly_diagnosis_ready settlement',
        s.diagnoseSnapshot,
      );
      expect(first.case.state).toBe('awaiting_user');
      const firstWorkers = s.modelCalls.filter(
        (call) => call.kind === 'worker',
      );
      expect(firstWorkers).toHaveLength(2);

      const nextHead = s.advanceHead();
      expect((await s.api('POST', refreshPath)).status).toBe(200);
      const second = await waitFor(
        async () => {
          const list = await s.api<{
            items: Array<{ id: string; state: string }>;
          }>('GET', '/daemon/inbox/agent/cases');
          const c = list.json.items[0];
          if (!c || c.state !== 'awaiting_user') return undefined;
          const detail = await s.api<{
            case: { id: string; state: string; summary: string };
            history: Array<{ reason: string }>;
          }>('GET', `/daemon/inbox/agent/cases/${encodeURIComponent(c.id)}`);
          return detail.json.history.filter(
            (h) => h.reason === 'readonly_diagnosis_ready',
          ).length >= 2 &&
            detail.json.history.some((h) => h.reason === 'diagnosis_superseded')
            ? detail.json
            : undefined;
        },
        180_000,
        'automatic head B diagnosis without manual retry',
        s.diagnoseSnapshot,
      );
      expect(second.case.state).toBe('awaiting_user');
      expect(
        second.history.some((h) => h.reason === 'planning_unavailable'),
      ).toBe(false);
      expect(
        second.history.filter((h) => h.reason === 'readonly_diagnosis_ready'),
      ).toHaveLength(2);
      const workers = s.modelCalls.filter((call) => call.kind === 'worker');
      expect(workers).toHaveLength(3);
      expect(workers.at(-1)!.rawBody).toContain(nextHead);
      expect(second.case.summary).toContain('computeBackoff');
      await daemon.stop();
    }, 360_000);
  },
);
