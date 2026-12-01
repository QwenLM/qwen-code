/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { spawnDaemon, type SpawnedDaemon } from './_daemon-harness.js';

describe.skipIf(
  process.platform === 'win32' ||
    Boolean(
      process.env['QWEN_SANDBOX'] && process.env['QWEN_SANDBOX'] !== 'false',
    ),
)('Code Mode timing through the daemon', () => {
  it.each(['legacy', 'shared', 'shared with concurrency cap of 1'] as const)(
    'reports exec and nested prompt-hook timing (%s)',
    async (mode) => {
      const shared = mode !== 'legacy';
      const capped = mode === 'shared with concurrency cap of 1';
      const root = mkdtempSync(join(tmpdir(), 'qwen-tool-timing-'));
      const workspace = join(root, 'project');
      const qwenHome = join(root, 'home');
      let finishSecondPost!: () => void;
      const secondPostFinished = new Promise<void>((resolve) => {
        finishSecondPost = resolve;
      });
      let firstPostStatus: 'pending' | 'finished' | undefined;
      let firstPostStatusAtSecond: typeof firstPostStatus;
      let notificationStarted = false;
      let finishNotification!: () => void;
      const notificationFinished = new Promise<void>((resolve) => {
        finishNotification = resolve;
      });
      mkdirSync(workspace);
      mkdirSync(qwenHome);
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          general: { enableAutoUpdate: false },
          memory: E2E_MEMORY_SETTINGS_DEFAULTS,
          model: { skipNextSpeakerCheck: true },
          ui: { enableFollowupSuggestions: false },
          security: {
            folderTrust: { enabled: false },
            auth: { selectedType: 'openai' },
          },
          tools: { codeModeOnly: true },
          experimental: { unifiedAgentLoop: shared, eventBusAgentLoop: false },
          hooks: {
            Notification: [
              {
                matcher: 'permission_prompt',
                hooks: [
                  { type: 'prompt', prompt: 'usage-timing-notification' },
                ],
              },
            ],
            PreToolUse: [
              {
                matcher: '^run_shell_command$',
                hooks: [
                  {
                    type: 'prompt',
                    prompt: 'usage-timing-hook-pre $ARGUMENTS',
                  },
                ],
              },
            ],
            PostToolUse: [
              {
                matcher: '^run_shell_command$',
                hooks: [
                  {
                    type: 'prompt',
                    prompt: 'usage-timing-hook-post $ARGUMENTS',
                  },
                ],
              },
            ],
          },
        }),
      );
      const model = await startFakeOpenAIServer(async ({ body }) => {
        const messages = body['messages'] as Array<{
          role: string;
          content: unknown;
        }>;
        const prompt = JSON.stringify(
          messages.findLast(({ role }) => role === 'user')?.content ?? '',
        );
        if (prompt.includes('usage-timing-notification')) {
          notificationStarted = true;
          await notificationFinished;
          return { model: 'usage-notification', content: '{"ok":true}' };
        }
        const hook = ['pre', 'post'].find((phase) =>
          prompt.includes(`usage-timing-hook-${phase}`),
        );
        if (hook) {
          const sibling = ['first', 'second'].find((side) =>
            prompt.includes(`parallel-${side}`),
          );
          if (hook === 'post' && sibling === 'first') {
            firstPostStatus = 'pending';
            if (capped) {
              await delay(250);
            } else {
              await Promise.race([
                secondPostFinished,
                delay(5_000, undefined, { ref: false }),
              ]);
            }
            firstPostStatus = 'finished';
          } else if (hook === 'post' && sibling === 'second') {
            firstPostStatusAtSecond = firstPostStatus;
            await delay(100);
            finishSecondPost();
          } else {
            await delay(250);
          }
          return {
            model: `usage-hook-${hook}${sibling ? `-${sibling}` : ''}`,
            content: '{"ok":true}',
          };
        }
        if (messages.some(({ role }) => role === 'tool'))
          return { content: 'Done.' };
        return {
          toolCalls: [
            fakeToolCall('exec', {
              source: prompt.includes('PARALLEL')
                ? `const result = await Promise.all([
                    tools.run_shell_command({ command: 'printf parallel-first', description: 'First parallel tool' }),
                    tools.run_shell_command({ command: 'sleep 0.25; printf parallel-second', description: 'Second parallel tool' }),
                  ]); text(result);`
                : prompt.includes('NESTED_NOTIFICATION')
                  ? `const result = await tools.run_shell_command({ command: 'touch nested-notification.txt', description: 'Create a test file' });
                     await new Promise((resolve) => setTimeout(resolve, 1300)); text(result.output);`
                  : prompt.includes('NESTED')
                    ? 'const result = await tools.run_shell_command({command: "sleep 0.15", description: "Wait briefly"}); text(result.output);'
                    : 'text("standalone");',
            }),
          ],
        };
      });
      let daemon: SpawnedDaemon | undefined;
      try {
        daemon = await spawnDaemon({
          workspaceCwd: workspace,
          bootTimeoutMs: 60_000,
          envDrop: [/^QWEN_/, /^OPENAI_/, /^https?_proxy$/i, /^all_proxy$/i],
          env: {
            QWEN_HOME: qwenHome,
            QWEN_RUNTIME_DIR: join(root, 'runtime'),
            QWEN_SERVE_NO_PERSISTENT_REGISTRATION: '1',
            QWEN_CODE_NO_RELAUNCH: 'true',
            QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
            QWEN_SANDBOX: 'false',
            OPENAI_API_KEY: 'local-fixture',
            OPENAI_BASE_URL: model.baseUrl,
            OPENAI_MODEL: 'fixture',
            QWEN_MODEL: 'fixture',
            NO_PROXY: '127.0.0.1,localhost',
            ...(capped ? { QWEN_CODE_MAX_TOOL_CONCURRENCY: '1' } : {}),
          },
        });
        const { client } = daemon;
        const prompts = capped
          ? ['PARALLEL']
          : [
              'STANDALONE',
              'NESTED',
              'NESTED_NOTIFICATION',
              ...(shared ? ['PARALLEL'] : []),
            ];
        for (const text of prompts) {
          const lateNotification = text === 'NESTED_NOTIFICATION';
          const { sessionId, clientId } = await client.createOrAttachSession({
            workspaceCwd: workspace,
            sessionScope: 'thread',
          });
          await client.setSessionApprovalMode(
            sessionId,
            lateNotification ? 'default' : 'yolo',
          );
          const reply = client.prompt(
            sessionId,
            { prompt: [{ type: 'text', text }] },
            AbortSignal.timeout(30_000),
            clientId,
          );
          if (lateNotification) {
            void reply.catch(() => {});
            const pending = await vi.waitFor(
              async () => {
                const status = await client.sessionStatus(sessionId, clientId);
                const interaction = status.pendingInteractions?.find(
                  (interaction) =>
                    interaction.options?.some(
                      ({ kind }) => kind === 'allow_once',
                    ),
                );
                expect(interaction).toBeDefined();
                expect(notificationStarted).toBe(true);
                return interaction!;
              },
              { timeout: 15_000 },
            );
            const allow = pending.options!.find(
              ({ kind }) => kind === 'allow_once',
            )!;
            expect(
              await client.respondToSessionPermission(
                sessionId,
                pending.requestId,
                { outcome: { outcome: 'selected', optionId: allow.optionId } },
                clientId,
              ),
            ).toBeTruthy();
          }
          const result = await reply;
          expect(result.stopReason).toBe('end_turn');
          const { models, tools } = await client.sessionStats(
            sessionId,
            clientId,
          );
          const exec = tools.byName['exec'];
          expect(exec).toMatchObject({ count: 1, success: 1 });
          const timing = exec?.timing;
          expect(timing?.attributedMs).toBeGreaterThan(0);
          expect(timing!.attributedMs + timing!.overlapMs).toBeLessThanOrEqual(
            exec!.durationMs,
          );
          if (lateNotification) {
            expect(models['usage-notification']).toBeUndefined();
            expect(tools.byName['run_shell_command']?.success).toBe(1);
            finishNotification();
            const settled = await vi.waitFor(
              async () => {
                const stats = await client.sessionStats(sessionId, clientId);
                expect(
                  stats.models['usage-notification']?.api.totalRequests,
                ).toBe(1);
                return stats.tools.byName['exec']!;
              },
              { timeout: 15_000 },
            );
            const addedOverlap = settled.timing!.overlapMs - timing!.overlapMs;
            expect(addedOverlap).toBeGreaterThanOrEqual(1_000);
            expect(settled.timing!.attributedMs).toBe(
              timing!.attributedMs - addedOverlap,
            );

            await client.closeSession(sessionId, clientId);
            const restored = await client.loadSession(sessionId, {
              workspaceCwd: workspace,
            });
            const replay = await client.sessionStats(
              sessionId,
              restored.clientId,
            );
            expect(replay.tools.byName['exec']).toEqual(settled);
          } else if (text === 'NESTED') {
            const shell = tools.byName['run_shell_command'];
            expect(shell).toMatchObject({ count: 1, success: 1 });
            const preHook = models['usage-hook-pre']?.api;
            const postHook = models['usage-hook-post']?.api;
            for (const api of [preHook, postHook]) {
              expect(api?.totalRequests).toBe(1);
              expect(api?.totalLatencyMs).toBeGreaterThanOrEqual(250);
            }
            // The shared scheduler starts the child timer after PreToolUse.
            const shellOverlap =
              postHook!.totalLatencyMs + (shared ? 0 : preHook!.totalLatencyMs);
            expect(shell!.timing).toEqual({
              overlapMs: shellOverlap,
              attributedMs: shell!.durationMs - shellOverlap,
            });
            expect(shell!.timing!.attributedMs).toBeGreaterThan(0);
            expect(timing!.overlapMs).toBe(
              shell!.durationMs + (shared ? preHook!.totalLatencyMs : 0),
            );
          } else if (text === 'PARALLEL') {
            const shell = tools.byName['run_shell_command'];
            expect(shell).toMatchObject({ count: 2, success: 2 });
            expect(firstPostStatusAtSecond).toBe(
              capped ? 'finished' : 'pending',
            );
            const [preFirst, preSecond, postFirst, postSecond] = [
              'pre-first',
              'pre-second',
              'post-first',
              'post-second',
            ].map((hook) => models[`usage-hook-${hook}`]?.api);
            for (const api of [preFirst, preSecond, postFirst, postSecond]) {
              expect(api?.totalRequests).toBe(1);
              expect(api?.totalLatencyMs).toBeGreaterThan(0);
            }
            // The first shell's raw duration contains the second shell's pre
            // hook. With the cap, the second shell queues through the first
            // shell's post hook. During concurrent execution each post hook
            // only belongs to its own shell call.
            const shellOverlap =
              preSecond!.totalLatencyMs +
              postFirst!.totalLatencyMs * (capped ? 2 : 1) +
              postSecond!.totalLatencyMs;
            expect(shell!.timing).toEqual({
              overlapMs: shellOverlap,
              attributedMs: shell!.durationMs - shellOverlap,
            });
          } else {
            expect(timing!.overlapMs).toBe(0);
            expect(models['usage-hook-pre']).toBeUndefined();
            expect(models['usage-hook-post']).toBeUndefined();
          }
        }
      } finally {
        finishNotification();
        try {
          await daemon?.dispose();
        } finally {
          await model.close();
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
    120_000,
  );
});
