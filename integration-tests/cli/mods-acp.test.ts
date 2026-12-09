/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mods in ACP sessions, on the built CLI over `--acp`: each session loads its
 * own Mods, hears its session and turn events on either agent loop, calls the
 * model and the store, and sends its log lines to the client as
 * `qwen/notify/session/mod-log`.
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { removeScratchDir } from '../scratch-dir.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

type Message = { role: string; content?: unknown };
const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? '').join('\n')
      : '';

const cases = [
  {
    name: 'runs session-local Mods and reports turn outcomes',
    scenario: 'all',
  },
  {
    name: 'excludes /clear from the outgoing and reopened Mod transcript',
    scenario: 'clear',
  },
  {
    name: 'reads a recovered notice once across reopens',
    scenario: 'notification-restore',
  },
  {
    name: 'reads a recovered notice once across reopens after compression',
    scenario: 'compressed-notification-restore',
  },
  {
    name: 'excludes a completed ACP /docs with a stored text attachment',
    scenario: 'docs',
  },
  {
    name: 'excludes ACP /goal status',
    scenario: 'goal-status',
  },
  {
    name: 'preserves authored mid-turn text and hides attachment bodies',
    scenario: 'inline-attachment',
  },
] as const;

describe.each([false, true])('Mods in an ACP session (shared=%s)', (shared) => {
  let server: FakeOpenAIServer | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (scratch) await removeScratchDir(scratch);
    scratch = undefined;
  });

  async function runScenario(scenario: (typeof cases)[number]['scenario']) {
    const restoreNotification =
      scenario === 'notification-restore' ||
      scenario === 'compressed-notification-restore';
    scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-acp-'));
    const workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const qwenHome = join(home, '.qwen');
    const plugin = join(scratch, 'acp-probe');
    for (const directory of [
      workspace,
      qwenHome,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(workspace, 'notes.txt'), 'Notes for the second turn.');
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true, unifiedAgentLoop: shared },
      general: { enableAutoUpdate: false, chatRecording: true },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      model: {
        skipNextSpeakerCheck: true,
        sessionTokenLimit: 9_000,
        // The Goal scenario's third tool call crosses the cap and ends its
        // turn with an error.
        maxToolCallsPerTurn: 2,
      },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'acp-probe',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    // `turns` lives in the module, so each session's worker counts its own.
    writeFileSync(
      join(plugin, 'hooks/register.js'),
      `let turns = 0;
      async function logLastRow($, label) {
        const rows = await $.session.messages({ last: 1 });
        $.ui.log(label + ' ' + JSON.stringify(rows.map(({ role, text }) => [role, text])));
      }
      export function register(on) {
        on('tool.call', ($, e, next) => next(e));
        on('session.start', async ($, e, next) => {
          $.ui.log('start ' + e.surface + ' ' + e.isInteractive + ' '
            + JSON.stringify(await $.session.surfaces()));
          if (${scenario === 'clear'}) await logLastRow($, 'start transcript');
          return next(e);
        });
        on('turn.start', async ($, e, next) => {
          $.ui.log('turn.start ' + e.text);
          if (e.text === 'Abort after first chunk') {
            await $.model.complete({ model: 'sonnet', prompt: 'Wait for first chunk' });
            await $.turn.abort({ turnId: e.turnId });
          }
          return next(e);
        });
        on('session.end', async ($, e, next) => {
          $.ui.log('end ' + e.reason);
          if (${scenario === 'clear'} && e.reason === 'clear') await logLastRow($, 'end transcript');
          return next(e);
        });
        on('turn.complete', async ($, e, next) => {
          await next(e);
          if (e.reason !== 'answer') return { text: 'ended ' + e.reason };
          // Each session reads its own transcript.
          $.ui.log('prompts ' + (await $.session.messages())
            .filter((row) => row.role === 'user' && !row.toolResults)
            .map((row) => row.text).join(' | '));
          if (${restoreNotification} && e.answer !== 'Answer 1') {
            const rows = await $.session.messages({ last: 100 });
            const anchor = rows.find((row) => row.role === 'assistant' && row.text === 'Answer 1');
            const page = await $.session.messages({ after: anchor.uuid });
            $.ui.log('reopened page ' + JSON.stringify(page.map((row) => row.text)));
          }
          const r = await $.model.complete({ model: 'sonnet', prompt: 'Summarize: ' + e.answer });
          await $.store.set('last', e.answer);
          return { text: 'turn ' + ++turns + ': ' + e.answer + ' / '
            + (r.isAnswered ? r.text : r.reason) + ' / ' + (await $.store.get('last')) };
        });
      }`,
    );

    let onFirstChunk!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      onFirstChunk = resolve;
    });
    let releaseStream!: () => void;
    const heldStream = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let answered = 0;
    const goalSteer = 'Check the fixture during the active Goal';
    let testingGoal = false;
    let automaticGoalStarted = false;
    let goalToolAttempts = 0;
    const inlinePrompt = 'Read the fixture first.';
    const inlineSteer = 'Also review the agenda. File: title of my note';
    const inlineUri = 'attachment:///agenda.txt';
    const inlineBody = 'Agenda item: compare the sample trends.';
    const authoredUri = 'file:///draft.txt';
    const authoredBody = 'Add an example to the introduction.';
    const quotedBody = 'The illustration goes between the file-format lines.';
    let inlineToolIssued = false;
    let inlineAttachmentDelivered = false;
    server = await startFakeOpenAIServer(async ({ body }) => {
      const messages = (body['messages'] ?? []) as Message[];
      const last = text(
        messages.filter((m) => m.role === 'user').at(-1)?.content,
      );
      if (last === 'Wait for first chunk') {
        await firstChunk;
        return { content: 'Chunk received.' };
      }
      if (last.startsWith('Summarize: ')) return { content: 'SUMMARY' };
      if (testingGoal && body['stream'] === true) {
        if (
          !messages.some((message) => text(message.content).includes(goalSteer))
        ) {
          automaticGoalStarted = true;
          await heldStream;
          return { content: 'Automatic Goal response.' };
        }
        if (++goalToolAttempts > 3)
          return { content: 'Unexpected extra round.' };
        return {
          toolCalls: [
            fakeToolCall('read_file', {}, `goal_read_${goalToolAttempts}`),
          ],
        };
      }
      if (body['stream'] === true && last.includes('Abort after first chunk'))
        return {
          contentChunks: ['Abort marker.', 'This chunk should not arrive.'],
          holdAfterChunks: 1,
          holdUntil: heldStream,
        };
      if (body['stream'] === true && last.includes('Seed token count'))
        return {
          content: 'Token count recorded.',
          usage: {
            prompt_tokens: 15_000,
            completion_tokens: 2,
            total_tokens: 15_002,
          },
        };
      // The second prompt reads a file first: its turn has two responses,
      // and the answer is the last one's.
      if (
        body['stream'] === true &&
        ((last.includes('Hello two') && messages.at(-1)?.role !== 'tool') ||
          (scenario === 'inline-attachment' &&
            last.includes(inlinePrompt) &&
            !inlineToolIssued))
      ) {
        inlineToolIssued = true;
        return {
          toolCalls: [
            fakeToolCall(
              'read_file',
              { file_path: join(workspace, 'notes.txt') },
              'call_read',
            ),
          ],
        };
      }
      return body['stream'] === true
        ? { content: `Answer ${++answered}` }
        : { content: '{}' };
    });
    const env = {
      PATH: process.env['PATH'],
      TMPDIR: process.env['TMPDIR'],
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_SANDBOX: 'false',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      ...((scenario === 'docs' ||
        scenario === 'goal-status' ||
        restoreNotification) && {
        QWEN_DISABLE_AUTO_TITLE: '1',
      }),
      QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: shared ? '1' : '0',
      OPENAI_API_KEY: 'fixture',
      OPENAI_BASE_URL: server.baseUrl,
      OPENAI_MODEL: 'fixture',
      QWEN_MODEL: 'fixture',
    };
    await run(
      process.execPath,
      [bundle, 'extensions', 'install', plugin, '--consent'],
      { cwd: workspace, env, timeout: 120_000 },
    );

    const children: ReturnType<typeof spawn>[] = [];
    let stderr = '';
    const logs: Array<{ sessionId: string; plugin: string; text: string }> = [];
    const agentMessages: string[] = [];
    const goalUpdates: unknown[] = [];
    function openClient() {
      const child = spawn(process.execPath, [bundle, '--acp'], {
        cwd: workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      children.push(child);
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const client = new ClientSideConnection(
        () => ({
          sessionUpdate: async ({ update }) => {
            if (update._meta?.['goalState'] !== undefined)
              goalUpdates.push(update._meta['goalState']);
            if (
              update.sessionUpdate === 'agent_message_chunk' &&
              update.content.type === 'text'
            ) {
              agentMessages.push(update.content.text);
              if (update.content.text === 'Abort marker.') onFirstChunk();
            }
          },
          requestPermission: async () => ({
            outcome: { outcome: 'cancelled' },
          }),
          extNotification: async (method, params) => {
            if (method === 'qwen/notify/session/mod-log')
              logs.push(params as (typeof logs)[number]);
          },
          ...(scenario === 'inline-attachment' && {
            extMethod: async (method: string) => {
              if (
                method !== 'craft/drainMidTurnQueue' ||
                !inlineToolIssued ||
                inlineAttachmentDelivered
              )
                return { items: [] };
              inlineAttachmentDelivered = true;
              return {
                items: [
                  {
                    displayText: 'Draft notes',
                    content: [
                      { type: 'text', text: `Review @${authoredUri}` },
                      {
                        type: 'text',
                        text: `File: ${authoredUri}\n${authoredBody}`,
                      },
                    ],
                  },
                  {
                    displayText: 'Example format',
                    content: [
                      { type: 'text', text: 'Here is a quote of the format:' },
                      {
                        type: 'text',
                        text: '\n--- Content from referenced files ---',
                      },
                      { type: 'text', text: quotedBody },
                      { type: 'text', text: '\n--- End of content ---' },
                    ],
                  },
                  {
                    displayText: inlineSteer,
                    content: [
                      { type: 'text', text: inlineSteer },
                      {
                        type: 'resource',
                        resource: {
                          uri: inlineUri,
                          mimeType: 'text/plain',
                          text: inlineBody,
                        },
                      },
                    ],
                  },
                ],
              };
            },
          }),
        }),
        ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
        ),
      );
      return { child, client };
    }
    async function closeChild(child: (typeof children)[number]) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((done) => {
        const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
        child.once('close', () => {
          clearTimeout(timeout);
          done();
        });
        child.stdin?.end();
        child.kill('SIGTERM');
      });
    }
    async function reopenSession(sessionId: string) {
      const reopened = openClient();
      await reopened.client.initialize({
        protocolVersion: 1,
        clientCapabilities: {},
      });
      await reopened.client.loadSession({
        sessionId,
        cwd: workspace,
        mcpServers: [],
      });
      return reopened;
    }
    const { child, client } = openClient();
    // The turn's note: its answer, the model call's and the stored one.
    const note = (turn: number) =>
      expect.stringMatching(
        new RegExp(`^acp-probe: turn ${turn}: (Answer \\d+) / SUMMARY / \\1$`),
      );
    const of = (sessionId: string) =>
      logs
        .filter((log) => log.sessionId === sessionId)
        .map((log) => `${log.plugin}: ${log.text}`);
    try {
      await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
      const first = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const promptFirst = (text: string) =>
        client.prompt({
          sessionId: first.sessionId,
          prompt: [{ type: 'text', text }],
        });
      // The ACP prompt can resolve while the Mod is still summarizing its answer.
      const waitForFirstTurnHook = () =>
        vi.waitFor(() => expect(of(first.sessionId)).toContainEqual(note(1)), {
          timeout: 30_000,
        });
      if (scenario === 'clear') {
        expect((await promptFirst('Before clear')).stopReason, stderr).toBe(
          'end_turn',
        );
        expect((await promptFirst('/clear')).stopReason, stderr).toBe(
          'end_turn',
        );
        const endRow = () =>
          of(first.sessionId).find((log) =>
            log.startsWith('acp-probe: end transcript '),
          );
        await vi.waitFor(() => expect(endRow()).toBeDefined());
        expect
          .soft(endRow())
          .toBe('acp-probe: end transcript [["assistant","Answer 1"]]');

        await closeChild(child);
        const reloadedLogOffset = logs.length;
        const { client: reloadClient } = await reopenSession(first.sessionId);
        const afterReload = await reloadClient.prompt({
          sessionId: first.sessionId,
          prompt: [{ type: 'text', text: 'After reload' }],
        });
        expect(afterReload.stopReason, stderr).toBe('end_turn');
        const reopenedRow = () =>
          logs
            .slice(reloadedLogOffset)
            .find(
              (log) =>
                log.sessionId === first.sessionId &&
                log.text.startsWith('start transcript '),
            )?.text;
        await vi.waitFor(() => expect(reopenedRow()).toBeDefined());
        expect(reopenedRow()).toBe(
          'start transcript [["assistant","Answer 1"]]',
        );
        return;
      }
      if (restoreNotification) {
        expect((await promptFirst('Before reload')).stopReason, stderr).toBe(
          'end_turn',
        );
        await waitForFirstTurnHook();
        await closeChild(child);

        // Leave the transcript in the state reached when the process exits
        // after persisting the notification but before its turn takes it.
        const entry = readdirSync(join(scratch, 'runtime'), {
          recursive: true,
          withFileTypes: true,
        }).find((entry) => entry.name === `${first.sessionId}.jsonl`)!;
        const transcript = join(entry.parentPath, entry.name);
        const previous = JSON.parse(
          readFileSync(transcript, 'utf8').trimEnd().split('\n').at(-1)!,
        ) as { uuid: string };
        const notification = 'The fixture background task finished.';
        const noticeUuid = randomUUID();
        appendFileSync(
          transcript,
          JSON.stringify({
            uuid: noticeUuid,
            parentUuid: previous.uuid,
            sessionId: first.sessionId,
            timestamp: new Date().toISOString(),
            cwd: workspace,
            type: 'user',
            subtype: 'notification',
            provenance: 'system',
            notificationAwaitingDelivery: true,
            message: { role: 'user', parts: [{ text: notification }] },
            systemPayload: {
              displayText: notification,
              backgroundTask: {
                taskId: 'fixture-task',
                kind: 'agent',
                status: 'completed',
              },
            },
          }) + '\n',
        );
        if (scenario === 'compressed-notification-restore') {
          appendFileSync(
            transcript,
            JSON.stringify({
              uuid: randomUUID(),
              parentUuid: noticeUuid,
              sessionId: first.sessionId,
              timestamp: new Date().toISOString(),
              cwd: workspace,
              type: 'system',
              subtype: 'chat_compression',
              systemPayload: {
                info: {
                  compressionStatus: 1,
                  originalTokenCount: 100,
                  newTokenCount: 20,
                },
                compressedHistory: [
                  { role: 'user', parts: [{ text: 'Conversation summary.' }] },
                  { role: 'model', parts: [{ text: 'Understood.' }] },
                ],
              },
            }) + '\n',
          );
        }

        const expectedPage = [notification];
        for (const turn of [2, 3]) {
          const reopened = await reopenSession(first.sessionId);
          const prompt = `After reload ${turn}`;
          const requestOffset = server.requests.length;
          const logOffset = logs.length;
          const response = await reopened.client.prompt({
            sessionId: first.sessionId,
            prompt: [{ type: 'text', text: prompt }],
          });
          expect(response.stopReason, stderr).toBe('end_turn');
          const modelText = server.requests
            .slice(requestOffset)
            .map(({ body }) =>
              ((body['messages'] ?? []) as Message[])
                .filter((message) => message.role === 'user')
                .map((message) => text(message.content))
                .join('\n'),
            )
            .find((value) => value.includes(prompt));
          expect(modelText?.split(notification)).toHaveLength(2);
          if (scenario === 'compressed-notification-restore') {
            expect(modelText).toContain('Conversation summary.');
          }
          expectedPage.push(prompt, `Answer ${turn}`);
          const reopenedPage = () =>
            logs
              .slice(logOffset)
              .find(
                (log) =>
                  log.sessionId === first.sessionId &&
                  log.text.startsWith('reopened page '),
              )?.text;
          await vi.waitFor(() => expect(reopenedPage()).toBeDefined(), {
            timeout: 30_000,
          });
          expect(reopenedPage()).toBe(
            `reopened page ${JSON.stringify(expectedPage)}`,
          );
          await closeChild(reopened.child);
        }
        expect(
          readFileSync(transcript, 'utf8')
            .trimEnd()
            .split('\n')
            .filter((line) =>
              line.includes('"subtype":"background_notification_delivery"'),
            ),
        ).toHaveLength(1);
        return;
      }
      if (scenario === 'docs') {
        expect((await promptFirst('Before docs')).stopReason, stderr).toBe(
          'end_turn',
        );
        await waitForFirstTurnHook();
        const requestOffset = server.requests.length;
        const messageOffset = agentMessages.length;
        const textPath = join(workspace, 'notes.txt');
        const docs = await client.prompt({
          sessionId: first.sessionId,
          prompt: [
            { type: 'text', text: '/docs' },
            {
              type: 'resource',
              resource: {
                uri: 'attachment:///notes.txt',
                mimeType: 'text/plain',
                text: 'Notes for the second turn.',
              },
              _meta: { 'qwen.daemon.attachmentPath': textPath },
            },
          ],
        });
        expect(docs.stopReason, stderr).toBe('end_turn');
        await vi.waitFor(() =>
          expect(agentMessages.slice(messageOffset)).toContainEqual(
            expect.stringMatching(/^Qwen Code documentation: https:\/\//),
          ),
        );
        expect(server.requests.slice(requestOffset)).toEqual([]);
        expect((await promptFirst('After docs')).stopReason, stderr).toBe(
          'end_turn',
        );
        const resumedPrompts = () =>
          of(first.sessionId).find(
            (log) =>
              log.startsWith('acp-probe: prompts ') &&
              log.endsWith('After docs'),
          );
        await vi.waitFor(() => expect(resumedPrompts()).toBeDefined());
        expect(resumedPrompts()).toBe(
          'acp-probe: prompts Before docs | After docs',
        );
        return;
      }
      if (scenario === 'goal-status') {
        expect((await promptFirst('Before status')).stopReason, stderr).toBe(
          'end_turn',
        );
        await waitForFirstTurnHook();
        const requestOffset = server.requests.length;
        const goalOffset = goalUpdates.length;
        expect((await promptFirst('/goal')).stopReason, stderr).toBe(
          'end_turn',
        );
        await vi.waitFor(() =>
          expect(goalUpdates.slice(goalOffset)).toContainEqual(
            expect.objectContaining({ activity: 'idle', goal: null }),
          ),
        );
        expect(server.requests.slice(requestOffset)).toEqual([]);
        expect((await promptFirst('After status')).stopReason, stderr).toBe(
          'end_turn',
        );
        const prompts = () =>
          of(first.sessionId).find(
            (log) =>
              log.startsWith('acp-probe: prompts ') &&
              log.endsWith('After status'),
          );
        await vi.waitFor(() => expect(prompts()).toBeDefined());
        expect(prompts()).toBe(
          'acp-probe: prompts Before status | After status',
        );
        return;
      }
      if (scenario === 'inline-attachment') {
        expect((await promptFirst(inlinePrompt)).stopReason, stderr).toBe(
          'end_turn',
        );
        expect(inlineAttachmentDelivered).toBe(true);
        const modelUserText = server.requests.flatMap(({ body }) =>
          ((body['messages'] ?? []) as Message[])
            .filter((message) => message.role === 'user')
            .map((message) => text(message.content)),
        );
        expect(modelUserText.join('\n')).toContain(inlineBody);
        expect(modelUserText.join('\n')).toContain(authoredBody);
        expect(modelUserText.join('\n')).toContain(quotedBody);
        const prompts = () =>
          of(first.sessionId).find((log) =>
            log.startsWith('acp-probe: prompts '),
          );
        await vi.waitFor(() => expect(prompts()).toBeDefined());
        expect(prompts()).toContain(inlineSteer);
        expect(prompts()).toContain(`@${inlineUri}`);
        expect(prompts()).not.toContain(inlineBody);
        expect(prompts()).toContain(`Review @${authoredUri}`);
        expect(prompts()).toContain(`File: ${authoredUri}`);
        expect(prompts()).toContain(authoredBody);
        expect(prompts()).toContain(quotedBody);
        return;
      }
      const second = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      for (const [sessionId, prompt] of [
        [first.sessionId, 'Hello one'],
        [first.sessionId, 'Hello two'],
        [second.sessionId, 'Hello three'],
      ]) {
        const response = await client.prompt({
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        });
        expect(response.stopReason, stderr).toBe('end_turn');
      }
      // `/clear` ends the first session's Mods session without a new start.
      await client.prompt({
        sessionId: first.sessionId,
        prompt: [{ type: 'text', text: '/clear' }],
      });
      await vi.waitFor(
        () => {
          expect(of(first.sessionId)).toEqual([
            'acp-probe: Hooks for unsupported events will not run: tool.call',
            'acp-probe: start null false []',
            'acp-probe: turn.start Hello one',
            'acp-probe: prompts Hello one',
            note(1),
            'acp-probe: turn.start Hello two',
            'acp-probe: prompts Hello one | Hello two',
            note(2),
            'acp-probe: end clear',
          ]);
          // The second session's worker counts its own turns.
          expect(of(second.sessionId)).toEqual([
            'acp-probe: Hooks for unsupported events will not run: tool.call',
            'acp-probe: start null false []',
            'acp-probe: turn.start Hello three',
            'acp-probe: prompts Hello three',
            note(1),
          ]);
        },
        { timeout: 30_000, interval: 200 },
      );

      const aborted = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const response = await client.prompt({
        sessionId: aborted.sessionId,
        prompt: [{ type: 'text', text: 'Abort after first chunk' }],
      });
      expect(response.stopReason, stderr).toBe('cancelled');
      await vi.waitFor(
        () =>
          expect(of(aborted.sessionId)).toContain('acp-probe: ended aborted'),
        { timeout: 5_000 },
      );

      const limited = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const firstPrompt = await client.prompt({
        sessionId: limited.sessionId,
        prompt: [{ type: 'text', text: 'Seed token count' }],
      });
      expect(firstPrompt.stopReason, stderr).toBe('end_turn');
      const limitedPrompt = await client.prompt({
        sessionId: limited.sessionId,
        prompt: [{ type: 'text', text: 'Exceed token limit' }],
      });
      expect(limitedPrompt.stopReason, stderr).toBe('max_tokens');
      await vi.waitFor(
        () => expect(of(limited.sessionId)).toContain('acp-probe: ended error'),
        { timeout: 5_000 },
      );

      const goal = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const goalPrompt = (text: string) =>
        client.prompt({
          sessionId: goal.sessionId,
          prompt: [{ type: 'text', text }],
        });
      testingGoal = true;
      expect(
        (await goalPrompt('/goal set Review the fixture')).stopReason,
      ).toBe('end_turn');
      await vi.waitFor(() => expect(automaticGoalStarted).toBe(true), {
        timeout: 5_000,
      });
      expect((await goalPrompt(goalSteer)).stopReason, stderr).toBe('end_turn');
      await vi.waitFor(
        () => expect(of(goal.sessionId)).toContain('acp-probe: ended error'),
        { timeout: 5_000 },
      );
      expect(goalToolAttempts).toBe(3);
    } finally {
      onFirstChunk();
      releaseStream();
      await Promise.all(children.map(closeChild));
    }
  }

  it.each(cases)('$name', ({ scenario }) => runScenario(scenario), 180_000);
});
