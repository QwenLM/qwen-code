// @vitest-environment jsdom

import { expect, it } from 'vitest';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import { flush, renderApp } from './test/app-fixture';

it.each([undefined, false, true])(
  'forwards the deployment upgrade setting (%s) from the mixed shell to the managed page',
  async (enableDeploymentUpgrade) => {
    window.history.replaceState(null, '', '/?managed=1');
    const { container } = renderApp({
      managedAgentProvider: createJavaManagedAgentProvider({ baseUrl: '' }),
      enableDeploymentUpgrade,
    });
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-enable-upgrade'),
    ).toBe(String(enableDeploymentUpgrade));
  },
);
