/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  writeWorkspaceSettings,
  type SpawnedDaemon,
} from './_daemon-harness.js';

const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  ) ||
  !fs.existsSync(DEFAULT_CLI_BIN);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  label: string,
  check: () => Promise<boolean> | boolean,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function findNamedFile(
  dir: string,
  name: string,
  suffix = '',
): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const candidate = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findNamedFile(candidate, name, suffix);
      if (found) return found;
    } else if (entry.name === `${name}${suffix}`) {
      return candidate;
    }
  }
  return undefined;
}

interface RegistrySnapshot {
  file: string;
  data: {
    tasks?: Array<Record<string, unknown>>;
    pendingNotifications?: Array<Record<string, unknown>>;
  };
}

function findRegistrySnapshot(home: string): RegistrySnapshot {
  const root = path.join(home, '.qwen', 'serve', 'sub-session-tasks');
  const visit = (dir: string): string | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const candidate = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = visit(candidate);
        if (found) return found;
      } else if (entry.name.endsWith('.json')) {
        return candidate;
      }
    }
    return undefined;
  };
  const file = visit(root);
  if (!file) throw new Error(`no registry file under ${root}`);
  return {
    file,
    data: JSON.parse(fs.readFileSync(file, 'utf8')) as RegistrySnapshot['data'],
  };
}

async function killDaemonHard(daemon: SpawnedDaemon): Promise<void> {
  const child = daemon.daemon;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await Promise.race([exited, sleep(5_000)]);
}

function deliveryRecordCount(transcript: string, taskId: string): number {
  let count = 0;
  for (const line of transcript.split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line) as {
        type?: unknown;
        subtype?: unknown;
        systemPayload?: { taskId?: unknown };
      };
      if (
        record.type === 'system' &&
        record.subtype === 'background_notification_delivery' &&
        record.systemPayload?.taskId === taskId
      ) {
        count += 1;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return count;
}

describe('qwen serve sub-session task registry (real daemon, isolated HOME)', () => {
  it.skipIf(SKIP)(
    'recovers tasks after SIGKILL, answers wait queries, and redelivers completions idempotently',
    async () => {
      const root = fs.realpathSync(
        fs.mkdtempSync(path.join(tmpdir(), 'qwen-ss-registry-')),
      );
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      writeWorkspaceSettings(home, {
        security: {
          auth: { selectedType: 'openai' },
          folderTrust: { enabled: false },
        },
        memory: E2E_MEMORY_SETTINGS_DEFAULTS,
        model: { skipNextSpeakerCheck: true },
        general: { chatRecording: true },
        telemetry: { enabled: false },
        ui: { enableFollowupSuggestions: false },
      });

      const evidenceDir = process.env['S2_EVIDENCE_DIR'];
      if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
      const evidence = (step: string, data: Record<string, unknown>) => {
        if (!evidenceDir) return;
        fs.appendFileSync(
          path.join(evidenceDir, 'evidence.jsonl'),
          `${JSON.stringify({ step, at: new Date().toISOString(), ...data })}\n`,
        );
      };

      const heldReleases: Array<() => void> = [];
      const notifications: string[] = [];
      let latestToolResult: string | undefined;
      let waitTaskId: string | undefined;
      let childAnswerRequests = 0;
      let runningChildRequests = 0;

      const model = await startFakeOpenAIServer(
        ({ body }) => {
          const messages = body['messages'] as Array<{
            role: string;
            content: unknown;
          }>;
          const last = messages.at(-1);
          if (!last) return { content: 'done' };
          const text = JSON.stringify(last.content ?? '');
          if (last.role === 'tool') {
            latestToolResult = text;
            return { content: 'done' };
          }
          if (last.role !== 'user') return { content: 'done' };
          if (text.includes('<task-notification>')) {
            notifications.push(text);
            return { content: 'notification acknowledged' };
          }
          if (text.includes('child-complete-task')) {
            childAnswerRequests += 1;
            return { content: 'child-answer-9137' };
          }
          if (text.includes('child-running-task')) {
            runningChildRequests += 1;
            let release!: () => void;
            const hold = new Promise<void>((resolve) => {
              release = resolve;
            });
            heldReleases.push(release);
            return {
              contentChunks: ['working'],
              holdAfterChunks: 1,
              holdUntil: hold,
            };
          }
          if (text.includes('delegate-sent-complete')) {
            return {
              toolCalls: [
                fakeToolCall('create_sub_session', {
                  prompt: 'child-complete-task',
                  completion: 'sent',
                  name: 'completed-child',
                }),
              ],
            };
          }
          if (text.includes('delegate-sent-running')) {
            return {
              toolCalls: [
                fakeToolCall('create_sub_session', {
                  prompt: 'child-running-task',
                  completion: 'sent',
                  name: 'running-child',
                }),
              ],
            };
          }
          if (text.includes('wait-recovered-complete') && waitTaskId) {
            return {
              toolCalls: [
                fakeToolCall('wait_sub_sessions', {
                  taskIds: [waitTaskId],
                  timeoutMs: 0,
                }),
              ],
            };
          }
          return { content: 'done' };
        },
        { listenHost: '127.0.0.1', baseUrlHost: '127.0.0.1' },
      );

      const daemons: SpawnedDaemon[] = [];
      const startDaemon = async (): Promise<SpawnedDaemon> => {
        const daemon = await spawnDaemon({
          workspaceCwd: workspace,
          bootTimeoutMs: 60_000,
          extraArgs: [
            '--chat-recording',
            '--session-reap-interval-ms',
            '0',
            '--session-idle-timeout-ms',
            '600000',
            '--rate-limit-prompt',
            '0',
            '--rate-limit-window-ms',
            '1',
          ],
          envDrop: [/^(QWEN|OPENAI)_/, /^(HTTPS?_PROXY|ALL_PROXY)$/i],
          env: {
            HOME: home,
            QWEN_HOME: path.join(home, '.qwen'),
            QWEN_SANDBOX: 'false',
            QWEN_CODE_NO_RELAUNCH: 'true',
            QWEN_CODE_MODELS_DEV_REFRESH: 'off',
            OPENAI_API_KEY: 'local-fixture',
            OPENAI_BASE_URL: model.baseUrl,
            OPENAI_MODEL: 'fixture',
            QWEN_MODEL: 'fixture',
            NO_PROXY: '127.0.0.1,localhost',
          },
        });
        daemons.push(daemon);
        await waitFor(
          'daemon runtime ready',
          async () => {
            const response = await fetch(`${daemon.base}/sessions/recovery`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${daemon.token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ workspaces: [workspace] }),
            });
            const body = (await response.json().catch(() => ({}))) as {
              code?: unknown;
            };
            return !(
              response.status === 503 && body.code === 'daemon_runtime_starting'
            );
          },
          60_000,
        );
        return daemon;
      };

      try {
        const first = await startDaemon();
        const parent = await first.client.createOrAttachSession({
          sessionScope: 'thread',
        });
        const parentSessionId = parent.sessionId;
        const parentClientId = parent.clientId;
        await first.client.setSessionApprovalMode(parentSessionId, 'yolo');
        const tasks = async (daemon: SpawnedDaemon, clientId?: string) => {
          const { subSessions } = await daemon.client.sessionTasks(
            parentSessionId,
            clientId ?? parentClientId,
            { includeSubSessions: true },
          );
          return subSessions ?? [];
        };
        const prompt = async (
          daemon: SpawnedDaemon,
          text: string,
          clientId?: string,
        ) => {
          latestToolResult = undefined;
          const result = await daemon.client.prompt(
            parentSessionId,
            { prompt: [{ type: 'text', text }] },
            AbortSignal.timeout(120_000),
            clientId,
          );
          expect(result.stopReason).toBe('end_turn');
          return latestToolResult;
        };

        await prompt(first, 'delegate-sent-complete', parentClientId);
        await expect
          .poll(tasks.bind(null, first), { timeout: 30_000 })
          .toContainEqual(
            expect.objectContaining({
              sessionId: expect.any(String),
              status: 'completed',
            }),
          );
        const completedTask = (await tasks(first)).find(
          (task) => task.status === 'completed',
        );
        expect(completedTask).toBeTruthy();
        waitTaskId = completedTask!.id;

        await prompt(first, 'delegate-sent-running', parentClientId);
        await expect
          .poll(tasks.bind(null, first), { timeout: 30_000 })
          .toContainEqual(
            expect.objectContaining({
              id: expect.any(String),
              status: 'running',
            }),
          );
        const beforeRestart = await tasks(first);
        evidence('before_restart', {
          tasks: beforeRestart.map((task) => ({
            id: task.id,
            sessionId: task.sessionId,
            status: task.status,
          })),
          modelRequests: model.requests.length,
        });

        await killDaemonHard(first);
        for (const release of heldReleases.splice(0)) release();
        await sleep(300);

        const second = await startDaemon();
        const reattached = await second.client.resumeSession(parentSessionId, {
          workspaceCwd: workspace,
        });
        const secondClientId = reattached.clientId;
        expect(secondClientId).toBeTypeOf('string');
        const recovered = await tasks(second, secondClientId);
        expect(recovered).toHaveLength(2);
        const completedRecovered = recovered.find(
          (task) => task.id === completedTask!.id,
        );
        const interruptedRecovered = recovered.find(
          (task) => task.id !== completedTask!.id,
        );
        expect(completedRecovered).toMatchObject({
          id: completedTask!.id,
          status: 'completed',
        });
        expect(interruptedRecovered).toMatchObject({
          status: 'interrupted',
          waitingForInput: false,
        });
        expect(recovered.some((task) => task.status === 'failed')).toBe(false);
        expect(childAnswerRequests).toBe(1);
        expect(runningChildRequests).toBe(1);

        const snapshotAfterRestart = findRegistrySnapshot(home);
        const registryText = fs.readFileSync(snapshotAfterRestart.file, 'utf8');
        expect(registryText).not.toContain('child-answer-9137');
        expect(registryText).not.toContain('child-complete-task');
        expect(registryText).not.toContain('child-running-task');
        expect(registryText).not.toContain('"prompt"');
        evidence('after_restart', {
          tasks: recovered.map((task) => ({
            id: task.id,
            status: task.status,
            waitingForInput: task.waitingForInput,
          })),
          registryFile: path.basename(snapshotAfterRestart.file),
          childAnswerRequests,
          runningChildRequests,
        });

        const waitResult = await prompt(
          second,
          'wait-recovered-complete',
          secondClientId!,
        );
        expect(waitResult).toBeTruthy();
        const waitContent = JSON.parse(waitResult!) as Array<{
          type?: unknown;
          text?: unknown;
        }>;
        const waitText =
          typeof waitContent[0]?.text === 'string' ? waitContent[0].text : '';
        expect(waitText).toContain('"status":"completed"');
        expect(waitText).toContain('"resultUnavailable":true');
        expect(waitText).not.toContain('child-answer-9137');
        expect(childAnswerRequests).toBe(1);
        evidence('wait_query_after_restart', {
          containsCompleted: waitText.includes('"status":"completed"'),
          containsResultUnavailable: waitText.includes(
            '"resultUnavailable":true',
          ),
          containsResultBody: waitText.includes('child-answer-9137'),
        });

        await second.dispose();
        const snapshotForSeed = findRegistrySnapshot(home);
        const raw = JSON.parse(
          fs.readFileSync(snapshotForSeed.file, 'utf8'),
        ) as {
          tasks: Array<Record<string, unknown>>;
          pendingNotifications: Array<Record<string, unknown>>;
        };
        const completedEntry = raw.tasks.find(
          (task) => task['id'] === completedTask!.id,
        );
        expect(completedEntry).toBeTruthy();
        const pending = {
          recordId: completedEntry!['recordId'],
          taskId: completedEntry!['id'],
          target: {
            sessionId: completedEntry!['sessionId'],
            workspaceCwd: completedEntry!['workspaceCwd'],
            ...(completedEntry!['daemonLink'] !== undefined
              ? { daemonLink: completedEntry!['daemonLink'] }
              : {}),
            ...(completedEntry!['workspaceId'] !== undefined
              ? { workspaceId: completedEntry!['workspaceId'] }
              : {}),
            ...(completedEntry!['workspaceGeneration'] !== undefined
              ? { workspaceGeneration: completedEntry!['workspaceGeneration'] }
              : {}),
          },
          notification: {
            displayText: `Sub-session ${String(completedEntry!['sessionId']).slice(0, 8)} completed.`,
            modelText:
              `<task-notification><task-id>${String(completedEntry!['id'])}</task-id>` +
              '<status>completed</status>' +
              '<summary>Sub-session completed.</summary>' +
              `<session-link>qwen-session://${String(completedEntry!['sessionId'])}</session-link>` +
              '<result>seeded-recover-result-9137</result></task-notification>',
            taskId: completedEntry!['id'],
            status: 'completed',
            kind: 'agent',
            label: completedEntry!['label'],
            fromSession: {
              sessionId: completedEntry!['sessionId'],
              workspaceCwd: completedEntry!['workspaceCwd'],
            },
          },
          createdAt: Date.now(),
        };
        raw.pendingNotifications = [pending];
        fs.writeFileSync(snapshotForSeed.file, JSON.stringify(raw, null, 2));

        const third = await startDaemon();
        try {
          await waitFor(
            'pending completion cleared after restart',
            () => {
              const snapshot = findRegistrySnapshot(home);
              return (
                (snapshot.data.pendingNotifications?.length ?? 0) === 0 &&
                notifications.length >= 1
              );
            },
            30_000,
          );
        } catch (error) {
          const pendingState = findRegistrySnapshot(home);
          const diagnostic = {
            error: error instanceof Error ? error.message : String(error),
            notifications: notifications.length,
            pendingCount: pendingState.data.pendingNotifications?.length ?? 0,
            registry: pendingState.data,
            stderr: third.stderrBuf.value,
            stdout: third.stdoutBuf.value,
          };
          fs.writeFileSync(
            path.join(evidenceDir ?? root, 'third-daemon-diagnostic.json'),
            JSON.stringify(diagnostic, null, 2),
          );
          throw new Error(
            `pending completion not cleared: ${diagnostic.error}; pending=${diagnostic.pendingCount}; notifications=${diagnostic.notifications}; stderr=${diagnostic.stderr}`,
          );
        }
        await waitFor(
          'parent transcript records one delivery',
          () => {
            const transcriptPath = findNamedFile(
              path.join(home, '.qwen'),
              parentSessionId,
              '.jsonl',
            );
            if (!transcriptPath) return false;
            return (
              deliveryRecordCount(
                fs.readFileSync(transcriptPath, 'utf8'),
                String(completedTask!.id),
              ) === 1
            );
          },
          60_000,
        );
        await sleep(1000);
        expect(notifications).toHaveLength(1);
        expect(notifications[0]).toContain('seeded-recover-result-9137');
        evidence('first_redelivery', {
          pendingCleared: true,
          notificationTurns: notifications.length,
          completedTaskId: completedTask!.id,
        });

        await third.dispose();
        const snapshotForReplay = findRegistrySnapshot(home);
        const replayRaw = JSON.parse(
          fs.readFileSync(snapshotForReplay.file, 'utf8'),
        ) as {
          tasks: Array<Record<string, unknown>>;
          pendingNotifications: Array<Record<string, unknown>>;
        };
        replayRaw.pendingNotifications = [pending];
        fs.writeFileSync(
          snapshotForReplay.file,
          JSON.stringify(replayRaw, null, 2),
        );

        await startDaemon();
        await waitFor(
          'duplicate pending completion acknowledged',
          () =>
            (findRegistrySnapshot(home).data.pendingNotifications?.length ??
              0) === 0,
          60_000,
        );
        await sleep(1500);
        expect(notifications).toHaveLength(1);
        const transcriptPath = findNamedFile(
          path.join(home, '.qwen'),
          parentSessionId,
          '.jsonl',
        );
        expect(transcriptPath).toBeTruthy();
        expect(
          deliveryRecordCount(
            fs.readFileSync(transcriptPath!, 'utf8'),
            String(completedTask!.id),
          ),
        ).toBe(1);
        expect(childAnswerRequests).toBe(1);
        expect(runningChildRequests).toBe(1);
        evidence('duplicate_redelivery', {
          pendingCleared: true,
          notificationTurns: notifications.length,
          deliveryRecords: deliveryRecordCount(
            fs.readFileSync(transcriptPath!, 'utf8'),
            String(completedTask!.id),
          ),
          childAnswerRequests,
          runningChildRequests,
        });
      } finally {
        for (const release of heldReleases.splice(0)) release();
        for (const daemon of daemons) {
          await daemon.dispose().catch(() => undefined);
        }
        await model.close().catch(() => undefined);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
