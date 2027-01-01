/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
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
    it('holds without dispatch when the workspace HEAD differs from the PR head', async () => {
      const s = await setupIsolatedDaemonScenario('success', process.env);
      const daemon = await s.startDaemon();
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--no-verify',
          '--allow-empty',
          '-m',
          'advance',
        ],
        { cwd: s.workspace, stdio: 'pipe' },
      );
      const movedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: s.workspace,
        encoding: 'utf8',
      }).trim();
      expect(movedHead).not.toBe(s.headSha);

      await s.configureAndTriggerPrFailure();
      const held = await waitFor(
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
          return detail.json.history.some(
            (h) => h.reason === 'workspace_head_mismatch',
          )
            ? detail.json
            : undefined;
        },
        45_000,
        'workspace_head_mismatch hold',
        s.diagnoseSnapshot,
      );

      expect(held.case.state).toBe('awaiting_user');
      expect(held.case.summary).toBe('Pull request needs attention #42');
      expect(s.modelCalls.filter((c) => c.kind === 'worker')).toHaveLength(0);
      expect(
        (
          await s.api<{ running: number; queued: number }>(
            'GET',
            '/daemon/inbox/agent/status',
          )
        ).json.running,
      ).toBe(0);
      await daemon.stop();
      expect(existsSync(s.decoyMarker)).toBe(false);
    }, 120_000);
  },
);
