/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const IMPORTED_SESSION_ID = 'sess_imported_01';
const BASE_TS = 1789877511051;

interface MockImportServerOptions {
  sessionImportSupported: boolean;
  managedOnly?: boolean;
  language?: string;
  theme?: 'light' | 'dark';
  holdProgress?: boolean;
  failImport?: boolean;
  multipart?: boolean;
}

function makeTranscriptItem(
  itemId: string,
  role: 'user' | 'assistant',
  text: string,
  sequence: number,
) {
  const createdAt = BASE_TS + sequence * 1000;
  return {
    itemId,
    sessionId: IMPORTED_SESSION_ID,
    turnId: 'turn_imported_1',
    type: 'message',
    role,
    status: 'completed',
    content: [
      {
        partId: `${itemId}-part`,
        type: role === 'user' ? 'input_text' : 'output_text',
        text,
        firstSequence: sequence,
        lastSequence: sequence,
      },
    ],
    attributes: {},
    firstSequence: sequence,
    lastSequence: sequence,
    createdAt,
    updatedAt: createdAt,
  };
}

async function setupManagedImportPage(
  page: Page,
  options: MockImportServerOptions,
) {
  const {
    sessionImportSupported,
    managedOnly = false,
    language = 'en',
    theme = 'light',
    holdProgress = false,
    failImport = false,
    multipart = false,
  } = options;

  await installMockDaemon(page, createWebShellDaemonScenario());
  await page.addInitScript(
    ({ lang, selectedTheme }) => {
      localStorage.setItem('qwen-code-web-shell-language', lang);
      localStorage.setItem('qwen-code-web-shell-theme', selectedTheme);
    },
    { lang: language, selectedTheme: theme },
  );

  await page.route('**/?managed=1*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(
        '<head>',
        '<head><meta name="qwen-managed-app" content="true">',
      ),
    });
  });

  await page.route('**/managed/boot', (route) =>
    route.fulfill({
      json: {
        mode: 'managed',
        productScope: 'local:sidebar',
        agentId: 'qwen-code',
        enableWorkspaceBinding: true,
        managedOnly,
        localOpsAvailable: false,
      },
    }),
  );

  await page.route('**/v1/personal-workers/**', (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.route('**/managed/local/ops/status', (route) =>
    route.fulfill({ status: 503 }),
  );

  const workspaces = [
    {
      workspaceId: 'ws-cloud',
      displayName: 'Cloud Repo',
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    },
  ];

  let importedCreated = false;
  let uploadedBytes = 0;
  let uploadedPartCount = 0;
  let startParts: Array<{ partNumber: number; etag: string }> | undefined;
  let pollCount = 0;
  let releaseProgress!: () => void;
  const progressGate = new Promise<void>((resolve) => {
    releaseProgress = resolve;
  });
  let markProgressSeen!: () => void;
  const progressSeen = new Promise<void>((resolve) => {
    markProgressSeen = resolve;
  });

  const importedSessionRecord = () => ({
    sessionId: IMPORTED_SESSION_ID,
    title: 'Imported CLI migration',
    status: 'active',
    agentId: 'qwen-code',
    approvalMode: 'default',
    initialApprovalMode: 'default',
    workspace: { workspaceId: 'ws-cloud', cwdRelative: '.' },
    createdAt: BASE_TS,
    updatedAt: BASE_TS + 2000,
    lastSequence: 2,
    capabilities: { workspaceTurns: true },
  });

  await page.route('**/__mock-oss__/**', async (route) => {
    const payload = route.request().postDataBuffer();
    uploadedBytes += payload?.byteLength ?? 0;
    uploadedPartCount += 1;
    const partParam =
      new URL(route.request().url()).searchParams.get('part') ?? '1';
    return route.fulfill({
      status: 200,
      headers: {
        ETag: `"etag-part-${partParam}"`,
      },
      body: '',
    });
  });

  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const reqUrl = new URL(route.request().url());
    const path = reqUrl.pathname;

    if (path.endsWith('/workspaces/query')) {
      return route.fulfill({
        json: {
          data: workspaces,
          defaultWorkspace: workspaces[0],
          hasMore: false,
          capabilities: {
            workspaceBinding: true,
            workspaceCreation: true,
            workspaceArtifactLibrary: true,
            approvalModeSelection: true,
          },
        },
      });
    }
    if (path.endsWith('/workspaces/get')) {
      return route.fulfill({ json: workspaces[0] });
    }
    if (path.endsWith('/session-options/query')) {
      return route.fulfill({
        json: {
          approvalMode: 'default',
          availableApprovalModes: ['default', 'auto-edit', 'yolo'],
          modelSelectionSupported: true,
          sessionImportSupported,
          models: [
            {
              modelId: 'qwen3-coder-plus',
              label: 'Qwen3 Coder Plus',
              contextWindowSize: 128_000,
            },
          ],
        },
      });
    }
    if (path.endsWith('/sessions/query')) {
      return route.fulfill({
        json: {
          data: importedCreated ? [importedSessionRecord()] : [],
          hasMore: false,
        },
      });
    }
    if (path.endsWith('/sessions/get')) {
      const body = route.request().postDataJSON() as { sessionId?: string };
      if (body.sessionId !== IMPORTED_SESSION_ID) {
        return route.fulfill({
          status: 404,
          json: { error: `Unexpected sessionId: ${body.sessionId}` },
        });
      }
      return route.fulfill({ json: importedSessionRecord() });
    }
    if (path.endsWith('/transcript/query')) {
      const body = route.request().postDataJSON() as { sessionId?: string };
      if (body.sessionId !== IMPORTED_SESSION_ID) {
        return route.fulfill({
          status: 404,
          json: { error: `Unexpected sessionId: ${body.sessionId}` },
        });
      }
      return route.fulfill({
        json: {
          items: [
            makeTranscriptItem(
              'item_u1',
              'user',
              'Migrated question from CLI',
              1,
            ),
            makeTranscriptItem(
              'item_a1',
              'assistant',
              'Imported assistant response with preserved history.',
              2,
            ),
          ],
          events: [],
          coveredSequence: 2,
          lastSequence: 2,
          hasMore: false,
        },
      });
    }
    if (path.endsWith('/events/stream')) {
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    }
    if (path.endsWith('/user-messages/query')) {
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    if (path.endsWith('/session-imports/create')) {
      const body = route.request().postDataJSON() as {
        expectedBytes?: number;
      };
      const expectedBytes = body.expectedBytes ?? 0;
      const partSizeBytes = multipart ? 128 : 16_777_216;
      const partCount = multipart
        ? Math.max(1, Math.ceil(expectedBytes / partSizeBytes))
        : 1;
      const urls = Array.from({ length: partCount }, (_, index) => ({
        partNumber: index + 1,
        url: `${reqUrl.origin}/__mock-oss__/staging/imp_e2e_1?part=${index + 1}`,
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        expiresAt: Date.now() + 900_000,
      }));
      return route.fulfill({
        status: 200,
        json: {
          importId: 'imp_e2e_1',
          state: 'pending',
          phase: 'awaiting_upload',
          upload: {
            mode: multipart ? 'multipart' : 'single_put',
            partSizeBytes,
            partCount,
            urls,
          },
        },
      });
    }
    if (path.endsWith('/session-imports/start')) {
      const body = route.request().postDataJSON() as {
        parts?: Array<{ partNumber: number; etag: string }>;
      };
      startParts = body.parts;
      return route.fulfill({
        status: 202,
        json: {
          importId: 'imp_e2e_1',
          state: 'running',
          phase: 'queued',
          progress: {
            processedBytes: 0,
            totalBytes: uploadedBytes,
            importedTurns: 0,
            totalTurns: 5,
          },
        },
      });
    }
    if (path.endsWith('/session-imports/get')) {
      pollCount += 1;
      if (failImport) {
        return route.fulfill({
          json: {
            importId: 'imp_e2e_1',
            state: 'failed',
            phase: 'indexing',
            failureCode: 'IMPORT_FORMAT_UNSUPPORTED',
            failureMessage: 'Line 1 is missing required ChatRecord fields.',
            diagnostics: [
              {
                line: 1,
                code: 'INVALID_RECORD',
                message: 'Unsupported record format',
              },
            ],
          },
        });
      }
      if (holdProgress && pollCount === 1) {
        markProgressSeen();
        return route.fulfill({
          json: {
            importId: 'imp_e2e_1',
            state: 'running',
            phase: 'ingesting_public',
            progress: {
              processedBytes: uploadedBytes,
              totalBytes: uploadedBytes,
              importedTurns: 3,
              totalTurns: 5,
            },
          },
        });
      }
      if (holdProgress && pollCount === 2) {
        await progressGate;
      }
      importedCreated = true;
      return route.fulfill({
        json: {
          importId: 'imp_e2e_1',
          state: 'succeeded',
          phase: 'completed',
          sessionId: IMPORTED_SESSION_ID,
          progress: {
            processedBytes: uploadedBytes,
            totalBytes: uploadedBytes,
            importedTurns: 5,
            totalTurns: 5,
          },
          report: {
            sourceSessionId: 'local-1',
            activeRecords: 10,
            droppedBranchRecords: 0,
            skippedMalformedLines: 1,
            skippedOversizedLines: 0,
            skippedUnsupportedRecords: 0,
            hotBoundaryKind: 'source_chat_compression',
            hotTurns: 3,
            coldTurns: 2,
            truncatedDisplayItems: 0,
            closedDanglingToolCalls: 0,
            diagnostics: [
              {
                code: 'skipped_malformed_line',
                count: 1,
              },
            ],
          },
        },
      });
    }
    if (path.endsWith('/workspaces/order/query')) {
      return route.fulfill({ json: { workspaceIds: [] } });
    }
    if (path.endsWith('/runtime-nodes/query')) {
      return route.fulfill({ json: { supported: false, data: [] } });
    }
    if (path.endsWith('/deliverables/query')) {
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    }
    if (path.endsWith('/extensions/query')) {
      return route.fulfill({ json: { supported: false, extensions: [] } });
    }
    if (path.endsWith('/worktrees/options')) {
      return route.fulfill({ json: { supported: false } });
    }
    if (path.endsWith('/skills/query')) {
      return route.fulfill({ json: { supported: false, skills: [] } });
    }
    if (path.endsWith('/artifacts/query')) {
      return route.fulfill({ json: { data: [], hasMore: false } });
    }

    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });

  await page.goto(`/?managed=1&lang=${language}&theme=${theme}`);

  return {
    getUploadedBytes: () => uploadedBytes,
    getUploadedPartCount: () => uploadedPartCount,
    getStartParts: () => startParts,
    progressSeen,
    releaseProgress,
  };
}

const SAMPLE_JSONL = [
  JSON.stringify({
    uuid: 'u1',
    parentUuid: null,
    sessionId: 'local-1',
    timestamp: '2026-12-30T10:00:00.000Z',
    type: 'user',
    message: { role: 'user', parts: [{ text: 'Migrated question from CLI' }] },
  }),
  JSON.stringify({
    uuid: 'a1',
    parentUuid: 'u1',
    sessionId: 'local-1',
    timestamp: '2026-12-30T10:00:02.000Z',
    type: 'assistant',
    message: {
      role: 'model',
      parts: [{ text: 'Imported assistant response with preserved history.' }],
    },
  }),
].join('\n');

test('hides JSONL import trigger when backend does not advertise sessionImportSupported @smoke', async ({
  page,
}) => {
  await setupManagedImportPage(page, {
    sessionImportSupported: false,
    managedOnly: true,
  });
  await expect(
    page
      .getByTestId('shared-editor')
      .or(page.locator('form, [role="textbox"]').first()),
  ).toBeVisible();
  await expect(page.getByTestId('managed-import-jsonl-trigger')).toHaveCount(0);
});

test.describe('desktop light end-to-end JSONL import', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('uploads JSONL, shows progress & ImportReport, and opens the imported session @smoke', async ({
    page,
  }, testInfo) => {
    const server = await setupManagedImportPage(page, {
      sessionImportSupported: true,
      managedOnly: false,
      language: 'en',
      theme: 'light',
      holdProgress: true,
    });

    const trigger = page.getByTestId('managed-import-jsonl-trigger');
    await expect(trigger).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('import-desktop-light-entry.png'),
      animations: 'disabled',
    });

    await trigger.click();
    const dialog = page.getByTestId('import-jsonl-session-dialog');
    await expect(dialog).toBeVisible();

    await page.getByTestId('import-jsonl-file-input').setInputFiles({
      name: 'migrated-history.jsonl',
      mimeType: 'application/x-ndjson',
      buffer: Buffer.from(SAMPLE_JSONL, 'utf-8'),
    });
    await page
      .getByTestId('import-jsonl-title-input')
      .fill('Imported CLI migration');

    await page.screenshot({
      path: testInfo.outputPath('import-desktop-light-dialog-idle.png'),
      animations: 'disabled',
    });

    await page.getByTestId('import-jsonl-submit').click();
    await server.progressSeen;
    await expect(page.getByTestId('import-jsonl-progress')).toBeVisible();
    await expect(dialog.getByRole('progressbar')).toBeVisible();
    await expect(dialog.getByText('3 / 5 turns')).toBeVisible();

    await page.screenshot({
      path: testInfo.outputPath('import-desktop-light-dialog-progress.png'),
      animations: 'disabled',
    });

    server.releaseProgress();

    await expect(page.getByTestId('import-jsonl-succeeded')).toBeVisible();
    await expect(dialog.getByText('Session imported')).toBeVisible();
    await expect(
      dialog.getByText(/Compaction split \(3 active \/ 2 archived turns\)/),
    ).toBeVisible();
    await expect(dialog.getByText('Skipped records')).toBeVisible();
    expect(server.getUploadedBytes()).toBe(Buffer.byteLength(SAMPLE_JSONL));

    await dialog.getByRole('button', { name: /Import notes \(1\)/ }).click();
    await expect(dialog.getByText('skipped_malformed_line')).toBeVisible();
    await expect(dialog.getByText('×1')).toBeVisible();

    await page.screenshot({
      path: testInfo.outputPath('import-desktop-light-dialog-succeeded.png'),
      animations: 'disabled',
    });

    await page.getByTestId('import-jsonl-open-session').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Migrated question from CLI')).toBeVisible();
    await expect(
      page.getByText('Imported assistant response with preserved history.'),
    ).toBeVisible();

    await page.screenshot({
      path: testInfo.outputPath('import-desktop-light-opened-session.png'),
      animations: 'disabled',
    });
  });
});

test.describe('desktop dark Chinese error & retry', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('renders localized Chinese copy in dark theme and recovers cleanly from failure @smoke', async ({
    page,
  }, testInfo) => {
    await setupManagedImportPage(page, {
      sessionImportSupported: true,
      managedOnly: true,
      language: 'zh-CN',
      theme: 'dark',
      failImport: true,
    });

    const trigger = page.getByTestId('managed-import-jsonl-trigger');
    await expect(trigger).toBeVisible();
    await trigger.click();

    const dialog = page.getByTestId('import-jsonl-session-dialog');
    await expect(dialog).toBeVisible();
    await page.getByTestId('import-jsonl-file-input').setInputFiles({
      name: 'broken-session.jsonl',
      mimeType: 'application/x-ndjson',
      buffer: Buffer.from('{"invalid":true}\n', 'utf-8'),
    });

    await page.screenshot({
      path: testInfo.outputPath('import-desktop-dark-zh-dialog-idle.png'),
      animations: 'disabled',
    });

    await page.getByTestId('import-jsonl-submit').click();
    await expect(page.getByTestId('import-jsonl-failed')).toBeVisible();
    await dialog.getByRole('button', { name: /导入诊断说明（1）/ }).click();
    await expect(dialog.getByText('INVALID_RECORD')).toBeVisible();

    await page.screenshot({
      path: testInfo.outputPath('import-desktop-dark-zh-dialog-failed.png'),
      animations: 'disabled',
    });

    await page.getByTestId('import-jsonl-retry').click();
    await expect(page.getByTestId('import-jsonl-submit')).toBeVisible();
  });
});

test.describe('mobile 390px touch JSONL import', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 820 } });

  test('fits 390px viewport cleanly and uploads chunked multipart parts with ETags @smoke', async ({
    page,
  }, testInfo) => {
    const server = await setupManagedImportPage(page, {
      sessionImportSupported: true,
      managedOnly: false,
      language: 'en',
      theme: 'light',
      multipart: true,
    });

    const trigger = page.getByTestId('managed-import-jsonl-trigger');
    await expect(trigger).toBeVisible();
    const triggerBox = await trigger.boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(390);

    await page.screenshot({
      path: testInfo.outputPath('import-mobile-entry.png'),
      animations: 'disabled',
    });

    await trigger.tap();
    const dialog = page.getByTestId('import-jsonl-session-dialog');
    await expect(dialog).toBeVisible();

    await page.getByTestId('import-jsonl-file-input').setInputFiles({
      name: 'very-long-mobile-exported-session-filename-2026-12-31.jsonl',
      mimeType: 'application/x-ndjson',
      buffer: Buffer.from(SAMPLE_JSONL, 'utf-8'),
    });

    const dialogOverflow = await dialog.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(dialogOverflow).toBeLessThanOrEqual(0);

    await page.screenshot({
      path: testInfo.outputPath('import-mobile-dialog-idle.png'),
      animations: 'disabled',
    });

    await page.getByTestId('import-jsonl-submit').tap();
    await expect(page.getByTestId('import-jsonl-succeeded')).toBeVisible();

    expect(server.getUploadedBytes()).toBe(Buffer.byteLength(SAMPLE_JSONL));
    expect(server.getUploadedPartCount()).toBe(4);
    expect(server.getStartParts()).toEqual([
      { partNumber: 1, etag: '"etag-part-1"' },
      { partNumber: 2, etag: '"etag-part-2"' },
      { partNumber: 3, etag: '"etag-part-3"' },
      { partNumber: 4, etag: '"etag-part-4"' },
    ]);

    await page.screenshot({
      path: testInfo.outputPath('import-mobile-dialog-succeeded.png'),
      animations: 'disabled',
    });
  });
});
