// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { TrajectoryPanel } from './TrajectoryPanel';
import { createTrajectoryPageLoader } from '../../trajectory/transcriptPageLoader';
import { mounted, page, toolCall } from './trajectory-panel-test-helpers';

it.each(['own', 'foreign'])(
  'only links a matching session loader: %s',
  async (scope) => {
    const client = {
      getSessionTranscriptPage: async () =>
        page([toolCall('same', 'read_file', 'Read note', 'r')]),
    };
    const loader = createTrajectoryPageLoader(client, 'session', 'own');
    const consume = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TrajectoryPanel
            loadPage={loader}
            navigation={{
              sessionId: 'session',
              loader: createTrajectoryPageLoader(client, 'session', scope),
              target: { callId: 'same' },
              consume,
              locate: () => true,
            }}
          />
        </I18nProvider>,
      ),
    );
    const row = container.querySelector<HTMLElement>('[data-row-key]')!;
    expect(row.textContent).toContain('Read note');
    expect(consume).toHaveBeenCalledTimes(scope === 'own' ? 1 : 0);
    expect(row.getAttribute('aria-selected')).toBe(String(scope === 'own'));
    act(() => row.click());
    expect(container.textContent).toContain(
      scope === 'own' ? 'Show in chat' : 'No unique match',
    );
  },
);
