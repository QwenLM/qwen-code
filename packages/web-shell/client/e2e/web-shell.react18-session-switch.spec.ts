/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  userTextEvent,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

test('React 18 host shows the returning session before history arrives @smoke', async ({
  page,
}) => {
  const scenario = createWebShellDaemonScenario({
    sessionId: 'first',
    events: [userTextEvent('first conversation', { sessionId: 'first' })],
    branch: {
      sessionId: 'second',
      displayName: 'Second',
      events: [userTextEvent('second conversation', { sessionId: 'second' })],
    },
  });
  const daemon = await installMockDaemon(page, scenario);
  const root = fileURLToPath(new URL('../../', import.meta.url));
  // Resolve the host, Web Shell and all their dependencies to a single React 18.
  const bundle = await build({
    absWorkingDir: root,
    alias: { react: 'react18', 'react-dom': 'react-dom18' },
    bundle: true,
    format: 'esm',
    logLevel: 'error',
    minify: true,
    write: false,
    stdin: {
      resolveDir: root,
      loader: 'jsx',
      contents: `
        import React, { useState } from 'react';
        import { version as domVersion } from 'react-dom';
        import { createRoot } from 'react-dom/client';
        import { WebShellWithProviders } from './dist/index.js';

        function Host() {
          const [sessionId, select] = useState('first');
          return <>
            <nav data-react={React.version} data-react-dom={domVersion}>
              <button onClick={() => select('first')}>Show first</button>
              <button onClick={() => select('second')}>Show second</button>
            </nav>
            <WebShellWithProviders
              baseUrl={location.origin}
              workspaceCwd={${JSON.stringify(scenario.workspaceCwd)}}
              sessionId={sessionId}
              sidebar={false}
            />
          </>;
        }

        createRoot(document.getElementById('root')).render(<Host />);
      `,
    },
  });
  await page.route('**/host', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div id="root" style="height:90vh"></div><script type="module" src="/host.js"></script>',
    }),
  );
  await page.route('**/host.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: Buffer.from(bundle.outputFiles[0].contents),
    }),
  );
  await page.goto('/host');
  const host = page.locator('nav[data-react]');
  await expect(host).toHaveAttribute('data-react', /^18\./);
  await expect(host).toHaveAttribute('data-react-dom', /^18\./);
  const live = page.locator('[data-history-viewport="live"]');
  await completeReplay(page, daemon, 'first');
  await expect(live.getByText('first conversation')).toBeVisible();
  await host.getByText('Show second').click();
  await completeReplay(page, daemon, 'second');
  await expect(live.getByText('second conversation')).toBeVisible();

  const gate = Promise.withResolvers<void>();
  await page.route('**/session/first/load', async (route) => {
    await gate.promise;
    await route.fallback();
  });
  const loading = page.waitForRequest('**/session/first/load');
  scenario.events = [userTextEvent('updated first', { sessionId: 'first' })];
  const preview = page.locator('[data-session-preview]');
  try {
    await host.getByText('Show first').click();
    await loading;
    await expect(preview.getByText('first conversation')).toBeVisible();
    await expect(page.getByTestId('message-list-loading-skeleton')).toHaveCount(
      0,
    );
    await expect(page.getByText('second conversation')).toHaveCount(0);
  } finally {
    gate.resolve();
  }
  await completeReplay(page, daemon, 'first');
  await expect(live.getByText('updated first')).toBeVisible();
  await expect(preview).toHaveCount(0);
});
