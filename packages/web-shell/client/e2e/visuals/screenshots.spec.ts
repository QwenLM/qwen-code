/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { devices, expect, test, type Page } from '@playwright/test';
import { plugin as githubChannelPlugin } from '@qwen-code/channel-github';
import type {
  DaemonEvent,
  DaemonSessionSummary,
  DaemonSessionContextUsageStatus,
  DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  permissionRequestEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
  type WebShellDaemonScenario,
} from '../utils/mockDaemon';
import { openModelActions } from '../utils/modelSettings';
import {
  captureScreenshot,
  completeReplay,
  FIXED_CAPTURE_TIME,
  fillComposer,
  freezeWallClock,
  gotoNewSession,
  gotoSession,
  gotoSettingsHarness,
  installScenario,
  resolveBaseURL,
  submitLocalCommand,
  VISUAL_VIEWPORT,
  type VisualTheme,
} from './harness';

const THEMES: readonly VisualTheme[] = ['dark', 'light'];

// The action-template editor captures use the plugin's own descriptor so the
// screenshots show the production key vocabulary, not a hand-pruned fixture.
const githubManagement = githubChannelPlugin.management;
if (!githubManagement) {
  throw new Error('@qwen-code/channel-github declares no management metadata.');
}

test.use({ viewport: { ...VISUAL_VIEWPORT } });

/** Fixed so the subagent prompt ids below can name it before it is built. */
const TRAJECTORY_SESSION_ID = 'web-shell-trajectory-session';

function trajectoryUpdate(update: Record<string, unknown>): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: update,
  } as unknown as DaemonEvent;
}

function trajectoryRecordMeta(recordId: string): Record<string, unknown> {
  return {
    qwenTranscript: { sourceRecordIds: [recordId], segmentId: `${recordId}:0` },
    'qwen.session.recordId': recordId,
  };
}

/**
 * A transcript page in the shape paged replay produces, covering what the
 * table has to say something about: a request that failed and was retried, a
 * tool with its own duration, and a delegated round rolled up onto the call
 * that spawned it.
 */
function trajectoryTranscriptEvents(sessionId: string): DaemonEvent[] {
  const agentCallId = 'call_delegate01';
  const subagentId = `general-purpose-${agentCallId}`;
  // Recorded start times, in ms from the first request. The second turn opens
  // over a minute later, which the overview cuts out of its axis.
  const at = (offset: number) => 1_760_000_000_000 + offset;
  return [
    trajectoryUpdate({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Audit the config loader and fix it.' },
      _meta: trajectoryRecordMeta('rec-1-user'),
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 1840,
          startedAt: at(0),
          status: 'error',
          model: 'qwen3.8-max',
        },
        'qwen.session.recordId': 'rec-1-failed',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 7823,
          startedAt: at(2100),
          ttftMs: 3908,
          status: 'ok',
          model: 'qwen3.8-max',
        },
        'qwen.session.recordId': 'rec-1-timing',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Reading the loader before changing anything.',
      },
      _meta: {
        usage: { inputTokens: 21_309, outputTokens: 252, totalTokens: 21_561 },
        ...trajectoryRecordMeta('rec-1-answer'),
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_read01',
      status: 'in_progress',
      title: 'ReadFile: config.ts',
      kind: 'read',
      _meta: { toolName: 'read_file', ...trajectoryRecordMeta('rec-1-call') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 16,
          startedAt: at(9923),
          callId: 'call_read01',
          toolName: 'read_file',
          toolStatus: 'success',
        },
        'qwen.session.recordId': 'rec-1-tooltiming',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_read01',
      status: 'completed',
      _meta: { toolName: 'read_file', ...trajectoryRecordMeta('rec-1-result') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: agentCallId,
      status: 'in_progress',
      title: 'Agent: map the call sites',
      kind: 'think',
      _meta: { toolName: 'agent', ...trajectoryRecordMeta('rec-1-agentcall') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 4879,
          startedAt: at(9960),
          ttftMs: 1102,
          status: 'ok',
          model: 'qwen3.8-max',
          subagentId,
          promptId: `${sessionId}#${subagentId}#0`,
        },
        'qwen.session.recordId': 'rec-1-subreq',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 31,
          startedAt: at(14839),
          callId: 'call_subglob01',
          toolName: 'glob',
          toolStatus: 'success',
          promptId: `${sessionId}#${subagentId}#0`,
        },
        'qwen.session.recordId': 'rec-1-subtool',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          durationMs: 5101,
          startedAt: at(9939),
          callId: agentCallId,
          toolName: 'agent',
          toolStatus: 'success',
        },
        'qwen.session.recordId': 'rec-1-agenttiming',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: agentCallId,
      status: 'completed',
      _meta: { toolName: 'agent', ...trajectoryRecordMeta('rec-1-agentdone') },
    }),
    trajectoryUpdate({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Now run the tests.' },
      _meta: trajectoryRecordMeta('rec-2-user'),
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'request',
          durationMs: 3972,
          startedAt: at(75_000),
          ttftMs: 1030,
          status: 'ok',
          model: 'qwen3.8-max',
        },
        'qwen.session.recordId': 'rec-2-timing',
      },
    }),
    trajectoryUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Tests pass.' },
      _meta: {
        usage: { inputTokens: 12_307, outputTokens: 214, totalTokens: 12_521 },
        ...trajectoryRecordMeta('rec-2-answer'),
      },
    }),
  ];
}

function createTerminalTurnErrorScenario(sessionId: string) {
  return createWebShellDaemonScenario({
    sessionId,
    events: [
      userTextEvent('Summarize the current workspace.', { id: 1 }),
      {
        id: 2,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId,
          message:
            'The model provider closed the response stream before the answer finished. Retry the request or copy these details when reporting the failure.',
          promptId: 'prompt-turn-error-visual',
        },
      },
    ],
  });
}

function createTerminalGoalStatusEvent(
  status: 'blocked' | 'usage_limited',
  objective: string,
  lastReason: string,
): DaemonEvent {
  return {
    id: 2,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          goalState: {
            v: 2,
            activity: 'idle',
            goal: {
              goalId: `goal-visual-${status.replace('_', '-')}`,
              revision: 2,
              objective,
              status,
              ...(status === 'usage_limited'
                ? { limitKind: 'token_budget' }
                : {}),
              evidenceCursor: { recordId: 'goal-visual-record' },
              turnCount: 4,
              activeTimeMs: 5000,
              tokensUsed: 1000,
              createdAt: 1234,
              updatedAt: 2345,
              lastReason,
            },
          },
          goalStatus: {
            kind: 'aborted',
            condition: objective,
            iterations: 4,
            durationMs: 5000,
            lastReason,
          },
        },
      },
    },
  };
}

/**
 * The settings panel's host-driven exclusions only exist when the host passes
 * the `settings` prop, which the standalone entry never does — so these
 * scenarios render the shell through the settings harness page, which maps
 * `?exclude=` onto that prop.
 */
function createSettingsPanelScenario(
  theme: VisualTheme,
): WebShellDaemonScenario {
  const descriptors: DaemonSettingDescriptor[] = [
    {
      key: 'general.enableAutoUpdate',
      type: 'boolean',
      label: 'Auto-update',
      category: 'General',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    },
    {
      key: 'general.showSessionRecap',
      type: 'boolean',
      label: 'Session Recap',
      category: 'General',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    },
    {
      key: 'ui.theme',
      type: 'enum',
      label: 'Theme',
      category: 'UI',
      requiresRestart: false,
      default: 'Qwen Dark',
      options: [
        { value: 'Qwen Dark', label: 'Qwen Dark' },
        { value: 'Qwen Light', label: 'Qwen Light' },
      ],
      values: {
        effective: theme === 'light' ? 'Qwen Light' : 'Qwen Dark',
      },
    },
    {
      key: 'output.showTimestamps',
      type: 'boolean',
      label: 'Show Timestamps',
      // The real schema files this under General; the panel must render the
      // category set a daemon actually serves.
      category: 'General',
      requiresRestart: false,
      default: false,
      values: { effective: false },
    },
    {
      key: 'tools.webSearch.enabled',
      type: 'boolean',
      label: 'Web Search',
      category: 'Tools',
      requiresRestart: false,
      default: true,
      values: { effective: true },
    },
    {
      key: 'fastModel',
      type: 'string',
      label: 'Fast Model',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: '' },
    },
    {
      key: 'modelFallbacks',
      type: 'string',
      label: 'Model Fallbacks',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: '' },
    },
  ];
  return createWebShellDaemonScenario({
    settings: { settings: descriptors },
  });
}

async function openSettingsPanel(page: Page): Promise<void> {
  await submitLocalCommand(page, '/settings');
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await expect(nav).toBeVisible();
  // Rows render only for the active category, and which category is active
  // follows the fixture's descriptor order — gate on a descriptor-derived nav
  // button instead, which renders for every group. Only a General descriptor
  // creates one, so this still cannot resolve before the settings fetch lands.
  await expect(nav.getByRole('button', { name: /^General/ })).toBeVisible();
}

for (const theme of THEMES) {
  test.describe(`web-shell screenshots (${theme})`, () => {
    test('simple mobile composer', async ({ browser }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const context = await browser.newContext({
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        baseURL,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        const scenario = createWebShellDaemonScenario({
          voice: { enabled: true },
        });
        scenario.capabilities.features.push('voice_transcribe');
        const daemon = await installScenario(page, scenario, baseURL);
        await freezeWallClock(page);
        const params = new URLSearchParams({
          composerVariant: 'simple',
          tags: 'false',
          theme,
          sessionId: scenario.sessionId,
        });
        await page.goto(
          `/e2e/composer-layout-harness.html?${params.toString()}`,
        );
        const root = page
          .locator('[data-web-shell-root]:not([data-web-shell-gate])')
          .last();
        await expect(root).toBeVisible();
        expect(
          (await root.getAttribute('class'))?.split(/\s+/).includes('dark'),
        ).toBe(theme === 'dark');
        await completeReplay(page, daemon, scenario.sessionId);
        const composer = page.locator('[data-web-shell-composer]');
        const microphone = composer.getByRole('button', {
          name: 'Start voice dictation',
          exact: true,
        });
        const send = composer.locator('[data-web-shell-composer-submit]');
        await expect(microphone).toBeVisible();
        await expect(send).toBeHidden();
        await composer
          .locator('textarea[data-web-shell-composer-editor]')
          .fill('Review the simple composer.\nKeep this working draft.');
        await composer.locator('[data-web-shell-composer-expand]').tap();
        await expect(microphone).toBeVisible();
        await composer.locator('[data-web-shell-composer-collapse]').tap();
        await expect(composer).toHaveAttribute(
          'data-web-shell-composer-variant',
          'simple',
        );
        await expect(microphone).toBeHidden();
        await expect(send).toBeVisible();
        await captureScreenshot(page, `simple-composer-${theme}`);
      } finally {
        await context.close();
      }
    });

    test('mobile composer controls', async ({ browser }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const context = await browser.newContext({
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        baseURL,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        const scenario = createWebShellDaemonScenario();
        const daemon = await installScenario(page, scenario, baseURL);
        await gotoSession(page, scenario, daemon, theme);
        const textarea = page.locator(
          'textarea[data-web-shell-composer-editor]',
        );
        await textarea.fill(
          'Review the mobile layout\nKeep this working draft.',
        );
        await captureScreenshot(page, `mobile-composer-${theme}`);
        await page
          .getByRole('button', { name: 'Add to message', exact: true })
          .tap();
        await expect(
          page.getByText('Reference file', { exact: true }),
        ).toBeVisible();
        await captureScreenshot(page, `mobile-composer-add-${theme}`);
      } finally {
        await context.close();
      }
    });

    test('context usage', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        supportedCommands: {
          availableCommands: [
            {
              name: 'compress',
              description: 'Compress context',
              input: null,
              _meta: { source: 'builtin-command' },
            },
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) =>
        route.fulfill({
          json: {
            v: 1,
            sessionId: scenario.sessionId,
            workspaceCwd: scenario.workspaceCwd,
            formattedText: '',
            usage: {
              modelName: 'Qwen Test',
              totalTokens: 60_000,
              contextWindowSize: 100_000,
              breakdown: {
                systemPrompt: 10_000,
                builtinTools: 10_000,
                mcpTools: 5_000,
                memoryFiles: 5_000,
                skills: 10_000,
                messages: 20_000,
                freeSpace: 30_000,
                autocompactBuffer: 10_000,
              },
              builtinTools: [{ name: 'read_file', tokens: 10_000 }],
              mcpTools: [{ name: 'mcp__github__create_issue', tokens: 5_000 }],
              memoryFiles: [{ path: '/workspace/QWEN.md', tokens: 5_000 }],
              skills: [
                {
                  name: 'review',
                  tokens: 5_000,
                  loaded: true,
                  bodyTokens: 5_000,
                },
              ],
              showDetails: true,
            },
          } satisfies DaemonSessionContextUsageStatus,
        }),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page
        .getByRole('button', { name: 'Context Usage', exact: true })
        .click();
      const panel = page.locator('[class*="panel"][aria-busy]');
      await expect(panel).toContainText('Until auto-compression 30.0k');
      await expect(panel.getByText('Messages', { exact: true })).toBeVisible();
      await expect(
        panel.getByRole('button', { name: 'Compress context', exact: true }),
      ).toBeEnabled();
      await captureScreenshot(page, `context-usage-${theme}`);
    });

    test('context instruction file preview', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: '/workspace',
        workspaceFiles: {
          '/workspace/AGENTS.md':
            '# AGENTS.md\n\n## Working Principles\n\n- Simplicity first: minimum code that solves the problem.\n- No abstractions for single-use code.\n',
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) =>
        route.fulfill({
          json: {
            v: 1,
            sessionId: scenario.sessionId,
            workspaceCwd: scenario.workspaceCwd,
            formattedText: '',
            usage: {
              modelName: 'Qwen Test',
              totalTokens: 60_000,
              contextWindowSize: 100_000,
              breakdown: {
                systemPrompt: 10_000,
                builtinTools: 10_000,
                mcpTools: 0,
                instructionFiles: 5_000,
                memoryFiles: 1_000,
                skills: 10_000,
                messages: 24_000,
                freeSpace: 30_000,
                autocompactBuffer: 10_000,
              },
              builtinTools: [],
              mcpTools: [],
              instructionFiles: [
                {
                  path: 'AGENTS.md',
                  tokens: 5_000,
                  absolutePath: '/workspace/AGENTS.md',
                },
              ],
              memoryFiles: [{ path: 'auto memory', tokens: 1_000 }],
              skills: [],
              showDetails: true,
            },
          } satisfies DaemonSessionContextUsageStatus,
        }),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page
        .getByRole('button', { name: 'Context Usage', exact: true })
        .click();
      const panel = page.locator('[class*="panel"][aria-busy]');
      await expect(panel).toContainText('Until auto-compression 30.0k');
      await expect(panel.getByText('Messages', { exact: true })).toBeVisible();
      await panel
        .locator('summary')
        .filter({ hasText: 'Instruction files' })
        .click();
      await expect(
        panel.getByRole('button', { name: 'AGENTS.md', exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, `context-instruction-files-panel-${theme}`);
      await panel
        .getByRole('button', { name: 'AGENTS.md', exact: true })
        .click();
      await expect(
        page.getByText('Simplicity', { exact: false }).first(),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `context-instruction-file-preview-${theme}`,
      );
    });

    test('trajectory', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        transcriptPage: {
          events: trajectoryTranscriptEvents(TRAJECTORY_SESSION_ID),
        },
        sessionId: TRAJECTORY_SESSION_ID,
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'Toggle right panel' }).click();
      await page.getByTestId('right-panel-open-trajectory').click();
      const rows = page.getByTestId('trajectory-rows');
      await expect(rows).toBeVisible();
      await expect(
        page.locator('[data-testid="trajectory-row-request"]').first(),
      ).toContainText('qwen3.8-max');
      // The failed request and its retry, the read, the delegation, the
      // subagent's own request and the second turn. The subagent's glob has
      // no row in the window, so it has nowhere to be drawn.
      await expect(page.getByTestId('trajectory-span')).toHaveCount(6);
      await captureScreenshot(page, `trajectory-${theme}`);

      // The same run with a stretch of it selected on the overview.
      const plot = await page.getByTestId('trajectory-plot').boundingBox();
      expect(plot).not.toBeNull();
      const y = plot!.y + 10;
      await page.mouse.move(plot!.x + plot!.width * 0.3, y);
      await page.mouse.down();
      await page.mouse.move(plot!.x + plot!.width * 0.7, y, { steps: 8 });
      await page.mouse.up();
      await expect(page.getByTestId('trajectory-range')).toBeVisible();
      await expect(page.getByTestId('trajectory-range-status')).toBeVisible();
      await captureScreenshot(page, `trajectory-range-${theme}`);

      // Zoomed in on the middle of the run, the selection still drawn.
      await page.mouse.move(plot!.x + plot!.width * 0.5, y);
      await page.mouse.wheel(0, -900);
      await expect(page.getByTestId('trajectory-domain')).toHaveAttribute(
        'data-zoomed',
        'true',
      );
      await captureScreenshot(page, `trajectory-zoom-${theme}`);

      // The whole run again, over real time: the wait before the retry and
      // the pause between turns stay on the axis. Switching drops the zoom
      // and the selection, which belong to the other axis.
      const clock = page.getByTestId('trajectory-mode-clock');
      await clock.click();
      await expect(clock).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('trajectory-domain')).not.toHaveAttribute(
        'data-zoomed',
      );
      await captureScreenshot(page, `trajectory-clock-${theme}`);
    });

    test('session overview', async ({ page }, testInfo) => {
      const workspaceCwd = '/workspace/session-overview';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessions: [
          {
            displayName: 'Review release approval',
            isWaitingForPermission: true,
          },
          {
            displayName: 'Choose the export format',
            isWaitingForUserQuestion: true,
          },
          { displayName: 'Run the browser tests', hasActivePrompt: true },
          { displayName: 'Update session documentation' },
        ].map((session, index) => ({
          ...session,
          sessionId: `overview-${index}`,
          workspaceCwd,
          updatedAt: '2026-07-01T12:00:00.000Z',
          branch: {
            name:
              index === 0
                ? 'feature/session-overview-with-complete-metadata-in-constrained-viewports'
                : 'feature/session-overview',
            baseBranch: 'main',
          },
        })),
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page
        .getByRole('button', { name: 'Session Overview', exact: true })
        .click();
      await expect(
        page.locator('[data-web-shell-session-panel]'),
      ).toContainText('Review release approval');
      await captureScreenshot(page, `session-overview-${theme}`);
      await page
        .getByRole('button', {
          name: 'Details for Review release approval',
          exact: true,
        })
        .click();
      await expect(
        page.getByRole('dialog', {
          name: 'Review release approval',
          exact: true,
        }),
      ).toBeVisible();
      await captureScreenshot(page, `session-overview-details-${theme}`);
    });

    test('sidebar continuation badge', async ({ page }, testInfo) => {
      const workspaceCwd = '/workspace/continuation-badge';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessions: [
          {
            sessionId: 'cut-off',
            displayName: 'Refactor the config loader',
            needsContinuation: true,
          },
          {
            sessionId: 'running',
            displayName: 'Run the browser tests',
            hasActivePrompt: true,
          },
          { sessionId: 'clean', displayName: 'Update session documentation' },
        ].map((session) => ({
          ...session,
          workspaceCwd,
          updatedAt: '2026-07-01T12:00:00.000Z',
        })),
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      const badge = page
        .locator(`[data-sidebar-workspace="${workspaceCwd}"]`)
        .locator('[data-web-shell-session-continuation]');
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText('Continue');
      await captureScreenshot(page, `sidebar-continuation-badge-${theme}`);
    });

    test('session overview bulk delete batches at the route limit', async ({
      page,
    }, testInfo) => {
      const workspaceCwd = '/workspace/session-overview-bulk-delete';
      // The mock catalog deliberately exceeds the real daemon's 100-row page cap.
      const sessions = Array.from({ length: 101 }, (_, index) => ({
        sessionId: `bulk-delete-${index}`,
        displayName: `Bulk delete fixture ${index}`,
        workspaceCwd,
        clientCount: 0,
        hasActivePrompt: false,
        updatedAt: '2026-07-01T12:00:00.000Z',
      }));
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessions: [
          ...sessions,
          {
            sessionId: 'web-shell-e2e-session',
            displayName: 'Current session to keep',
            workspaceCwd,
            clientCount: 1,
            hasActivePrompt: true,
          },
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      const batches: string[][] = [];
      const browserErrors: string[] = [];
      page.on('pageerror', (error) => browserErrors.push(error.message));
      page.on('console', (message) => {
        if (['error', 'warning'].includes(message.type())) {
          browserErrors.push(message.text());
        }
      });
      await page.route('**/workspace/models', (route) =>
        route.fulfill({ json: { models: [] } }),
      );
      // Only the full-detail request needs this fixture. A bare `?*` glob also
      // captures the App-level lightweight `?metrics=0` health poll (Playwright
      // treats `?` literally) and would answer it without a `runtime` block.
      await page.route('**/daemon/status?detail=*', (route) =>
        route.fulfill({
          json: {
            v: 1,
            detail: 'full',
            generatedAt: '2026-07-01T12:00:00.000Z',
            status: 'ok',
            issues: [],
            daemon: { pid: 0, uptimeMs: 0, mode: 'http-bridge', workspaceCwd },
            full: {
              sessions: scenario.sessions.map((session) => ({
                ...session,
                subscriberCount: 0,
                attachCount: 0,
                pendingPromptCount: 0,
                pendingPermissionCount: 0,
                lastEventId: 0,
              })),
            },
          },
        }),
      );
      await page.route('**/sessions/delete', async (route) => {
        const { sessionIds } = route.request().postDataJSON() as {
          sessionIds: string[];
        };
        batches.push(sessionIds);
        if (sessionIds.length > 100) {
          await route.fulfill({
            status: 400,
            json: { error: 'max 100 session IDs', code: 'invalid_request' },
          });
          return;
        }
        const removed = scenario.sessions
          .filter((session) => sessionIds.includes(session.sessionId))
          .map((session) => session.sessionId);
        scenario.sessions = scenario.sessions.filter(
          (session) => !removed.includes(session.sessionId),
        );
        await route.fulfill({
          json: {
            removed,
            notFound: sessionIds.filter((id) => !removed.includes(id)),
            errors: [],
          },
        });
      });
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page
        .getByRole('button', { name: 'Session Overview', exact: true })
        .click();
      const panel = page.locator('[data-web-shell-session-panel]');
      await panel
        .getByRole('textbox', { name: 'Search title, branch, PR or ID…' })
        .fill('Bulk delete fixture');
      await expect(panel).toContainText('101 session(s)');
      await panel
        .getByRole('checkbox', { name: 'Select all', exact: true })
        .check();
      await expect(panel).toContainText('101 of 101 row(s) selected');
      await panel
        .locator('[data-web-shell-session-footer]')
        .getByRole('button', { name: 'Delete', exact: true })
        .click();
      await expect(page.getByRole('alertdialog')).toContainText(
        'Delete 101 sessions?',
      );
      await captureScreenshot(
        page,
        `session-overview-bulk-delete-confirm-${theme}`,
      );
      await page.locator('[data-slot="alert-dialog-action"]').click();
      await expect(
        panel
          .getByText('No matching sessions', { exact: true })
          .or(panel.getByText(/Failed to delete session/)),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `session-overview-bulk-delete-result-${theme}`,
      );
      expect(batches.map((ids) => ids.length)).toEqual([100, 1]);
      expect(batches.flat().sort()).toEqual(
        sessions.map((session) => session.sessionId).sort(),
      );
      expect(scenario.sessions.map((session) => session.sessionId)).toEqual([
        scenario.sessionId,
      ]);
      await expect(
        panel.getByText('No matching sessions', { exact: true }),
      ).toBeVisible();
      await expect(panel).not.toContainText('Failed to delete session');
      expect(browserErrors).toEqual([]);
    });

    test('conversation search', async ({ page }, testInfo) => {
      const events = Array.from({ length: 12 }, (_, index) => [
        userTextEvent(`Explain synthetic example ${index + 1}.`, {
          id: index * 2 + 1,
        }),
        assistantTextEvent(
          index === 2
            ? 'The sample uses **search-marker** to locate an earlier answer.'
            : `Synthetic answer ${index + 1}: review the example and its expected output.`,
          { id: index * 2 + 2 },
        ),
      ]).flat();
      const scenario = createWebShellDaemonScenario({ events });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      const search = page.getByRole('button', {
        name: 'Search this conversation',
        exact: true,
      });
      await expect(search).toBeVisible();
      await captureScreenshot(page, `conversation-search-entry-${theme}`);
      await search.click();
      const dialog = page.getByRole('dialog', {
        name: 'Search this conversation',
        exact: true,
      });
      await dialog.getByRole('combobox').fill('search-marker');
      await expect(dialog.locator('mark')).toHaveText('search-marker');
      await captureScreenshot(page, `conversation-search-dialog-${theme}`);
    });

    test(`session transcript`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Render the web-shell so I can review the layout.', {
            id: 1,
          }),
          assistantTextEvent(
            'Here is a **streamed** reply with a code block:\n\n```ts\nexport const greeting = "hello from web-shell";\n```',
            { id: 2 },
          ),
          turnCompleteEvent('prompt-visual', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await expect(page.locator('[data-web-shell-message-list]')).toContainText(
        'Here is a',
      );
      // Shiki swaps in `<pre class="shiki">` asynchronously; wait for it so the
      // code block is captured highlighted (not the plain fallback) every run.
      await expect(
        page.locator('[data-web-shell-message-list] pre.shiki').first(),
      ).toBeVisible();
      await captureScreenshot(page, `session-transcript-${theme}`);
    });

    test(`bidirectional Markdown`, async ({ page }, testInfo) => {
      const response = [
        'שלום, פתחו את `/workspace/docs/readme.md` ואת https://example.com/docs.',
        '',
        '```ts',
        '// שלום path = "/workspace/logs/app.log";',
        'const status = "ready";',
        '```',
      ].join('\n');
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await fillComposer(page, 'Render mixed-direction Markdown.');
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      await daemon.sse.split(assistantTextEvent(response, { id: 10 }));

      const markdown = page.locator(
        '[data-web-shell-message-list] [data-markdown-source="assistant"]',
      );
      const inlineCode = markdown.locator('p code').first();
      const streamingCode = markdown.locator('pre').first();
      await expect(markdown).toHaveAttribute('dir', 'auto');
      await expect(inlineCode).toHaveAttribute('dir', 'auto');
      await expect(streamingCode).toHaveAttribute('dir', 'auto');
      await expect(markdown.locator('pre.shiki')).toHaveCount(0);
      await expect
        .poll(async () => ({
          message: await markdown.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
          messageDirection: await markdown.evaluate(
            (element) => window.getComputedStyle(element).direction,
          ),
          inline: await inlineCode.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
          inlineDirection: await inlineCode.evaluate(
            (element) => window.getComputedStyle(element).direction,
          ),
          code: await streamingCode.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
        }))
        .toEqual({
          message: 'plaintext',
          messageDirection: 'rtl',
          inline: 'isolate',
          inlineDirection: 'ltr',
          code: 'plaintext',
        });
      await captureScreenshot(
        page,
        `markdown-bidirectional-streaming-${theme}`,
      );

      await daemon.sendEvent(turnCompleteEvent('prompt-e2e', { id: 11 }));
      const highlightedCode = markdown.locator('pre.shiki').first();
      await expect(highlightedCode).toBeVisible();
      const highlightedWrapper = highlightedCode.locator('..');
      await expect(highlightedWrapper).toHaveAttribute('dir', 'auto');
      await expect
        .poll(async () => ({
          wrapper: await highlightedWrapper.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
          code: await highlightedCode.evaluate(
            (element) => window.getComputedStyle(element).unicodeBidi,
          ),
        }))
        .toEqual({ wrapper: 'plaintext', code: 'plaintext' });
      const lineInsets = await highlightedCode
        .locator('code .line')
        .evaluateAll((lines) => {
          const container = lines[0]?.closest('pre');
          if (!container) return [];
          const containerRect = container.getBoundingClientRect();
          return lines.slice(0, 2).map((line) => {
            const range = document.createRange();
            range.selectNodeContents(line);
            const lineRect = range.getBoundingClientRect();
            return {
              left: lineRect.left - containerRect.left,
              right: containerRect.right - lineRect.right,
            };
          });
        });
      expect(lineInsets).toHaveLength(2);
      expect(lineInsets[0]!.right).toBeLessThanOrEqual(1);
      expect(lineInsets[1]!.left).toBeLessThanOrEqual(1);
      await captureScreenshot(page, `markdown-bidirectional-settled-${theme}`);
    });

    test(`usage-limited goal status`, async ({ page }, testInfo) => {
      // Seed the compatibility card together with its canonical V2 state, as
      // emitted by both live goal updates and transcript replay.
      const usageLimitedGoalEvent = createTerminalGoalStatusEvent(
        'usage_limited',
        'Finish the evaluation suite',
        'Token budget reached',
      );
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Finish the evaluation suite.', { id: 1 }),
          usageLimitedGoalEvent,
          turnCompleteEvent('prompt-goal-usage-limited', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      const messageList = page.locator('[data-web-shell-message-list]');
      await expect(messageList).toContainText('Goal usage limited');
      await expect(messageList).not.toContainText('Token budget reached');
      await messageList
        .getByRole('button', { name: 'Expand details', exact: true })
        .click();
      await expect(messageList).toContainText('Token budget reached');
      await captureScreenshot(page, `goal-usage-limited-${theme}`);
    });

    test(`blocked goal status`, async ({ page }, testInfo) => {
      const blockedGoalEvent = createTerminalGoalStatusEvent(
        'blocked',
        'Wait for deployment approval',
        'User authority is required',
      );
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Wait for deployment approval.', { id: 1 }),
          blockedGoalEvent,
          turnCompleteEvent('prompt-goal-blocked', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      const messageList = page.locator('[data-web-shell-message-list]');
      await expect(messageList).toContainText('Goal blocked');
      await expect(messageList).not.toContainText('User authority is required');
      await messageList
        .getByRole('button', { name: 'Expand details', exact: true })
        .click();
      await expect(messageList).toContainText('User authority is required');
      await expect(messageList).not.toContainText('Goal aborted');
      await captureScreenshot(page, `goal-blocked-${theme}`);
    });

    // Assertions only, no captures. This scenario injects a fake turn_error so
    // the error row's Copy affordance (#10001) can be exercised. It is the only
    // visual test that hovers a message row DELIBERATELY, and its four captures
    // meant every web-shell preview led with full-height red error images no
    // matter what the PR touched -- readers repeatedly took the preview for a
    // live failure.
    //
    // Dropping them does not blind the hover timestamp entirely: the parallel
    // agents test leaves the cursor resting on the group header after
    // `summary.click()`, so `parallel-agents-expanded` paints the chip through
    // residual hover and moves when the chip moves. That is incidental rather
    // than intended coverage, and `visual-capture-contracts.test.ts` is what
    // actually pins the chip's anchor and background.
    //
    // The reveal/hide behaviour is pinned by the opacity assertions below on
    // every viewport and on touch; the captures added a misleading preview,
    // not coverage.
    test(`terminal turn error`, async ({ browser, page }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const scenario = createTerminalTurnErrorScenario(
        'turn-error-copy-visual',
      );
      const daemon = await installScenario(page, scenario, baseURL);
      await gotoSession(page, scenario, daemon, theme);

      const errorRow = page
        .locator('[data-web-shell-message-row]')
        .filter({ hasText: 'The model provider closed the response stream' });
      const copyButton = errorRow.getByRole('button', {
        name: 'Copy',
        exact: true,
      });
      const actions = errorRow.locator('[data-web-shell-message-actions]');
      await expect(actions).toHaveCSS('opacity', '0');
      await copyButton.focus();
      await expect(actions).toHaveCSS('opacity', '1');
      await copyButton.evaluate((button) => button.blur());
      await expect(actions).toHaveCSS('opacity', '0');
      await errorRow.hover();
      await expect(actions).toHaveCSS('opacity', '1');

      await page.setViewportSize({ width: 720, height: 800 });
      await page.mouse.move(0, 0);
      await expect(actions).toHaveCSS('opacity', '0');
      await errorRow.hover();
      await expect(actions).toHaveCSS('opacity', '1');

      const touchContext = await browser.newContext({
        ...devices['Pixel 7'],
        baseURL,
      });
      try {
        const touchPage = await touchContext.newPage();
        const touchScenario = createTerminalTurnErrorScenario(
          'turn-error-copy-touch-visual',
        );
        const touchDaemon = await installScenario(
          touchPage,
          touchScenario,
          baseURL,
        );
        await gotoSession(touchPage, touchScenario, touchDaemon, theme);
        expect(
          await touchPage.evaluate(
            () => window.matchMedia('(hover: none)').matches,
          ),
        ).toBe(true);
        const touchErrorRow = touchPage
          .locator('[data-web-shell-message-row]')
          .filter({ hasText: 'The model provider closed the response stream' });
        const touchCopyButton = touchErrorRow.getByRole('button', {
          name: 'Copy',
          exact: true,
        });
        await expect(
          touchErrorRow.locator('[data-web-shell-message-actions]'),
        ).toHaveCSS('opacity', '1');
        await expect(touchCopyButton).toBeVisible();
        // No screenshot here on purpose. Touch is `hover: none`, so the hover
        // timestamp chip never renders and this view carries zero coverage of
        // it -- proven by a run that moved the chip and left these two captures
        // at 0% diff. The assertions above are what guard the touch behaviour
        // (#10001: actions stay visible without hover); the captures only added
        // two full-height error screenshots to every preview.
      } finally {
        await touchContext.close();
      }
    });

    test(`parallel agents group`, async ({ page }, testInfo) => {
      // The group renders only when a turn carries two or more background
      // Agent tool calls; seed both as completed so the rows are static and
      // leave no final answer, which keeps the turn expanded around them.
      const agentToolCallEvent = (
        id: number,
        toolCallId: string,
        description: string,
      ): DaemonEvent =>
        toolCallEvent(
          toolCallId,
          'Agent',
          { description, run_in_background: true },
          { id },
        );
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Split the migration across parallel agents.', {
            id: 1,
          }),
          agentToolCallEvent(
            2,
            'call-agent-schema-audit',
            'Audit the schema drift between services',
          ),
          agentToolCallEvent(
            3,
            'call-agent-backfill-plan',
            'Draft the backfill plan for the users table',
          ),
          turnCompleteEvent('prompt-parallel-agents', { id: 4 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      const messageList = page.locator('[data-web-shell-message-list]');
      const summary = messageList.getByRole('button', {
        name: /Parallel agents/,
      });
      await expect(summary).toBeVisible();
      await captureScreenshot(page, `parallel-agents-collapsed-${theme}`);

      await summary.click();
      await expect(
        messageList.getByText('Audit the schema drift between services'),
      ).toBeVisible();
      await captureScreenshot(page, `parallel-agents-expanded-${theme}`);
    });

    test(`extensions manager`, async ({ page }, testInfo) => {
      // Seed a few extensions so the full-page manager renders real cards —
      // enabled + disabled, marketplace + local, with varied capability counts
      // — instead of its empty state. `capabilities` is required on every entry.
      const scenario = createWebShellDaemonScenario({
        extensions: {
          extensions: [
            {
              kind: 'extension',
              id: 'context7',
              name: 'context7',
              displayName: 'Context7',
              description:
                'Up-to-date library docs injected into your prompts.',
              version: '1.4.0',
              isActive: true,
              path: '/ext/context7',
              source: 'marketplace',
              capabilities: {
                mcpServerCount: 1,
                skillCount: 0,
                agentCount: 0,
                hookCount: 0,
                commandCount: 0,
                contextFileCount: 0,
                channelCount: 0,
                hasSettings: true,
              },
            },
            {
              kind: 'extension',
              id: 'playwright',
              name: 'playwright',
              displayName: 'Playwright',
              description: 'Drive a real browser for end-to-end checks.',
              version: '0.9.2',
              isActive: true,
              path: '/ext/playwright',
              source: 'marketplace',
              capabilities: {
                mcpServerCount: 1,
                skillCount: 1,
                agentCount: 0,
                hookCount: 0,
                commandCount: 2,
                contextFileCount: 0,
                channelCount: 0,
                hasSettings: false,
              },
            },
            {
              kind: 'extension',
              id: 'local-notes',
              name: 'local-notes',
              displayName: 'Local Notes',
              description: 'A scratchpad extension loaded from disk.',
              version: '0.1.0',
              isActive: false,
              path: '/ext/local-notes',
              source: 'local',
              capabilities: {
                mcpServerCount: 0,
                skillCount: 0,
                agentCount: 0,
                hookCount: 0,
                commandCount: 1,
                contextFileCount: 1,
                channelCount: 0,
                hasSettings: false,
              },
            },
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      // Open the full-page Extensions manager via the `/extensions` command.
      // Gate on the page heading — a stable structural role, unlike card text a
      // refactor could reshape or that could also match a toast/sidebar — to
      // prove the manager PAGE (not a transcript/dialog) is reachable, then
      // confirm seeded cards rendered via their button role — both an enabled
      // marketplace one and the disabled, local-source one, so a regression
      // that hides `isActive: false` or local rows fails an assertion rather
      // than only differing in the (visually reviewed) screenshot.
      await submitLocalCommand(page, '/extensions');
      await expect(
        page.getByRole('heading', { name: 'Manage Extensions' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Context7' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Local Notes' }),
      ).toBeVisible();
      await captureScreenshot(page, `extensions-manager-${theme}`);
    });

    test(`Channel manager`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'dingtalk',
            displayName: 'DingTalk',
            manageable: true,
            fields: [
              {
                key: 'clientId',
                label: 'Client ID',
                kind: 'string',
                required: true,
                envResolvable: true,
              },
              {
                key: 'clientSecret',
                label: 'Client Secret',
                kind: 'secret',
                required: true,
                envResolvable: true,
              },
              {
                key: 'privatePolicy',
                label: 'Private Policy',
                kind: 'enum',
                required: true,
                default: 'allowlist',
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'allowedUsers',
                label: 'Allowed Users',
                kind: 'string-list',
              },
              {
                key: 'groupPolicy',
                label: 'Group Policy',
                kind: 'enum',
                required: true,
                default: 'disabled',
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'sessionScope',
                label: 'Session Scope',
                kind: 'enum',
                required: true,
                default: 'user',
                options: [
                  { value: 'user', label: 'Per user and chat' },
                  {
                    value: 'chat_thread',
                    label: 'Per chat and thread',
                  },
                  { value: 'single', label: 'One shared session' },
                ],
              },
            ],
          },
          {
            type: 'wecom',
            displayName: 'WeCom',
            manageable: true,
            fields: [
              {
                key: 'botId',
                label: 'Bot ID',
                kind: 'string',
                required: true,
              },
              {
                key: 'secret',
                label: 'Bot Secret',
                kind: 'secret',
                required: true,
              },
              {
                key: 'wsUrl',
                label: 'WebSocket URL',
                kind: 'string',
                required: false,
                envResolvable: true,
              },
            ],
          },
          {
            type: 'feishu',
            displayName: 'Feishu',
            manageable: true,
            fields: [
              {
                key: 'clientId',
                label: 'App ID',
                kind: 'string',
                required: true,
              },
              {
                key: 'clientSecret',
                label: 'App Secret',
                kind: 'secret',
                required: true,
              },
            ],
          },
          {
            type: 'telegram',
            displayName: 'Telegram',
            manageable: true,
            fields: [],
          },
        ],
        channels: {
          revision: '1',
          instances: {
            dingtalk: {
              name: 'dingtalk',
              config: {
                type: 'dingtalk',
                clientId: 'ding-visual-app',
                privatePolicy: 'pairing',
                groupPolicy: 'disabled',
                sessionScope: 'user',
              },
              secrets: {
                clientSecret: { present: true, source: 'literal' },
              },
              startsWithServe: true,
              runtime: { state: 'connected' },
            },
            feishu: {
              name: 'release-notifier',
              config: { type: 'feishu' },
              secrets: {
                clientSecret: { present: true, source: 'environment' },
              },
              startsWithServe: false,
              runtime: {
                state: 'error',
                lastError: 'The app credentials were rejected.',
              },
            },
            hidden: {
              name: 'hidden-telegram',
              config: { type: 'telegram' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'stopped' },
            },
          },
        },
        pairingRequests: {
          dingtalk: [
            {
              senderId: 'user-42',
              senderName: 'Ada',
              code: 'ABCD1234',
              createdAt: Date.parse('2026-07-28T00:00:00.000Z'),
            },
            {
              senderId: 'user-91',
              senderName: 'Lin',
              code: 'WXYZ5678',
              createdAt: Date.parse('2026-07-28T00:04:00.000Z'),
            },
          ],
        },
        pairingApprovals: {
          dingtalk: ['user-18', 'release-manager'],
        },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await expect(
        page.getByRole('heading', { name: 'Channels', level: 1 }),
      ).toBeVisible();
      const configuredChannels = page.getByLabel('Configured channels');
      await expect(
        configuredChannels.getByText('dingtalk', { exact: true }),
      ).toBeVisible();
      await expect(
        configuredChannels.getByText('release-notifier', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('hidden-telegram')).toHaveCount(0);
      await captureScreenshot(page, `channel-manager-${theme}`);
      await page.getByRole('button', { name: 'Configure DingTalk' }).click();
      await expect(
        page.getByRole('heading', { name: 'Configure DingTalk' }),
      ).toBeVisible();
      await captureScreenshot(page, `channel-editor-${theme}`);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Edit dingtalk' }).click();
      const editHeading = page.getByRole('heading', {
        name: 'Edit DingTalk',
      });
      await expect(editHeading).toBeVisible();
      await expect(page.getByText('ABCD1234', { exact: true })).toBeVisible();
      await expect(page.getByText('user-18', { exact: true })).toBeVisible();
      await expect(
        page.getByText('release-manager', { exact: true }),
      ).toBeVisible();
      await editHeading.click();
      await page
        .getByRole('heading', { name: 'Pairing approvals' })
        .scrollIntoViewIfNeeded();
      await captureScreenshot(page, `channel-editor-existing-${theme}`);
    });

    test(`Channel action template editor`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: githubManagement.fields,
          },
        ],
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('button', { name: 'Configure GitHub' }).click();
      const editor = page.getByRole('dialog');
      await expect(
        editor.getByRole('heading', { name: 'Configure GitHub' }),
      ).toBeVisible();
      await editor
        .getByRole('switch', { name: 'Use Local GitHub CLI Authentication' })
        .click();
      await editor.getByRole('button', { name: 'PR-bound sessions' }).click();
      await editor
        .getByRole('switch', { name: 'Deliver To PR-Bound Sessions' })
        .click();

      // Anchors: the on-demand editor shows the add picker and zero rows on a
      // fresh draft. The pre-change renderer (one input per key, no picker
      // control behind the label) fails here instead of silently shipping an
      // old-UI capture.
      const addPicker = editor.getByLabel('Bound Session Actions');
      await addPicker.scrollIntoViewIfNeeded();
      await expect(addPicker).toBeVisible();
      await expect(editor.locator('textarea')).toHaveCount(0);
      await captureScreenshot(page, `channel-action-templates-empty-${theme}`);

      await addPicker.click();
      const reviewOption = page.getByRole('option', {
        name: /review:watch:ci_failure/,
      });
      await expect(reviewOption).toBeVisible();
      await captureScreenshot(page, `channel-action-templates-picker-${theme}`);
      await reviewOption.click();
      await editor
        .getByRole('textbox', { name: 'review:watch:ci_failure' })
        .fill('Review the CI failure on %repo%#%pr% and propose a fix.');
      await addPicker.click();
      await page.getByRole('option', { name: /^fix:comment/ }).click();
      await editor
        .getByRole('textbox', { name: 'fix:comment' })
        .fill('Address the new comments on %repo%#%pr%.');
      await expect(editor.locator('textarea')).toHaveCount(2);
      await editor
        .getByRole('textbox', { name: 'review:watch:ci_failure' })
        .scrollIntoViewIfNeeded();
      await captureScreenshot(
        page,
        `channel-action-templates-configured-${theme}`,
      );

      const fullscreenToggle = editor.locator('button[aria-pressed]');
      await fullscreenToggle.click();
      await expect(fullscreenToggle).toHaveAttribute('aria-pressed', 'true');
      await captureScreenshot(
        page,
        `channel-action-templates-fullscreen-${theme}`,
      );
    });

    test(`Channel repository filter editor`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: githubManagement.fields,
          },
        ],
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('button', { name: 'Configure GitHub' }).click();
      const editor = page.getByRole('dialog');
      await expect(
        editor.getByRole('heading', { name: 'Configure GitHub' }),
      ).toBeVisible();
      await editor
        .getByRole('switch', { name: 'Use Local GitHub CLI Authentication' })
        .click();

      // Anchors: the filter defaults to Off and the repository list stays
      // hidden until a mode is chosen. A renderer that always shows the list
      // (or lacks the field) fails here instead of shipping a stale capture.
      const modeSelect = editor.getByLabel('Repository Filter');
      await modeSelect.scrollIntoViewIfNeeded();
      await expect(editor.getByLabel('Filtered Repositories')).toHaveCount(0);
      await captureScreenshot(page, `channel-repo-filter-off-${theme}`);

      await modeSelect.click();
      await page
        .getByRole('option', {
          name: 'Blocklist — all except listed repositories',
        })
        .click();
      const repositories = editor.getByLabel('Filtered Repositories');
      await expect(repositories).toBeVisible();
      await repositories.fill(
        'https://github.com/QwenLM/qwen-code/pull/16117, octo/noisy-repo',
      );
      await captureScreenshot(page, `channel-repo-filter-blocklist-${theme}`);
    });

    test(`Channel events`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channels: {
          revision: '1',
          instances: {
            'github-bot': {
              name: 'github-bot',
              config: { type: 'github' },
              secrets: { token: { present: true, source: 'environment' } },
              startsWithServe: true,
              runtime: { state: 'connected' },
            },
            dingtalk: {
              name: 'dingtalk',
              config: { type: 'dingtalk' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'stopped' },
            },
          },
        },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      // Fulfill the journal route with a fixed GitHub-heavy journal registered
      // after the catch-all so this route wins over the shared mock daemon's
      // empty default. `user-gh` is deliberately absent from the channel
      // listing: it mirrors a channel inherited from user settings, whose
      // link metadata rides on the journal response instead.
      await page.route('**/channels/events*', async (route) => {
        await route.fulfill({
          json: {
            truncated: false,
            channelLinkMeta: { 'user-gh': { type: 'github' } },
            events: [
              {
                at: '2026-11-02T01:58:00.000Z',
                channel: 'github-bot',
                type: 'poll',
                outcome: 'ok',
                durationMs: 840,
                detail: { notifications: 4 },
              },
              {
                at: '2026-11-02T01:58:05.000Z',
                channel: 'github-bot',
                type: 'inbound',
                outcome: 'accepted',
                triggerKind: 'comment',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16117',
                number: 16117,
                actor: 'wenshao',
              },
              {
                at: '2026-11-02T01:58:30.000Z',
                channel: 'github-bot',
                type: 'task',
                outcome: 'running',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16117',
                number: 16117,
              },
              {
                at: '2026-11-02T01:59:10.000Z',
                channel: 'github-bot',
                type: 'outbound',
                outcome: 'posted',
                triggerKind: 'comment',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16117',
                number: 16117,
              },
              {
                at: '2026-11-02T02:00:00.000Z',
                channel: 'github-bot',
                type: 'inbound',
                outcome: 'skipped',
                reason: 'reason_filter',
                triggerKind: 'ci_activity',
                repository: 'QwenLM/qwen-code',
                thread: 'issue:16171',
                number: 16171,
              },
              {
                at: '2026-11-02T02:01:00.000Z',
                channel: 'github-bot',
                type: 'inbound',
                outcome: 'accepted',
                triggerKind: 'mention',
                repository: 'QwenLM/qwen-code',
                thread: 'issue:16171',
                number: 16171,
                actor: 'contributor',
              },
              {
                at: '2026-11-02T02:02:00.000Z',
                channel: 'dingtalk',
                type: 'inbound',
                outcome: 'accepted',
                thread: 'group-42',
                actor: 'ada',
              },
              {
                at: '2026-11-02T02:03:00.000Z',
                channel: 'user-gh',
                type: 'inbound',
                outcome: 'accepted',
                triggerKind: 'review_requested',
                repository: 'QwenLM/qwen-code',
                thread: 'pr:16226',
                number: 16226,
                actor: 'wenshao',
              },
            ],
          },
        });
      });
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('tab', { name: 'Activity logs' }).click();
      await expect(
        page.getByRole('tab', { name: 'Activity logs', selected: true }),
      ).toBeVisible();
      const list = page.getByTestId('channel-events-list');
      await expect(list).toBeVisible();
      // Anchored assertions: the GitHub targets must render as links with the
      // right web URLs, and the non-GitHub row must stay plain text.
      await expect(
        list
          .getByRole('link', {
            name: 'Open QwenLM/qwen-code#16117 on GitHub',
          })
          .first(),
      ).toHaveAttribute(
        'href',
        'https://github.com/QwenLM/qwen-code/pull/16117',
      );
      await expect(
        list
          .getByRole('link', {
            name: 'Open QwenLM/qwen-code#16171 on GitHub',
          })
          .first(),
      ).toHaveAttribute(
        'href',
        'https://github.com/QwenLM/qwen-code/issues/16171',
      );
      // The inherited user-scope channel links through journal metadata.
      await expect(
        list
          .getByRole('link', {
            name: 'Open QwenLM/qwen-code#16226 on GitHub',
          })
          .first(),
      ).toHaveAttribute(
        'href',
        'https://github.com/QwenLM/qwen-code/pull/16226',
      );
      await expect(list.getByRole('link')).toHaveCount(6);
      await expect(list.getByText('group-42')).toBeVisible();
      await captureScreenshot(page, `channel-events-github-links-${theme}`);
    });

    test(`GitHub channel editor`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: [
              {
                key: 'token',
                label: 'Personal Access Token',
                kind: 'secret',
                envResolvable: true,
              },
              {
                key: 'useLocalGh',
                label: 'Use Local GitHub CLI Authentication',
                kind: 'boolean',
              },
              {
                key: 'baseUrl',
                label: 'Base URL',
                kind: 'string',
                envResolvable: true,
              },
              {
                key: 'groupPolicy',
                label: 'Group Policy',
                kind: 'enum',
                required: true,
                default: 'open',
                options: [
                  { value: 'open', label: 'Open' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'disabled', label: 'Disabled' },
                ],
              },
              {
                key: 'reasonFilter',
                label: 'Reason Filter',
                kind: 'string-list',
                options: [
                  { value: 'mention', label: 'mention' },
                  { value: 'review_requested', label: 'review_requested' },
                  { value: 'assign', label: 'assign' },
                  { value: 'ci_activity', label: 'ci_activity' },
                ],
              },
              {
                key: 'deliverToBoundSessions',
                label: 'Deliver To PR-Bound Sessions',
                kind: 'boolean',
              },
              {
                key: 'prWatchEvents',
                label: 'PR Watch Events',
                kind: 'string-list',
                options: [
                  { value: 'ci_failure', label: 'ci_failure' },
                  { value: 'merge_conflict', label: 'merge_conflict' },
                  { value: 'head_change', label: 'head_change' },
                  { value: 'state_change', label: 'state_change' },
                ],
              },
              {
                key: 'privatePolicy',
                label: 'Private Policy',
                kind: 'enum',
                required: true,
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'allowedUsers',
                label: 'Allowed Users',
                kind: 'string-list',
              },
            ],
          },
        ],
        channels: { revision: '1', instances: {} },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await expect(
        page.getByRole('heading', { name: 'Channels', level: 1 }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Configure GitHub' }).click();
      await expect(
        page.getByRole('heading', { name: 'Configure GitHub' }),
      ).toBeVisible();
      await expect(
        page.getByRole('switch', {
          name: 'Use local GitHub CLI authentication',
        }),
      ).toBeVisible();
      // Anchor the slim default view: tuning lives behind the collapsed
      // advanced panel, so a regression that flattens it back out fails here
      // instead of shipping a stale picture.
      const advancedTrigger = page.getByRole('button', {
        name: 'Advanced settings',
      });
      await expect(advancedTrigger).toBeVisible();
      await expect(advancedTrigger).toHaveAttribute('data-state', 'closed');
      // The panel title must be reachable by heading navigation (a real h3
      // wrapping the trigger, not a span inside the button).
      await expect(
        page.getByRole('heading', { name: 'Advanced settings' }),
      ).toBeVisible();
      const reasonFilter = page.getByRole('group', { name: 'Reason Filter' });
      await expect(reasonFilter).toHaveCount(0);
      await captureScreenshot(page, `github-channel-editor-${theme}`);
      // Expand the panel and anchor the capture to the checklist so a
      // regression that falls back to a free-text filter fails here too.
      await advancedTrigger.click();
      await expect(reasonFilter.getByRole('checkbox')).toHaveCount(4);
      await expect(
        reasonFilter.getByRole('checkbox', {
          name: /mention — the bot is @mentioned/,
        }),
      ).toBeChecked({ checked: false });
      // The dialog body scrolls, and the checklist sits below the fold at this
      // viewport. Capture it separately and pin that it is fully on screen, so
      // the published picture cannot quietly omit the feature it documents.
      await page
        .getByText('Reason Filter', { exact: true })
        .first()
        .scrollIntoViewIfNeeded();
      await expect(reasonFilter).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, `github-channel-editor-reasons-${theme}`);
      // The bound-session panel gates watch events on delivery. Capture the
      // gated state (disabled boxes + hint), then enabled with a selection,
      // so the published pictures document the dependency itself.
      await page.getByRole('button', { name: 'PR-bound sessions' }).click();
      const watchGroup = page.getByRole('group', { name: 'PR Watch Events' });
      await watchGroup.scrollIntoViewIfNeeded();
      await expect(watchGroup).toBeInViewport({ ratio: 1 });
      await expect(watchGroup.getByRole('checkbox')).toHaveCount(4);
      const ciFailure = watchGroup.getByRole('checkbox', {
        name: /ci_failure/,
      });
      await expect(ciFailure).toBeDisabled();
      await captureScreenshot(
        page,
        `github-channel-editor-watch-gated-${theme}`,
      );
      await page
        .getByRole('switch', { name: 'Deliver To PR-Bound Sessions' })
        .click();
      await expect(ciFailure).toBeEnabled();
      await ciFailure.check();
      await watchGroup.scrollIntoViewIfNeeded();
      await expect(watchGroup).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, `github-channel-editor-watch-on-${theme}`);
      await page.getByLabel('Instance name').fill('github-bot');
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(
        page.getByText(
          'Enter a token or enable local GitHub CLI authentication.',
        ),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `github-channel-editor-credential-${theme}`,
      );
      await page
        .getByRole('switch', {
          name: 'Use local GitHub CLI authentication',
        })
        .click();
      await page.getByRole('button', { name: 'Save' }).click();
      await expect(
        page.getByText(
          'Enter a token or enable local GitHub CLI authentication.',
        ),
      ).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Configure GitHub' }),
      ).toHaveCount(0);
      await expect
        .poll(() =>
          daemon.requests.filter(
            (request) =>
              request.method === 'PUT' &&
              request.path.endsWith('/channels/github-bot'),
          ),
        )
        .toEqual([
          expect.objectContaining({
            body: expect.objectContaining({
              config: expect.objectContaining({
                type: 'github',
                useLocalGh: true,
              }),
            }),
          }),
        ]);
    });

    test(`GitHub channel repository settings`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'channel_management',
          ],
        },
        channelTypes: [
          {
            type: 'github',
            displayName: 'GitHub',
            manageable: true,
            fields: [
              {
                key: 'token',
                label: 'Personal Access Token',
                kind: 'secret',
                envResolvable: true,
              },
              {
                key: 'useLocalGh',
                label: 'Use Local GitHub CLI Authentication',
                kind: 'boolean',
              },
              {
                key: 'baseUrl',
                label: 'Base URL',
                kind: 'string',
                envResolvable: true,
              },
              {
                key: 'pollInterval',
                label: 'Poll Interval (ms)',
                kind: 'number',
                exclusiveMinimum: 0,
                default: '60000',
              },
              {
                key: 'groupPolicy',
                label: 'Group Policy',
                kind: 'enum',
                required: true,
                default: 'open',
                options: [
                  { value: 'open', label: 'Open' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'disabled', label: 'Disabled' },
                ],
              },
              {
                key: 'privatePolicy',
                label: 'Private Policy',
                kind: 'enum',
                required: true,
                options: [
                  { value: 'disabled', label: 'Disabled' },
                  { value: 'allowlist', label: 'Allowlist' },
                  { value: 'pairing', label: 'Pairing' },
                  { value: 'open', label: 'Open' },
                ],
              },
              {
                key: 'allowedUsers',
                label: 'Allowed Users',
                kind: 'string-list',
              },
            ],
          },
        ],
        channels: {
          revision: '1',
          instances: {
            'github-bot': {
              name: 'github-bot',
              config: {
                type: 'github',
                useLocalGh: true,
                pollInterval: 30000,
                groupPolicy: 'allowlist',
                groups: {
                  '*': { senders: 'allowlist', allowedUsers: ['operator'] },
                  'qwenlm/qwen-code': {
                    requireMention: false,
                    senders: 'allowlist',
                    allowedUsers: ['alice', 'bob'],
                  },
                  'acme/widgets': {},
                },
              },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'stopped' },
            },
          },
        },
      });
      await page.addInitScript(() => {
        window.sessionStorage.setItem('qwen-daemon-token', 'visual-token');
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'Channels' }).click();
      await page.getByRole('button', { name: 'Edit github-bot' }).click();
      await expect(
        page.getByRole('heading', { name: 'Edit GitHub' }),
      ).toBeVisible();

      // Anchor the capture to the rows themselves: a regression that drops them
      // must fail here rather than republish a picture of the old form.
      await expect(page.getByText('Per-repository settings')).toBeVisible();
      await expect(page.getByLabel('Require a mention')).toHaveCount(2);
      await expect(page.getByLabel('Who may speak')).toHaveCount(2);
      await expect(page.getByLabel('Allowed speakers')).toHaveCount(2);
      // Scope every assertion to its own row: counting controls alone would
      // still pass if the rows were wired to the wrong repository, or if the
      // speaker boxes all showed the channel-wide list.
      const customized = page.getByRole('group', { name: 'qwenlm/qwen-code' });
      const inheriting = page.getByRole('group', { name: 'acme/widgets' });
      await expect(customized.getByLabel('Require a mention')).toContainText(
        'Answer without a mention',
      );
      await expect(customized.getByLabel('Who may speak')).toContainText(
        'Allowlist only',
      );
      await expect(customized.getByLabel('Allowed speakers')).toHaveValue(
        'alice, bob',
      );
      await expect(inheriting.getByLabel('Require a mention')).toContainText(
        'Inherit (require a mention)',
      );
      await expect(inheriting.getByLabel('Who may speak')).toContainText(
        'Inherit (allowlist only)',
      );
      await expect(inheriting.getByLabel('Allowed speakers')).toHaveValue('');
      await expect(page.getByLabel('Poll Interval (ms)')).toHaveValue('30000');

      // Browser-side proof of the auto-open mitigation: this instance stores
      // an advanced value, so the panel must open on edit, and collapsing it
      // must report the configured count instead of hiding the value silently.
      const advancedTrigger = page.getByRole('button', {
        name: /Advanced settings/,
      });
      await expect(advancedTrigger).toHaveAttribute('data-state', 'open');
      await advancedTrigger.click();
      await expect(advancedTrigger).toHaveAttribute('data-state', 'closed');
      await expect(advancedTrigger).toContainText('1 configured');
      await advancedTrigger.click();
      await expect(advancedTrigger).toHaveAttribute('data-state', 'open');

      // Put the last row in frame, not just the section title: a capture can
      // otherwise show the heading with every row below the fold. Only the last
      // row is required to fit — at this viewport the two rows together are
      // taller than the dialog body, so demanding both would fail on geometry
      // rather than on a regression.
      await inheriting.evaluate((element) =>
        element.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
      await expect(inheriting).toBeInViewport({ ratio: 1 });
      await captureScreenshot(page, `github-channel-repositories-${theme}`);
    });

    test(`mermaid diagram`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Diagram the tool-approval flow so I can review it.', {
            id: 1,
          }),
          assistantTextEvent(
            'Here is the tool-approval flow:\n\n' +
              '```mermaid\n' +
              'flowchart LR\n' +
              '  A[Tool call] --> B{Trusted?}\n' +
              '  B -->|Yes| C[Run]\n' +
              '  B -->|No| D{Approve?}\n' +
              '  D -->|Yes| C\n' +
              '  D -->|No| E[Cancel]\n' +
              '  C --> F[Result]\n' +
              '```',
            { id: 2 },
          ),
          turnCompleteEvent('prompt-mermaid', { id: 3 }),
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      // MermaidBlock lazy-imports `mermaid` and renders asynchronously (behind a
      // ~150ms timer), swapping a "rendering…" placeholder for the injected
      // `<svg id="mermaid-N">`. Wait for that SVG so the diagram is captured
      // rendered — not the placeholder — on every run.
      await expect(
        page.locator('[data-web-shell-message-list] svg[id^="mermaid-"]'),
      ).toBeVisible();
      await captureScreenshot(page, `mermaid-diagram-${theme}`);
    });

    test(`split view`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Review two sessions side by side.', { id: 1 }),
          // Pane-neutral copy: the mock replays these same events into *both*
          // panes, so wording that names "the first pane" would read wrong in
          // the second one.
          assistantTextEvent('Here are the two sessions, side by side.', {
            id: 2,
          }),
          turnCompleteEvent('prompt-split', { id: 3 }),
        ],
      });
      // Derive the second pane's session from the scenario's OWN sessions list
      // rather than hardcoding an id: a rename/removal of the default entry
      // would otherwise surface here as a confusing SSE connection timeout
      // instead of a clear, self-explaining error.
      const secondSessionId = scenario.sessions.find(
        (s) => s.sessionId !== scenario.sessionId,
      )?.sessionId;
      if (!secondSessionId) {
        throw new Error(
          'split view scenario expects a second session in the list',
        );
      }
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      // Load the primary session (this also primes the theme), then enter the
      // split via the `?split=a,b` deep link so two panes render side by side.
      await gotoSession(page, scenario, daemon, theme);
      await page.goto(
        `/session/${encodeURIComponent(scenario.sessionId)}` +
          `?split=${encodeURIComponent(scenario.sessionId)},${encodeURIComponent(secondSessionId)}` +
          `&theme=${theme}`,
      );
      await expect(page.locator('[data-testid="split-view"]')).toBeVisible();
      // Both panes reconnect on the split navigation; settle each replay so
      // neither pane is stuck on the loading state.
      await completeReplay(
        page,
        daemon,
        scenario.sessionId,
        scenario.events.length,
      );
      await completeReplay(page, daemon, secondSessionId, 0);
      // The maximize control only appears with 2+ panes (#6951); waiting on it
      // confirms the split actually rendered both panes.
      await expect(
        page.getByRole('button', { name: 'Maximize pane' }).first(),
      ).toBeVisible();
      await captureScreenshot(page, `split-view-${theme}`);

      // Maximize the first pane (#6951): it fills the split and the other pane
      // hides; the button flips to "Restore pane".
      await page.getByRole('button', { name: 'Maximize pane' }).first().click();
      await expect(
        page.getByRole('button', { name: 'Restore pane' }),
      ).toBeVisible();
      await captureScreenshot(page, `split-view-maximized-${theme}`);

      // Restore the tiled layout (#6951): the solo pane returns to the split and
      // the hidden pane reappears — so the maximize control is back on both
      // panes. Assert the restore path (behavioral coverage) but do NOT capture
      // a screenshot: the restored layout is visually identical to the tiled
      // `split view` shot above, and the reappearing pane re-renders its content
      // just after this click, so the capture is byte-nondeterministic between
      // identical runs — a flaky, redundant view that surfaces false-positive
      // "changed" previews unrelated to the PR under review.
      await page.getByRole('button', { name: 'Restore pane' }).click();
      await expect(
        page.getByRole('button', { name: 'Maximize pane' }).first(),
      ).toBeVisible();
    });

    test(`sidebar attention`, async ({ page }, testInfo) => {
      const stamp = '2026-07-03T00:00:00.000Z';
      const base = {
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        createdAt: stamp,
        updatedAt: stamp,
        clientCount: 1,
      };
      const scenario = createWebShellDaemonScenario({
        sessionId: 'sess-running',
        displayName: 'Run test suite',
        sessions: [
          {
            ...base,
            sessionId: 'sess-approval',
            displayName: 'Deploy to staging',
            hasActivePrompt: true,
            isWaitingForPermission: true,
          },
          {
            ...base,
            sessionId: 'sess-question',
            displayName: 'Refactor auth module',
            hasActivePrompt: true,
            isWaitingForUserQuestion: true,
          },
          {
            ...base,
            sessionId: 'sess-running',
            displayName: 'Run test suite',
            hasActivePrompt: true,
          },
          {
            ...base,
            sessionId: 'sess-idle',
            displayName: 'Draft release notes',
            clientCount: 0,
            hasActivePrompt: false,
          },
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      // The sidebar lists every session; #6956 adds an attention pill to the
      // ones waiting on the user. Assert on session names (present on both
      // `main` and the PR) so the frame is the same shape either way — the pill
      // itself is the PR's diff that the before/after preview surfaces.
      await expect(page.getByText('Deploy to staging')).toBeVisible();
      await expect(page.getByText('Refactor auth module')).toBeVisible();
      // Assert all four sessions render (not just the two waiting ones), so a
      // regression that truncates the running or idle session is caught. The
      // running session is also the loaded one, so its name shows in the main
      // view too — scope to the sidebar landmark to keep the match unambiguous.
      const sidebar = page.getByRole('complementary');
      await expect(sidebar.getByText('Run test suite')).toBeVisible();
      await expect(sidebar.getByText('Draft release notes')).toBeVisible();
      await captureScreenshot(page, `sidebar-attention-${theme}`);
    });

    test(`workspace sidebar`, async ({ page }, testInfo) => {
      // Two workspaces make the sidebar group sessions per workspace.
      //
      // Pin the primary workspace cwd and its loaded session name explicitly,
      // rather than leaning on createWebShellDaemonScenario's defaults: the
      // basename ("qwen-web-shell-e2e") and the settle-wait below both depend on
      // them, so a rename of those defaults in mockDaemon.ts would otherwise
      // turn this into a cryptic "not visible" failure.
      const primaryCwd = '/tmp/qwen-web-shell-e2e';
      const primarySessionName = 'Run auth migration';
      const secondaryCwd = '/tmp/qwen-api-service';
      const secondarySessionName = 'Audit API retries';
      const sessions = [
        {
          sessionId: 'workspace-primary-session',
          workspaceCwd: primaryCwd,
          createdAt: '2026-07-03T00:00:00.000Z',
          updatedAt: '2026-07-03T00:00:00.000Z',
          displayName: primarySessionName,
          clientCount: 1,
          hasActivePrompt: false,
        },
        {
          sessionId: 'workspace-secondary-session',
          workspaceCwd: secondaryCwd,
          createdAt: '2026-07-03T00:00:00.000Z',
          updatedAt: '2026-07-03T00:00:00.000Z',
          displayName: secondarySessionName,
          clientCount: 0,
          hasActivePrompt: false,
        },
      ] satisfies DaemonSessionSummary[];
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: primaryCwd,
        displayName: primarySessionName,
        sessions,
        sessionId: 'workspace-primary-session',
        capabilities: {
          workspaces: [
            {
              id: 'ws-primary',
              cwd: primaryCwd,
              primary: true,
              trusted: true,
            },
            {
              id: 'ws-api',
              cwd: secondaryCwd,
              primary: false,
              trusted: true,
            },
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);
      // Each workspace renders a section headed by its basename.
      const sidebar = page.getByRole('complementary');
      await expect(
        sidebar.getByText('qwen-web-shell-e2e', { exact: true }),
      ).toBeVisible();
      await expect(
        sidebar.getByText('qwen-api-service', { exact: true }),
      ).toBeVisible();
      // The primary workspace auto-expands and streams its session rows in via a
      // per-workspace fetch. Wait for the loaded session's row before capturing
      // so the async load has settled — otherwise the row list races the
      // screenshot and the capture differs between runs.
      const sessionRow = (name: string) =>
        sidebar.locator('[data-web-shell-session-title]').filter({
          hasText: name,
        });
      await expect(sessionRow(primarySessionName)).toHaveCount(1);
      await expect(sessionRow(secondarySessionName)).toHaveCount(1);
      await expect(
        sessionRow(primarySessionName).locator('..'),
      ).toHaveAttribute('aria-current', 'page');
      await captureScreenshot(page, `workspace-sidebar-${theme}`);
    });

    test(`git mode selector`, async ({ page }, testInfo) => {
      // The new-session composer offers a git-mode selector (current branch /
      // new branch / worktree) only when the workspace the next session would
      // use is trusted AND a git repo, and App.tsx wires the intent props only
      // while no session is loaded. So this empty state is the suite's only
      // view of the popover — without a scenario the whole selector (and the
      // empty-state composer around it) is invisible to the before/after
      // preview.
      const workspaceCwd = '/tmp/qwen-web-shell-e2e';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        capabilities: {
          workspaces: [
            { id: 'primary', cwd: workspaceCwd, primary: true, trusted: true },
          ],
        },
        gitStatus: { v: 2, workspaceCwd, branch: 'main' },
      });
      await installScenario(page, scenario, resolveBaseURL(testInfo));
      await gotoNewSession(page, theme);

      // Closed: the composer chip advertising the current git mode.
      const chip = page.locator('[data-testid="git-mode-chip"]');
      await expect(chip).toBeVisible();
      await captureScreenshot(page, `git-mode-chip-${theme}`);

      // Open: the three-mode popover (current / new branch / worktree). Assert
      // an option is visible (not just the chip's aria-label) so a regression
      // that fails to open the popover fails here, not only in the visually
      // reviewed screenshot.
      await chip.click();
      await expect(
        page.getByText('Current branch', { exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, `git-mode-popover-${theme}`);

      // #7668 keeps this sub-state open. Match the option by role — its label
      // spans a name + description span, so getByText is ambiguous.
      const popover = page.locator('[data-slot="popover-content"]');
      await popover.getByRole('radio', { name: /New branch/ }).click();
      const branchInput = page.locator('[data-testid="git-mode-branch-input"]');
      await expect(branchInput).toBeVisible();
      await branchInput.fill('feat/my-feature');
      // Regression guard for #7668: the input flashes visible on click, but the
      // pre-fix dismissal landed ~100ms later, so an immediate assertion still
      // passed. Settle past that window and re-assert, so a re-dismissal hard-fails
      // here — mirroring the functional web-shell.git-mode.spec.ts.
      await page.waitForTimeout(300);
      await expect(popover).toBeVisible();
      await expect(branchInput).toBeVisible();
      await expect(
        page.locator('[data-testid="git-mode-confirm-branch"]'),
      ).toBeEnabled();
      await captureScreenshot(page, `git-mode-branch-${theme}`);
    });

    test(`slash menu`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await fillComposer(page, '/');
      await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
      await captureScreenshot(page, `slash-menu-${theme}`);
    });

    test(`PR watches`, async ({ page }, testInfo) => {
      // The PR watches page and a watch's scheduled-task card render only
      // from `GET /autofix-pr/watches`, which no other scenario answers. One
      // watch fixes in the background with an item for a person, one runs in
      // a terminal, one's PR merged with nothing running it.
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'workspace_settings',
            'scheduled_task_gate',
            'autofix_pr_watches',
          ],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      const now = FIXED_CAPTURE_TIME.getTime();
      const ago = (minutes: number) =>
        new Date(now - minutes * 60_000).toISOString();
      const watch = (over: Record<string, unknown>) => ({
        pr: 12,
        repo: 'acme/widgets',
        host: 'github.com',
        url: 'https://github.com/acme/widgets/pull/12',
        headRefName: 'feat/cache',
        headSha: 'a'.repeat(40),
        pushes: 3,
        maxPushes: 10,
        session: scenario.sessionId,
        preparedAt: ago(120),
        lastCheck: ago(1),
        checkedRecently: true,
        lastRound: ago(9),
        stopped: null,
        watch: {
          every: 2,
          reply: true,
          instructions: '',
          task: 'feedc0ffee12',
        },
        ended: null,
        needsHuman: [],
        worktreeExists: true,
        fix: null,
        ...over,
      });
      const origin = new URL(resolveBaseURL(testInfo)).origin;
      await page.route(`${origin}/autofix-pr/watches`, (route) =>
        route.fulfill({
          json: {
            v: 1,
            available: true,
            root: scenario.capabilities.workspaceCwd,
            now: FIXED_CAPTURE_TIME.toISOString(),
            watches: [
              watch({
                needsHuman: [
                  {
                    sha: 'a'.repeat(40),
                    at: ago(30),
                    text: 'Should the cache key include the locale? The reviewer and the issue disagree.',
                  },
                ],
                fix: {
                  attempt: '0123456789ab',
                  startedAt: ago(6),
                  fresh: true,
                },
              }),
              watch({
                pr: 40,
                url: 'https://github.com/acme/widgets/pull/40',
                session: 'a-terminal-session',
                pushes: 0,
                lastRound: null,
              }),
              watch({
                pr: 7,
                url: 'https://github.com/acme/widgets/pull/7',
                session: 'gone-session',
                stopped: 'merged',
                checkedRecently: false,
              }),
            ],
          },
        }),
      );
      // `?*`: the client reads the list through `?view=tasks` (and the 30 s
      // poll through `?view=wakeups`); a bare-URL glob no longer matches.
      await page.route(`${origin}/scheduled-tasks?*`, (route) =>
        route.fulfill({
          json: {
            v: 1,
            tasks: [
              {
                id: 'watch-task',
                name: null,
                cron: '*/2 * * * *',
                prompt:
                  'Run /autofix-pr tick acme/widgets#12 --task feedc0ffee12',
                gate: '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 12 --gate --repo acme/widgets --host github.com --session web-shell-e2e-session --task feedc0ffee12',
                gateStatus: {
                  lastAt: now - 60_000,
                  lastOutcome: 'quiet',
                  quietSinceDelivery: 4,
                  lastDeliveredAt: now - 9 * 60_000,
                  consecutiveFailures: 0,
                },
                recurring: true,
                enabled: true,
                createdAt: now - 3_600_000,
                lastFiredAt: now - 60_000,
                nextRunAt: now + 60_000,
                sessionId: scenario.sessionId,
                sessionMode: 'persistent',
                modelServiceId: null,
                groupId: null,
                runs: [],
              },
            ],
          },
        }),
      );
      await gotoSession(page, scenario, daemon, theme);

      await page.getByRole('button', { name: 'PR watches' }).first().click();
      const watchesPage = page.getByTestId('pr-watches-page');
      await expect(
        watchesPage.locator('article[data-kind="watch"]'),
      ).toHaveCount(3);
      await watchesPage.getByText('Needs your decision (1)').click();
      await captureScreenshot(page, `pr-watches-${theme}`);

      await page
        .getByRole('button', { name: 'Scheduled tasks' })
        .first()
        .click();
      await expect(page.getByTestId('autofix-pr-watch')).toHaveCount(1);
      await captureScreenshot(page, `scheduled-task-pr-watch-${theme}`);
    });

    test(`model dialog`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await submitLocalCommand(page, '/model');
      await expect(page.locator('[data-web-shell-model-dialog]')).toBeVisible();
      await captureScreenshot(page, `model-dialog-${theme}`);
    });

    test(`theme dialog`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await submitLocalCommand(page, '/theme');
      await expect(page.locator('[data-web-shell-theme-dialog]')).toBeVisible();
      await captureScreenshot(page, `theme-dialog-${theme}`);
    });

    test('archived conversations settings', async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: ['session_events', 'workspace_settings', 'session_archive'],
        },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route(
        /\/workspaces?\/[^/]+\/sessions(?:\?|$)/,
        async (route) => {
          const url = new URL(route.request().url());
          const cwd = decodeURIComponent(url.pathname.split('/')[2]!);
          await route.fulfill({
            json: {
              sessions:
                url.searchParams.get('archiveState') === 'archived'
                  ? [
                      {
                        sessionId: 'visual-archive',
                        workspaceCwd: cwd,
                        displayName: 'Archived project discussion',
                        isArchived: true,
                        updatedAt: '2026-10-25T00:00:00Z',
                      },
                    ]
                  : [],
            },
          });
        },
      );
      await gotoSession(page, scenario, daemon, theme);
      await submitLocalCommand(page, '/settings');
      await page
        .getByRole('navigation', { name: 'Settings' })
        .getByRole('button', { name: 'Archived conversations', exact: true })
        .click();
      await expect(
        page.locator('[data-web-shell-archived-sessions]'),
      ).toContainText('Archived project discussion');
      await captureScreenshot(page, `archived-settings-${theme}`);
    });

    test(`settings panel`, async ({ page }, testInfo) => {
      const scenario = createSettingsPanelScenario(theme);
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      // The mock daemon has no GET /workspace/models route; answer with an
      // empty list so the model block renders providers without an error hint.
      await page.route('**/workspace/models', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({ json: { models: [] } });
        } else {
          await route.fallback();
        }
      });
      await gotoSettingsHarness(page, scenario, daemon, theme);
      await openSettingsPanel(page);

      const nav = page.getByRole('navigation', { name: 'Settings' });
      await expect(nav.getByRole('button', { name: /^UI/ })).toBeVisible();
      await expect(nav.getByRole('button', { name: /^Tools/ })).toBeVisible();
      await nav.getByRole('button', { name: /^Model/ }).click();
      await expect(page.getByText('Fast Model', { exact: true })).toBeVisible();
      await expect(page.getByTestId('model-management')).toBeVisible();
      await captureScreenshot(page, `settings-panel-${theme}`);
    });

    test('settings panel with model management disabled', async ({
      page,
    }, testInfo) => {
      const scenario = createSettingsPanelScenario(theme);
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
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route('**/workspace/models', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            json: {
              models: [
                {
                  key: 'managed-test-key',
                  authType: 'openai',
                  modelId: 'managed-test-model',
                  name: 'Managed Test Model',
                  purpose: 'chat',
                  contextWindowSize: 131072,
                },
              ],
            },
          });
        } else {
          await route.fallback();
        }
      });
      await gotoSettingsHarness(page, scenario, daemon, theme, [], {
        allowAdd: false,
        allowDelete: false,
      });
      await openSettingsPanel(page);
      await page
        .getByRole('navigation', { name: 'Settings' })
        .getByRole('button', { name: /^Model/ })
        .click();
      const models = page.getByTestId('model-management');
      await expect(
        models.getByText('Managed Test Model', { exact: true }),
      ).toBeVisible();
      await expect(
        models.getByText('Qwen Test', { exact: true }),
      ).toBeVisible();
      await expect(
        models.getByRole('radio', { name: 'Qwen Test · Current' }),
      ).toBeChecked();
      await expect(
        models.getByRole('button', { name: '+ Add Model', exact: true }),
      ).toHaveCount(0);
      const actions = await openModelActions(page, 'Managed Test Model');
      await expect(actions).toHaveText(['Provider configuration']);
      await actions.click();
      await expect(
        page.getByRole('button', {
          name: 'Provider window limit Managed Test Model',
          exact: true,
        }),
      ).toBeVisible();
      await captureScreenshot(
        page,
        `settings-panel-model-management-disabled-${theme}`,
      );
    });

    test(`settings panel with host exclusions`, async ({ page }, testInfo) => {
      const scenario = createSettingsPanelScenario(theme);
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await page.route('**/workspace/models', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({ json: { models: [] } });
        } else {
          await route.fallback();
        }
      });
      await gotoSettingsHarness(page, scenario, daemon, theme, [
        'builtin:chat-width',
        'builtin:model-management',
        'setting:fast-model',
        'setting:timestamps',
        'setting:web-search',
      ]);
      await openSettingsPanel(page);

      // Excluded rows vanish, and a category left with nothing visible —
      // here Tools — drops out of the nav entirely.
      const nav = page.getByRole('navigation', { name: 'Settings' });
      await expect(nav.getByRole('button', { name: /^Tools/ })).toHaveCount(0);
      // Rows render only for the active category, so the chat-width absence
      // is observable only after opening UI — pin the category itself first.
      await nav.getByRole('button', { name: /^UI/ }).click();
      await expect(page.getByText('Theme', { exact: true })).toBeVisible();
      await expect(page.getByText('Chat width', { exact: true })).toHaveCount(
        0,
      );
      // General lost only `setting:timestamps`, so the category keeps its nav
      // button and its surviving rows while the excluded row leaves.
      await nav.getByRole('button', { name: /^General/ }).click();
      await expect(
        page.getByText('Auto-update', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('Show Timestamps', { exact: true }),
      ).toHaveCount(0);
      await nav.getByRole('button', { name: /^Model/ }).click();
      await expect(
        page.getByText('Model Fallbacks', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('Fast Model', { exact: true })).toHaveCount(
        0,
      );
      await expect(page.getByTestId('model-management')).toHaveCount(0);
      await captureScreenshot(page, `settings-panel-exclusions-${theme}`);
    });

    test(`permission panel`, async ({ page }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        events: [permissionRequestEvent('perm-visual', { id: 1 })],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await expect(
        page.locator('[data-web-shell-permission-panel]'),
      ).toBeVisible();
      await captureScreenshot(page, `permission-panel-${theme}`);
    });

    test(`edit approval diff`, async ({ page }, testInfo) => {
      // Edit permission_request payloads carry the change as a `{ type: 'diff',
      // path, oldText, newText }` content block alongside outside-workspace
      // warnings. The Web Shell adapter used to drop the diff block, so the
      // approval card showed only the warning and the user approved a file
      // change without seeing it (#11966). Seed the exact shape
      // `permissionUtils.buildPermissionRequestContent` emits so a regression
      // in either the adapter or the approval card resurfaces here.
      const scenario = createWebShellDaemonScenario({
        events: [
          {
            id: 1,
            v: 1,
            type: 'permission_request',
            data: {
              requestId: 'perm-edit-visual',
              toolCall: {
                toolCallId: 'perm-edit-visual',
                title: 'Edit: /outside/example.txt',
                kind: 'edit',
                _meta: { toolName: 'replace' },
                content: [
                  {
                    type: 'content',
                    content: {
                      type: 'text',
                      text: 'Path is outside the workspace',
                    },
                  },
                  {
                    type: 'diff',
                    path: '/outside/example.txt',
                    oldText: 'hello world\nline two\n',
                    newText: 'hello Qwen\nline two\nline three\n',
                  },
                ],
              },
              options: [
                { optionId: 'allow_once', label: 'Allow once' },
                { optionId: 'reject_once', label: 'Reject' },
              ],
            },
          },
        ],
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      await expect(
        page.locator('[data-web-shell-permission-panel]'),
      ).toBeVisible();
      await expect(
        page.getByText('Path is outside the workspace'),
      ).toBeVisible();
      // The diff renderer paints deletion/addition rows before any option is
      // chosen — this is exactly what the pre-fix approval card was missing.
      await expect(page.getByText('hello world')).toBeVisible();
      await expect(page.getByText('hello Qwen')).toBeVisible();
      await captureScreenshot(page, `edit-approval-diff-${theme}`);
    });

    test(`code review artifact`, async ({ page }, testInfo) => {
      // The dedicated code-review renderer is gated three ways: the
      // `session_artifacts` capability, an artifact whose metadata marks it
      // `code_review`, and a readable workspace file behind it. Without a
      // scenario seeding all three, the whole detail view stays invisible to
      // the before/after preview.
      const reviewPath = '.qwen/reviews/pr-1234.json';
      const reviewDocument = {
        schemaVersion: 1,
        target: 'local',
        effort: 'high',
        verdict: {
          event: 'REQUEST_CHANGES',
          verdictLine: 'Verdict: Request changes (1 Critical, 1 Suggestion)',
          baseEvent: 'REQUEST_CHANGES',
          cappedBy: ['Critical finding f-critical is unresolved'],
          downgraded: false,
          downgradedFrom: null,
        },
        findings: [
          {
            id: 'f-critical',
            severity: 'Critical',
            confidence: 'high',
            source: 'review',
            summary:
              'Review verdict is reported even when the child process times out',
            shortSummary: 'timeout treated as success',
            failureScenario:
              'When `review run` times out, the CLI still prints a verdict as if the review completed.',
            witness:
              'Probe: forced a 1ms timeout — BASE prints "Verdict: Approve", PR exits 1 with "review incomplete" — flipped.',
            suggestedFix:
              'Fail closed when timedOut is true instead of reporting the verdict.',
            category: 'correctness',
            locations: [
              { file: 'packages/cli/src/commands/review.ts', line: 412 },
            ],
            outcome: 'fixed',
            outcomeNote: 'Timeouts now surface as incomplete.',
          },
          {
            id: 'f-suggestion',
            severity: 'Suggestion',
            confidence: 'low',
            source: 'lint',
            summary:
              'Artifact evidence links should render their file name only',
            shortSummary: 'verbose evidence labels',
            failureScenario:
              'Long asset URLs overflow the finding card in narrow panels.',
            locations: [
              {
                file: 'packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.tsx',
                line: 540,
              },
            ],
            assets: [
              'https://assets.example.com/reviews/pr-1234/f-suggestion.png',
            ],
          },
        ],
        counts: {
          total: 2,
          bySeverity: { Critical: 1, Suggestion: 1, 'Nice to have': 0 },
          byConfidence: { high: 1, low: 1 },
          byOutcome: { fixed: 1, skipped: 0, no_change_needed: 0 },
          held: 0,
        },
        outcomesRecorded: true,
        markdownReportPath: '.qwen/reviews/pr-1234.md',
      };
      const reviewDocumentJson = JSON.stringify(reviewDocument);
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'session_artifacts',
          ],
        },
        events: [
          userTextEvent('Review my changes and save the report.', { id: 1 }),
          toolCallEvent(
            'call-record-review',
            'record_artifact',
            { title: 'Code review result', workspacePath: reviewPath },
            { id: 2, rawOutput: { recorded: true } },
          ),
          assistantTextEvent('Review saved to the workspace.', { id: 3 }),
          turnCompleteEvent('prompt-review', { id: 4 }),
        ],
        artifacts: [
          {
            id: 'artifact-code-review',
            kind: 'other',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
            title: 'Code review result',
            workspacePath: reviewPath,
            mimeType: 'application/json',
            sizeBytes: reviewDocumentJson.length,
            metadata: { artifactType: 'code_review', schemaVersion: 1 },
            retention: 'restorable',
            clientRetained: false,
            createdAt: '2026-07-03T00:00:00.000Z',
            updatedAt: '2026-07-03T00:00:00.000Z',
            toolCallId: 'call-record-review',
            toolName: 'record_artifact',
          },
        ],
        workspaceFiles: { [reviewPath]: reviewDocumentJson },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      // Open the artifact card the turn outputs render for the recorded
      // artifact; the right panel then loads the workspace file and renders
      // the dedicated detail view instead of the generic file preview.
      await page
        .locator('[data-web-shell-message-list]')
        .getByRole('button', { name: 'Open', exact: true })
        .click();
      await expect(page.getByText('Authoritative verdict')).toBeVisible();
      await expect(
        page.getByText('Verdict: Request changes (1 Critical, 1 Suggestion)'),
      ).toBeVisible();
      await expect(
        page.getByText(
          'Review verdict is reported even when the child process times out',
        ),
      ).toBeVisible();
      // The witness row — the executed evidence the witness rule delivers to
      // the author; gating the shot on it keeps this scenario a coverage
      // witness for the field, not just for the card.
      await expect(page.getByText('forced a 1ms timeout')).toBeVisible();
      await captureScreenshot(page, `code-review-artifact-${theme}`);

      // Fullscreen is only reachable once the panel is open; without
      // expanding it here, the toggle and the fullscreen surface stay
      // invisible to the before/after preview.
      await page
        .getByRole('button', { name: 'Fullscreen', exact: true })
        .click();
      await expect(
        page.locator('[class*="artifactPanelFullscreen"]'),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Exit fullscreen', exact: true }),
      ).toBeVisible();
      await captureScreenshot(page, `code-review-artifact-fullscreen-${theme}`);

      // Escape shrinks the panel back to its dock. Assert the restore
      // path without a second capture: the docked layout is the same
      // view as the code-review-artifact shot above.
      await page.keyboard.press('Escape');
      await expect(
        page.locator('[class*="artifactPanelFullscreen"]'),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Fullscreen', exact: true }),
      ).toBeVisible();
    });

    test(`drawer fullscreen`, async ({ page }, testInfo) => {
      // The floating drawer's fullscreen path is styled independently of the
      // docked surface (width, rounding, borders, safe-area padding); at a
      // narrow viewport the panel floats, so capture it there.
      const reportPath = 'reports/summary.json';
      const reportJson = JSON.stringify({
        summary: 'Drawer fullscreen visual check',
      });
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            'session_events',
            'permission_vote',
            'session_permission_vote',
            'session_scope_override',
            'session_source_metadata',
            'workspace_settings',
            'workspace_voice',
            'session_artifacts',
          ],
        },
        events: [
          userTextEvent('Open the saved report.', { id: 1 }),
          toolCallEvent(
            'call-record-report',
            'record_artifact',
            { title: 'Summary report', workspacePath: reportPath },
            { id: 2, rawOutput: { recorded: true } },
          ),
          assistantTextEvent('Report saved to the workspace.', { id: 3 }),
          turnCompleteEvent('prompt-drawer', { id: 4 }),
        ],
        artifacts: [
          {
            id: 'artifact-report',
            kind: 'other',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
            title: 'Summary report',
            workspacePath: reportPath,
            mimeType: 'application/json',
            sizeBytes: reportJson.length,
            retention: 'restorable',
            clientRetained: false,
            createdAt: '2026-07-03T00:00:00.000Z',
            updatedAt: '2026-07-03T00:00:00.000Z',
            toolCallId: 'call-record-report',
            toolName: 'record_artifact',
          },
        ],
        workspaceFiles: { [reportPath]: reportJson },
      });
      const daemon = await installScenario(
        page,
        scenario,
        resolveBaseURL(testInfo),
      );
      await gotoSession(page, scenario, daemon, theme);

      // Below the (min-width: 1001px) dock breakpoint the panel floats in a
      // drawer instead of docking.
      await page.setViewportSize({ width: 390, height: 844 });
      await page
        .locator('[data-web-shell-message-list]')
        .getByRole('button', { name: 'Open', exact: true })
        .click();
      const drawerAside = page.locator(
        '[data-web-shell-portal-root] aside[aria-label="Right panel"]',
      );
      await expect(drawerAside).toBeVisible();

      await drawerAside
        .getByRole('button', { name: 'Fullscreen', exact: true })
        .click();
      await expect(
        page.locator('aside[class*="panelFullscreen"]'),
      ).toBeVisible();
      await captureScreenshot(page, `drawer-fullscreen-${theme}`);

      // Escape shrinks the surface back to the drawer width; the drawer
      // itself stays open.
      await page.keyboard.press('Escape');
      await expect(page.locator('aside[class*="panelFullscreen"]')).toHaveCount(
        0,
      );
      await expect(drawerAside).toBeVisible();
    });
  });
}
