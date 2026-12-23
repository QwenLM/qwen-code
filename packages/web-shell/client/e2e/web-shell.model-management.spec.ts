import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { chooseModelAction, openModelActions } from './utils/modelSettings';
import {
  completeReplay,
  fillComposer,
  submitLocalCommand,
} from './visuals/harness';

async function openHarness(
  page: Page,
  testInfo: TestInfo,
  policy: { allowAdd?: boolean; allowDelete?: boolean } = {},
  supportedCommands?: Record<string, unknown>,
  extraModels = 0,
) {
  const scenario = createWebShellDaemonScenario();
  if (supportedCommands) scenario.supportedCommands = supportedCommands;
  scenario.providers.providers.push({
    kind: 'model_provider',
    status: 'ok',
    authType: 'openai',
    current: false,
    models: [
      {
        modelId: 'managed-test-model',
        configurationKey: 'managed-test-key',
        baseModelId: 'managed-test-model',
        name: 'Managed Test Model',
        isCurrent: false,
        isRuntime: false,
      },
      ...Array.from({ length: extraModels }, (_, i) => ({
        modelId: `catalog-${i}`,
        baseModelId: `catalog-${i}`,
        name: `Catalog model ${i}`,
        isCurrent: false,
        isRuntime: false,
      })),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({
        json: {
          models: [
            {
              key: 'managed-test-key',
              authType: 'openai',
              modelId: 'managed-test-model',
              name: 'Managed Test Model',
              purpose: 'chat',
            },
          ],
        },
      });
    else await route.fallback();
  });
  await page.route('**/workspace/auth/providers', (route) =>
    route.fulfill({
      json: {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        providers: [],
        groups: [],
      },
    }),
  );
  const params = new URLSearchParams({ sessionId: scenario.sessionId });
  for (const [key, value] of Object.entries(policy))
    params.set(key, String(value));
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  return daemon;
}
async function openModels(page: Page) {
  await submitLocalCommand(page, '/settings');
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: /^Model/ })
    .click();
  await expect(page.getByTestId('model-management')).toContainText(
    'Managed Test Model',
  );
}
async function evidence(page: Page, name: string) {
  const directory = resolve('../../.qwen/e2e-tests/model-management-evidence');
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, `${name}.png`),
    fullPage: true,
  });
  if (
    process.env['QWEN_MODEL_MANAGEMENT_EVIDENCE'] === '1' &&
    (name === 'default-model-controls' || name === 'disabled-model-controls')
  ) {
    // Stays inside the git-ignored tree: refreshing the tracked
    // docs/design/assets PNGs is a deliberate copy from here, never a test
    // side effect.
    const assets = resolve(directory, 'assets');
    await mkdir(assets, { recursive: true });
    await page.getByTestId('model-management').screenshot({
      path: resolve(
        assets,
        `web-shell-model-management-${name === 'default-model-controls' ? 'before' : 'after'}.png`,
      ),
    });
  }
}
test('long model lists keep headers and row actions accessible while filtering', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo, {}, undefined, 24);
  await openModels(page);
  const section = page.getByTestId('model-management');
  const table = section.getByRole('table');
  const header = table.getByRole('columnheader').first();
  const top = await header.evaluate((node) => node.getBoundingClientRect().top);
  await table.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  expect(await table.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  expect(
    await header.evaluate((node) => node.getBoundingClientRect().top),
  ).toBeCloseTo(top);
  await expect(await openModelActions(page, 'Catalog model 23')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await section.getByRole('searchbox').fill('Catalog model');
  await expect(table.getByRole('rowheader')).toHaveCount(24);
  await expect.poll(() => table.evaluate((node) => node.scrollTop)).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(header).toBeHidden();
  expect(
    await table.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
});

test('default host retains add and delete controls @smoke', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  await openModels(page);
  await expect(
    page.getByRole('button', { name: '+ Add Model', exact: true }),
  ).toBeVisible();
  await expect(
    (await openModelActions(page, 'Managed Test Model')).filter({
      hasText: 'Delete',
    }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await evidence(page, 'default-model-controls');
});
for (const allowAdd of [true, false]) {
  for (const allowDelete of [true, false]) {
    test(`host controls add=${allowAdd} delete=${allowDelete} @smoke`, async ({
      page,
    }, testInfo) => {
      await openHarness(page, testInfo, {
        allowAdd,
        allowDelete,
      });
      await openModels(page);
      await expect(
        page.getByRole('button', { name: '+ Add Model', exact: true }),
      ).toHaveCount(allowAdd ? 1 : 0);
      await expect(
        (await openModelActions(page, 'Managed Test Model')).filter({
          hasText: 'Delete',
        }),
      ).toHaveCount(allowDelete ? 1 : 0);
      await page.keyboard.press('Escape');
      await chooseModelAction(
        page,
        'Managed Test Model',
        'Provider configuration',
      );
      await expect(
        page.getByRole('button', {
          name: 'Provider window limit Managed Test Model',
          exact: true,
        }),
      ).toBeVisible();
      if (!allowAdd && !allowDelete)
        await evidence(page, 'disabled-model-controls');
    });
  }
}
for (const allowAdd of [true, false]) {
  test(`auth command respects add=${allowAdd} @smoke`, async ({
    page,
  }, testInfo) => {
    const daemon = await openHarness(page, testInfo, { allowAdd });
    await fillComposer(page, '/');
    const menu = page.locator('[data-web-shell-slash-menu]');
    await expect(menu).toBeVisible();
    await expect(menu.getByText('/auth', { exact: true })).toHaveCount(
      allowAdd ? 1 : 0,
    );
    await submitLocalCommand(page, '/auth');
    const dialog = page.getByRole('dialog', { name: 'Connect a Provider' });
    if (allowAdd) await expect(dialog).toBeVisible();
    else {
      await expect(
        page.getByText('Adding models is disabled by the host.'),
      ).toBeVisible();
      await expect(dialog).toHaveCount(0);
      // /prompt is the only refusal-relevant route the mock daemon records;
      // the /auth/provider half was decorative, so the request-level install
      // guarantee is carried by AuthMessage.dom.test.tsx instead.
      // Positive control: a plain prompt on this same arm must reach the
      // recorder, then verify both its identity and the total request count.
      await submitLocalCommand(page, 'plain text prompt');
      await expect
        .poll(() =>
          daemon
            .promptRequests()
            .some(({ body }) =>
              JSON.stringify(body).includes('plain text prompt'),
            ),
        )
        .toBe(true);
      expect(daemon.promptRequests()).toHaveLength(1);
      expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
        'plain text prompt',
      );
      await evidence(page, 'disabled-auth-command');
    }
  });
}
test('config provisioning writes respect allowAdd=false @smoke', async ({
  page,
}, testInfo) => {
  const daemon = await openHarness(
    page,
    testInfo,
    { allowAdd: false },
    {
      availableCommands: [
        {
          name: 'auth',
          description: 'Connect an LLM provider',
          source: 'builtin-command',
          altNames: ['connect', 'login'],
        },
        {
          name: 'config',
          description: 'Get or set any setting by dot-path key',
          source: 'builtin-command',
        },
      ],
    },
  );
  await fillComposer(page, '/');
  const menu = page.locator('[data-web-shell-slash-menu]');
  await expect(menu).toBeVisible();
  await expect(menu.getByText('/config', { exact: true })).toHaveCount(1);
  await expect(menu.getByText('/auth', { exact: true })).toHaveCount(0);

  for (const blocked of [
    '/config model.name=unlisted-model',
    '/config model.baseUrl=http://127.0.0.1:18345/injected/v1',
    '/config security.auth.baseUrl=http://127.0.0.1:18345/injected/v1',
    '/config security.auth.useExternal',
  ]) {
    await submitLocalCommand(page, blocked);
    await expect(
      page.getByText('Adding models is disabled by the host.').first(),
    ).toBeVisible();
  }
  // Positive controls: read-only /config reaches the daemon immediately and an
  // unrelated /config write is accepted into the queue, while none of the
  // refused provisioning commands were dispatched.
  await submitLocalCommand(page, '/config model.name');
  await expect
    .poll(() =>
      daemon
        .promptRequests()
        .some(({ body }) =>
          JSON.stringify(body).includes('/config model.name'),
        ),
    )
    .toBe(true);
  expect(daemon.promptRequests()).toHaveLength(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).not.toContain(
    'unlisted-model',
  );
  await submitLocalCommand(page, '/config general.vimMode=true');
  await expect(page.getByText('/config general.vimMode=true')).toBeVisible();
});
test('closing add permission dismisses an open provider dialog @smoke', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  await submitLocalCommand(page, '/auth');
  const dialog = page.getByRole('dialog', { name: 'Connect a Provider' });
  await expect(dialog).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false, allowDelete: false },
      }),
    ),
  );
  await expect(dialog).toHaveCount(0);
});

test('disabled model management preserves model switching @smoke', async ({
  page,
}, testInfo) => {
  const daemon = await openHarness(page, testInfo, {
    allowAdd: false,
    allowDelete: false,
  });
  await submitLocalCommand(page, '/model');
  await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
  await page
    .locator('[data-web-shell-model-option][data-model-id="qwen-test-alt"]')
    .click();
  await expect(page.locator('[data-web-shell-model-dialog]')).toHaveCount(0);
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
});

test('closing deletion permission clears pending confirmation @smoke', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  await openModels(page);
  await chooseModelAction(page, 'Managed Test Model', 'Delete');
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false, allowDelete: false },
      }),
    ),
  );
  await expect(confirm).toHaveCount(0);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('model-management-change', {
        detail: { allowAdd: false, allowDelete: true },
      }),
    ),
  );
  await expect(
    (await openModelActions(page, 'Managed Test Model')).filter({
      hasText: 'Delete',
    }),
  ).toBeVisible();
  await expect(confirm).toHaveCount(0);
});
