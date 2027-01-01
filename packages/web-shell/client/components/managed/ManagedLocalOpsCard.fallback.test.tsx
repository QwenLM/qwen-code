// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedLocalOpsCard } from './ManagedLocalOpsCard';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: '', token: 'test-token' }),
}));

afterEach(cleanup);

it('loads fleet nodes once when standalone ops status is 404 from the first call', async () => {
  let nodeCalls = 0;
  const request = vi.fn(async (path: string) => {
    if (path === '/v1/personal-workers/nodes') {
      nodeCalls += 1;
      return new Response(
        JSON.stringify({
          nodes: [{ nodeId: 'a', fleet: { enabled: true } }],
        }),
        { status: 200 },
      );
    }
    return new Response(null, { status: 404 });
  });
  await act(async () => {
    render(
      <I18nProvider language="en">
        <ManagedLocalOpsCard request={request} standalone />
      </I18nProvider>,
    );
  });
  expect(await screen.findByText('GitHub Actions')).toBeTruthy();
  await act(async () => {});
  expect(nodeCalls).toBe(1);
});
