/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import { formatDaemonDiagnosticsSummary } from './daemon-status-export';
import {
  makeDaemonStatusReport,
  summaryReport,
} from './daemon-status-test-fixtures';

function makeReport(): DaemonStatusReport {
  const base = makeDaemonStatusReport({
    ...summaryReport,
    workspaces: [
      {
        id: 'ws-main',
        cwd: '/work/primary',
        displayName: 'primary',
        primary: true,
        trusted: true,
      },
      {
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary',
        primary: false,
        trusted: true,
      },
    ],
    runtime: {
      ...summaryReport.runtime,
      sessions: { active: 2, admissionInFlight: 3 },
      channel: {
        live: false,
        quarantinedCount: 1,
        quarantined: [
          {
            workspaceCwd: 'https://user:qsecret@git.example.com/repo',
            channelId: 'ch-quarantine',
            reason: 'drain_timeout',
            startedAt: '2026-07-04T08:00:00.000Z',
            drainDeadlineAt: '2026-07-04T08:10:00.000Z',
            exitUnverified: true,
            executionEngine: 'native',
          },
        ],
      },
      transport: {
        ...summaryReport.runtime.transport,
        acp: {
          ...summaryReport.runtime.transport.acp,
          preAttach: {
            bufferedConnectionFrames: 0,
            bufferedSessionFrames: 0,
            pendingDeliveryFrames: 0,
            usedFrames: 5,
            usedBytes: 512,
            highWaterFrames: 9,
            highWaterBytes: 1024,
            guardFailures: 2,
          },
        },
      },
      memory: {
        registeredWorkspaces: 2,
        activeAcpChildren: 1,
        committedAcpChildren: 4,
        childRssCoverage: 'active_children',
        pressure: {
          level: 'normal',
          mode: 'observe',
          source: 'rss',
          ratio: 0.1,
        },
      } as unknown as DaemonStatusReport['runtime']['memory'],
    },
  });
  return {
    ...base,
    detail: 'full',
    limits: { ...base.limits, maxSessionsPerChild: 7 },
    full: {
      sessions: [],
      workspaceTarget: {
        id: 'ws-sec',
        cwd: '/work/secondary',
        displayName: 'secondary Authorization: Bearer topsecret',
        primary: false,
      },
      acpMounts: [
        {
          workspaceId: 'ws-sec',
          primary: false,
          activeAcpChildren: 2,
          connectionCount: 3,
          wsStreams: 1,
          preAttachGuardFailures: 5,
        },
      ],
      acpConnections: [
        {
          connectionIdPrefix: 'conn-backlog',
          workspaceCwd: '/work/secondary',
          bufferedConnectionFrames: 4,
          bufferedSessionFrames: 1,
          pendingDeliveryFrames: 2,
        },
        {
          connectionIdPrefix: 'conn-pending-only',
          workspaceCwd: '/work/secondary',
          pendingDeliveryFrames: 3,
        },
      ],
      workspace: {},
      auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
    },
  };
}

describe('formatDaemonDiagnosticsSummary sharding and quarantine additions', () => {
  it('exports quarantine, admission, shard limits, pre-attach, mounts, and workspace target', () => {
    const fullReport = makeReport();
    const output = formatDaemonDiagnosticsSummary({
      report: fullReport,
      fullReport,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(output).toContain('ACP quarantine: count=1');
    expect(output).toContain('channel=ch-quarantine');
    expect(output).toContain('drain_timeout');
    expect(output).toContain('exitUnverified=yes');
    expect(output).toContain('2026-07-04T08:10:00.000Z');
    expect(output).toContain('engine=native');
    expect(output).toContain(
      'workspace=https://[REDACTED]@git.example.com/repo',
    );
    expect(output).not.toContain('qsecret');
    expect(output).toContain('Admissions in flight: 3');
    expect(output).toContain('committedAcpChildren=4');
    expect(output).toContain('maxSessionsPerChild=7');
    expect(output).toContain(
      'ACP pre-attach: usedFrames=5, usedBytes=512, highWaterFrames=9, highWaterBytes=1024, guardFailures=2',
    );
    expect(output).toContain('Workspace target: id=ws-sec');
    expect(output).toContain('cwd=/work/secondary');
    expect(output).not.toContain('topsecret');
    expect(output).toContain('ACP mounts (1):');
    expect(output).toContain('activeAcpChildren=2');
    expect(output).toContain('preAttachGuardFailures=5');
    expect(output).toContain('Buffered ACP connections (2):');
    expect(output).toContain('conn-backlog');
    expect(output).toContain('bufferedConnectionFrames=4');
    expect(output).toContain('conn-pending-only');
    expect(output).toContain('pendingDeliveryFrames=3');
  });
});
