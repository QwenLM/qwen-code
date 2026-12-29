// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';
import { DaemonStatusDiagnosticsDetail } from './DaemonStatusDiagnosticsDetail';

afterEach(cleanupReact);

it('shows a shared worker once with its shell call and missing RSS', () => {
  const report = makeDaemonStatusReport({
    detail: 'full',
    full: {
      sessions: [],
      acpConnections: [],
      workspace: {},
      auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      processOwnership: [
        {
          workspaceCwd: '/project',
          pid: 1234,
          sessionIds: ['abc', 'def'],
          sampledAt: Date.now(),
          shellRoots: [
            { sessionId: 'def', agentId: 'sub-1', callId: 'c1', pid: 6789 },
            { sessionId: 'abc', agentId: null, pid: 6790 },
          ],
        },
      ],
    },
  });
  const root = mountReact(
    <I18nProvider language="en">
      <DaemonStatusDiagnosticsDetail report={report} />
    </I18nProvider>,
  );
  expect(root.textContent?.match(/PID 1234/g)).toHaveLength(1);
  expect(root.textContent).toContain('ACP · PID 1234 · RSS —');
  expect(root.textContent).toContain('/project');
  expect(root.textContent).toContain('abc, def');
  expect(root.textContent).toContain(
    'def → Agent sub-1 → run_shell_command c1 · PID 6789 · RSS —',
  );
  expect(root.textContent).toContain(
    'abc → Agent Main → run_shell_command — · PID 6790 · RSS —',
  );
});

it('localizes the Agent label from the message catalog', () => {
  const report = makeDaemonStatusReport({
    detail: 'full',
    full: {
      sessions: [],
      acpConnections: [],
      workspace: {},
      auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
      processOwnership: [
        {
          workspaceCwd: '/project',
          pid: 1234,
          sessionIds: ['abc'],
          sampledAt: Date.now(),
          shellRoots: [
            { sessionId: 'abc', agentId: 'sub-1', callId: 'c1', pid: 6789 },
          ],
        },
      ],
    },
  });
  const root = mountReact(
    <I18nProvider language="zh-CN">
      <DaemonStatusDiagnosticsDetail report={report} />
    </I18nProvider>,
  );
  expect(root.textContent).toContain(
    'abc → 智能体 sub-1 → run_shell_command c1 · PID 6789 · RSS —',
  );
});
