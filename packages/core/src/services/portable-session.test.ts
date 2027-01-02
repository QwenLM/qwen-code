/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { detectTurnInterruption } from '../core/turn-interruption.js';
import { getApiHistoryPromptId } from './session-api-history.js';
import {
  type PersistedSessionArtifact,
  stableSessionArtifactId,
} from './session-artifact-persistence.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';
import { PortableArtifactReferences } from './portable-session-artifacts.js';
import { preparePortableSession } from './portable-session.js';

const source = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const cwd = '/origin';
const timestamp = '2026-12-20T12:00:00Z';
const turnId = source + '########1';
const workspacePath = '图表/报告.md';
const file: PersistedSessionArtifact = {
  id: stableSessionArtifactId(source, 'workspace:' + workspacePath),
  title: '报告',
  storage: 'workspace',
  source: 'tool',
  kind: 'file',
  status: 'available',
  workspacePath,
  updatedAt: timestamp,
  createdAt: timestamp,
  retention: 'restorable',
  clientRetained: false,
  toolCallId: 'writer',
  turnId,
  revision: 2,
  turnAttributions: [
    {
      turnId,
      action: 'created',
      revision: 1,
      updatedAt: timestamp,
      toolCallId: 'writer',
    },
    { turnId: 'opaque', action: 'updated', revision: 2, updatedAt: timestamp },
  ],
};
const user = {
  type: 'user',
  uuid: 'user-1',
  parentUuid: null,
  promptId: turnId,
  message: {
    role: 'user',
    parts: [{ text: 'create ' + workspacePath + ', quoted ' + source }],
  },
};
const model = {
  type: 'assistant',
  uuid: 'model-1',
  parentUuid: user.uuid,
  message: {
    role: 'model',
    parts: [
      {
        functionCall: {
          name: 'write_file',
          id: 'writer',
          args: { file_path: cwd + '/' + workspacePath, content: 'hello' },
        },
      },
    ],
  },
};
const tool = {
  type: 'tool_result',
  uuid: 'tool',
  parentUuid: model.uuid,
  message: {
    role: 'user',
    parts: [
      {
        functionResponse: {
          name: 'write_file',
          id: 'writer',
          response: { output: 'ok' },
        },
      },
    ],
  },
  toolCallResult: {
    callId: 'writer',
    status: 'success',
    artifacts: [file],
    resultDisplay: {
      filePath: workspacePath,
      fileName: '报告.md',
      newContent: 'hello',
    },
  },
};
function system(
  uuid: string,
  parentUuid: string,
  subtype: string,
  systemPayload: unknown,
) {
  return { type: 'system', uuid, parentUuid, subtype, systemPayload };
}
function artifactSnapshot(...artifacts: PersistedSessionArtifact[]) {
  return system('snapshot', tool.uuid, 'session_artifact_snapshot', {
    v: 2,
    sequence: 1,
    sessionId: source,
    recordedAt: timestamp,
    artifacts,
  });
}
const snapshot = artifactSnapshot(file);
function history(...records: object[]) {
  return (
    records
      .map((r) =>
        JSON.stringify({
          sessionId: source,
          timestamp,
          cwd,
          version: 'test',
          ...r,
        }),
      )
      .join('\n') + '\n'
  );
}
const example = history(
  user,
  model,
  tool,
  snapshot,
  system('slash', tool.uuid, 'slash_command', {
    phase: 'result',
    rawCommand: '/export',
    outputHistoryItems: [
      { type: 'assistant', text: 'done', sessionArtifacts: [file] },
    ],
  }),
  system('title', 'slash', 'custom_title', { customTitle: 'Analysis' }),
);
async function readBack(destination: string, jsonl: string) {
  Storage.setRuntimeBaseDir(destination, destination);
  try {
    const reader = new SessionTranscriptReader(destination);
    const path = reader.getSessionFilePath(target);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, jsonl);
    const projection = await reader.readRestoreProjection(target, {
      replay: { kind: 'all', hideInheritedHistory: false },
    });
    expect(projection?.runtime.historyGaps ?? []).toEqual([]);
    expect(projection?.runtime.sourceReadComplete).toBe(true);
    return projection!;
  } finally {
    Storage.setRuntimeBaseDir(null);
    await rm(destination, { recursive: true, force: true });
  }
}
const temp = () => mkdtemp(join(tmpdir(), 'portable-session-'));

describe('preparePortableSession', () => {
  it('preserves only safe skill attribution across export and import', async () => {
    const destination = await temp();
    const skillActivation = { trigger: 'manual', source: 'user' };
    const display = { displayText: '/probe sample', hookContext: '' };
    const exported = preparePortableSession(
      history({
        ...user,
        systemPayload: {
          ...display,
          skillActivation: { ...skillActivation, path: '/private' },
        },
      }),
      source,
    );
    const imported = preparePortableSession(exported.jsonl, source, {
      sessionId: target,
      cwd: destination,
    });
    const { replay } = await readBack(destination, imported.jsonl);
    expect(
      replay?.records.find((r) => r.uuid === user.uuid)?.systemPayload,
    ).toEqual({ ...display, skillActivation });
  });

  it('rejects side tasks instead of exposing inherited messages', () => {
    const rows = history(
      {
        ...system('source', '', 'session_source', {
          sourceType: 'side_task',
          sourceId: target,
        }),
        parentUuid: null,
      },
      {
        ...user,
        parentUuid: 'source',
        forkedFrom: { sessionId: target, messageUuid: user.uuid },
      },
      { ...user, uuid: 'child', parentUuid: user.uuid },
    );
    expect(() => preparePortableSession(rows, source)).toThrow(
      'Only ordinary local sessions',
    );
  });

  it('recovers a notification delivered after compaction without its source task', async () => {
    const taskId = 'original-task';
    const message = {
      role: 'user',
      parts: [{ text: '<task-notification>done</task-notification>' }],
    };
    const summary = [
      { role: 'user', parts: [{ text: 'summary' }] },
      { role: 'model', parts: [{ text: 'ack' }] },
    ];
    const rows = history(
      user,
      {
        type: 'user',
        subtype: 'notification',
        uuid: 'notice',
        parentUuid: user.uuid,
        provenance: 'system',
        notificationAwaitingDelivery: true,
        message,
        systemPayload: {
          displayText: 'done',
          backgroundTask: { taskId, kind: 'agent', status: 'completed' },
        },
      },
      system('compact', 'notice', 'chat_compression', {
        compressedHistory: summary,
      }),
      system('delivery', 'compact', 'background_notification_delivery', {
        taskId,
        deliveredTurn: true,
      }),
    );
    const destination = await temp();
    const exported = preparePortableSession(rows, source);
    expect(exported.jsonl).not.toContain(taskId);
    const imported = preparePortableSession(exported.jsonl, source, {
      sessionId: target,
      cwd: destination,
    });
    const { runtime } = await readBack(destination, imported.jsonl);
    expect(runtime.apiHistory).toMatchObject([...summary, message]);
    expect(runtime.pendingBackgroundNotificationTaskIds).toEqual([]);
    expect(detectTurnInterruption(runtime.apiHistory).kind).toBe(
      'interrupted_prompt',
    );
  });

  it('keeps the Teammate turn marker through export and import', async () => {
    const teammate = {
      type: 'user',
      subtype: 'notification',
      uuid: 'teammate',
      parentUuid: user.uuid,
      provenance: 'system',
      deliveredTurn: true,
      teammateTurn: true,
      message: { role: 'user', parts: [{ text: 'teammate report' }] },
      systemPayload: { displayText: 'teammate report' },
    };
    const cold = {
      type: 'user',
      subtype: 'notification',
      uuid: 'cold',
      parentUuid: teammate.uuid,
      provenance: 'system',
      deliveredTurn: true,
      message: { role: 'user', parts: [{ text: 'cold report' }] },
      systemPayload: { displayText: 'cold report' },
    };
    const exported = preparePortableSession(
      history(user, teammate, cold),
      source,
    );
    const imported = preparePortableSession(exported.jsonl, source, {
      sessionId: target,
      cwd: await temp(),
    });
    const lines = imported.jsonl
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { uuid: string });
    const byUuid = (uuid: string) => lines.find((line) => line.uuid === uuid);
    expect(byUuid('teammate')).toMatchObject({
      subtype: 'notification',
      deliveredTurn: true,
      teammateTurn: true,
    });
    expect(byUuid('cold')).not.toHaveProperty('teammateTurn');
  });

  it.each([true, false])(
    'preserves only a verified Goal ending (matching permit: %s)',
    async (matches) => {
      const goalContext = { goalId: 'goal', revision: 1, turnId: 'turn' };
      const rows = history(
        user,
        model,
        { ...tool, goalContext },
        {
          ...system('end', tool.uuid, 'goal_turn_end', {
            toolCallId: 'writer',
          }),
          goalContext: { ...goalContext, revision: matches ? 1 : 2 },
        },
      );
      const destination = await temp();
      const exported = preparePortableSession(rows, source);
      expect(exported.jsonl).not.toContain('goalContext');
      const imported = preparePortableSession(exported.jsonl, source, {
        sessionId: target,
        cwd: destination,
      });
      const { runtime } = await readBack(destination, imported.jsonl);
      expect(runtime.completedToolCallIds ?? []).toEqual(
        matches ? ['writer'] : [],
      );
      expect(
        detectTurnInterruption(runtime.apiHistory, runtime.completedToolCallIds)
          .kind,
      ).toBe(matches ? 'none' : 'interrupted_prompt');
    },
  );

  it('keeps history, title and tool identities without restoring an artifact registration', async () => {
    const exported = preparePortableSession(example, source);
    expect(exported.title).toBe('Analysis');
    expect(exported.artifacts).toMatchObject([
      {
        id: file.id,
        title: file.title,
        kind: file.kind,
        storage: file.storage,
        turnAttributions: file.turnAttributions,
      },
    ]);
    expect(exported.artifacts[0]).not.toHaveProperty('workspacePath');
    expect(exported.jsonl).not.toMatch(
      /workspacePath|filePath|fileName|file_path|\/origin/,
    );
    expect(preparePortableSession(exported.jsonl, source).artifacts).toEqual(
      exported.artifacts,
    );
    const destination = await temp();
    const imported = preparePortableSession(exported.jsonl, source, {
      sessionId: target,
      cwd: destination,
      skippedReasons: new Map([[file.id, 'missing']]),
    });
    expect(imported.artifacts).toEqual([]);
    expect(imported.jsonl).not.toContain('session_artifact_snapshot');
    const { runtime, replay } = await readBack(destination, imported.jsonl);
    expect(runtime.recording.customTitle).toBe('Analysis');
    expect(runtime.apiHistory).toMatchObject([
      user.message,
      {
        parts: [{ functionCall: { id: 'writer', args: { content: 'hello' } } }],
      },
      tool.message,
    ]);
    expect(getApiHistoryPromptId(runtime.apiHistory[0]!)).toBe(
      target + '########1',
    );
    expect(runtime.artifactSnapshot?.artifacts ?? []).toEqual([]);
    const marker = {
      title: file.title,
      metadata: { artifactId: file.id, portableStatus: 'missing' },
    };
    expect(replay?.records.find((r) => r.uuid === tool.uuid)).toMatchObject({
      parentUuid: model.uuid,
      cwd: destination,
      sessionId: target,
      toolCallResult: {
        artifacts: [marker],
        resultDisplay: {
          _portableArtifacts: [
            { title: file.title, artifactId: file.id, reason: 'missing' },
          ],
        },
      },
    });
    expect(
      replay?.records.find((r) => r.uuid === 'slash')?.systemPayload,
    ).toMatchObject({
      outputHistoryItems: [{ sessionArtifacts: [marker] }],
    });
  });
  it('binds the verified copy to its original turn, tool call, slash card and resume history', async () => {
    const destination = await temp();
    const exported = preparePortableSession(example, source);
    const sanitized = preparePortableSession(exported.jsonl, source);
    const copyPath = 'imports/' + target + '/' + workspacePath;
    const copy = {
      ...file,
      workspacePath: copyPath,
      id: stableSessionArtifactId(target, 'workspace:' + copyPath),
    };
    const imported = preparePortableSession(sanitized.jsonl, source, {
      sessionId: target,
      cwd: destination,
      restoredArtifacts: new Map([[file.id, copy]]),
    });
    const { runtime, replay } = await readBack(destination, imported.jsonl);
    expect(runtime.artifactSnapshot?.artifacts).toMatchObject([
      {
        id: copy.id,
        workspacePath: copyPath,
        turnId: target + '########1',
        turnAttributions: [
          { turnId: target + '########1', toolCallId: 'writer' },
          { turnId: 'opaque' },
        ],
      },
    ]);
    expect(replay?.records.find((r) => r.uuid === user.uuid)).toMatchObject({
      daemonPromptId: target + '########1',
    });
    expect(runtime.apiHistory[0]?.parts?.[0]?.text).toBe(
      user.message.parts[0]!.text,
    );
    expect(runtime.apiHistory[1]?.parts?.[0]?.functionCall?.args).toMatchObject(
      { file_path: copyPath, content: 'hello' },
    );
    expect(
      replay?.records.find((r) => r.uuid === tool.uuid)?.toolCallResult
        ?.artifacts,
    ).toMatchObject([{ workspacePath: copyPath, title: file.title }]);
    expect(
      replay?.records.find((r) => r.uuid === 'slash')?.systemPayload,
    ).toMatchObject({
      outputHistoryItems: [{ sessionArtifacts: [{ workspacePath: copyPath }] }],
    });
    expect(imported.jsonl).not.toMatch(
      /omittedArtifacts|_portableArtifacts|portableStatus|portable-tool-artifact-id|\/origin/,
    );
    const again = preparePortableSession(imported.jsonl, target);
    expect(again.artifacts.map((a) => a.id)).toEqual([copy.id]);
    expect(again.jsonl).not.toContain(copyPath);
  });

  it.each([
    ['the hook registered a different file', cwd + '/notes.txt', undefined],
    [
      'the tool targeted a filename with a literal POSIX backslash',
      cwd + '/图表\\报告.md',
      undefined,
    ],
    ['the older bundle carries no target', undefined, undefined],
    ['the older bundle carries an unverified target', undefined, file.id],
  ])('omits a tool path when %s', async (_, filePath, oldTarget) => {
    const destination = await temp();
    const hook = { ...file, source: 'hook' as const };
    const exported = preparePortableSession(
      history(
        user,
        {
          ...model,
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  ...model.message.parts[0]!.functionCall,
                  args: { file_path: filePath, content: 'hello' },
                },
                ...(oldTarget && {
                  partMetadata: {
                    'qwen-code:portable-tool-artifact-id': oldTarget,
                  },
                }),
              },
            ],
          },
        },
        tool,
        artifactSnapshot(hook),
      ),
      source,
    );
    const copy = {
      ...hook,
      id: stableSessionArtifactId(target, 'workspace:imports/' + workspacePath),
      workspacePath: 'imports/' + workspacePath,
    };
    const normalized = preparePortableSession(exported.jsonl, source);
    const imported = preparePortableSession(normalized.jsonl, source, {
      sessionId: target,
      cwd: destination,
      restoredArtifacts: new Map([[file.id, copy]]),
    });
    const { runtime, replay } = await readBack(destination, imported.jsonl);
    expect(runtime.apiHistory[1]?.parts?.[0]?.functionCall?.args).toEqual({
      content: 'hello',
    });
    expect(
      replay?.records.find((record) => record.uuid === tool.uuid)
        ?.toolCallResult?.artifacts,
    ).toMatchObject([{ workspacePath: copy.workspacePath }]);
  });

  it('matches a POSIX write with an escaped space to the registered path', () => {
    const path = '图表/报告 1.md';
    const id = stableSessionArtifactId(source, 'workspace:' + path);
    const refs = new PortableArtifactReferences(
      [{ ...file, id, workspacePath: path }],
      source,
    );
    expect(
      refs.toolArguments(
        { file_path: cwd + '/图表/报告\\ 1.md' },
        cwd,
        'write_file',
        'writer',
      ),
    ).toEqual({ args: {}, artifactId: id });
  });

  it.each(['both restored', 'write skipped'])(
    'binds a write only to its own file when a hook shares the call (%s)',
    async (scenario) => {
      const report: PersistedSessionArtifact = {
        ...file,
        id: stableSessionArtifactId(source, 'workspace:报告.md'),
        title: 'Hook report',
        source: 'hook',
        hookEventName: 'PostToolUse',
        workspacePath: '报告.md',
        turnAttributions: undefined,
      };
      const exported = preparePortableSession(
        history(user, model, tool, artifactSnapshot(report, file)),
        source,
      );
      expect(exported.jsonl).not.toMatch(/file_path|workspacePath|\/origin/);
      const normalized = preparePortableSession(exported.jsonl, source);

      const restored = scenario === 'both restored';
      const destination = await temp();
      const imported = preparePortableSession(normalized.jsonl, source, {
        sessionId: target,
        cwd: destination,
        restoredArtifacts: new Map(
          (restored ? [report, file] : [report]).map((item) => {
            const path = 'imports/copy/' + item.workspacePath;
            const id = stableSessionArtifactId(target, 'workspace:' + path);
            return [item.id, { ...item, id, workspacePath: path }];
          }),
        ),
      });
      const { runtime, replay } = await readBack(destination, imported.jsonl);
      const cards = replay?.records.find((r) => r.uuid === tool.uuid)
        ?.toolCallResult?.artifacts;
      expect(cards).toContainEqual(
        expect.objectContaining({ workspacePath: 'imports/copy/报告.md' }),
      );
      expect(runtime.apiHistory[1]?.parts?.[0]?.functionCall?.args).toEqual({
        content: 'hello',
        ...(restored && { file_path: 'imports/copy/' + workspacePath }),
      });
    },
  );

  it('keeps a legacy tool card inert without an artifact journal', async () => {
    const destination = await temp();
    const imported = preparePortableSession(
      history(user, model, tool),
      source,
      { sessionId: target, cwd: destination },
    );
    const second = preparePortableSession(imported.jsonl, target);
    expect(second.jsonl).not.toMatch(
      /workspacePath|filePath|fileName|file_path/,
    );
    const { runtime, replay } = await readBack(destination, second.jsonl);
    expect(runtime.artifactSnapshot?.artifacts ?? []).toEqual([]);
    expect(runtime.apiHistory[1]?.parts?.[0]?.functionCall?.args).toEqual({
      content: 'hello',
    });
    expect(
      replay?.records.find((r) => r.uuid === tool.uuid)?.toolCallResult
        ?.resultDisplay,
    ).toMatchObject({
      _portableArtifacts: [{ title: file.title, reason: 'excluded' }],
    });
  });
  it.each([
    'replace',
    'WriteFile',
    'RecordArtifact',
    'notebook_edit',
    'display_image',
  ])(
    'clears replay locators for %s calls without an artifact journal',
    (name) => {
      const args =
        name === 'RecordArtifact'
          ? {
              workspacePath,
              metadata: { private: 'local' },
              url: 'https://example.org/?token=private',
              managedId: 'local',
            }
          : name === 'notebook_edit'
            ? { notebook_path: cwd + '/analysis.ipynb' }
            : { file_path: cwd + '/' + workspacePath };
      const resultDisplay =
        name === 'notebook_edit'
          ? {
              filePath: args.notebook_path,
              fileName: 'analysis.ipynb',
              newContent: '{}',
            }
          : name === 'display_image'
            ? {
                type: 'terminal_image',
                filePath: args.file_path,
                mimeType: 'image/png',
              }
            : args;
      const rows = history(
        user,
        {
          ...model,
          message: {
            role: 'model',
            parts: [{ functionCall: { name, id: 'writer', args } }],
          },
        },
        {
          ...tool,
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name,
                  id: 'writer',
                  response: { output: 'ok' },
                },
              },
            ],
          },
          toolCallResult: { callId: 'writer', resultDisplay },
        },
      );
      const { jsonl } = preparePortableSession(rows, source, {
        sessionId: source,
        cwd: '/target',
      });
      expect(jsonl).not.toMatch(
        /workspacePath|file_path|notebook_path|filePath|fileName|managedId|private|\/origin/,
      );
      expect(jsonl).toContain(turnId);
      expect(jsonl).toContain('"cwd":"/target"');
    },
  );
  it.each([false, true])(
    'removes deferred Notebook file references (compacted: %s)',
    async (compacted) => {
      const notebookPath = cwd + '/notebooks/analysis.ipynb';
      const callId = source + '########notebook';
      const targetCallId = target + '########notebook';
      const args = { new_source: 'print("hello")', record_as_artifact: false };
      const functionCall = {
        id: callId,
        name: 'tool_call',
        args: {
          name: 'notebook_edit',
          arguments: { ...args, notebook_path: notebookPath },
        },
      };
      const functionResponse = {
        id: callId,
        name: 'tool_call',
        response: { output: `Updated notebook ${notebookPath}` },
      };
      const call = { role: 'model', parts: [{ functionCall }] };
      const result = { role: 'user', parts: [{ functionResponse }] };
      const display = {
        fileDiff: 'Notebook cell diff',
        originalContent: 'before',
        newContent: 'after',
      };
      const rows = history(
        user,
        { ...model, message: call },
        {
          ...tool,
          message: result,
          toolCallResult: {
            callId,
            status: 'success',
            resultDisplay: {
              ...display,
              filePath: notebookPath,
              fileName: 'analysis.ipynb',
            },
          },
        },
        ...(compacted
          ? [
              system('compact', tool.uuid, 'chat_compression', {
                compressedHistory: [user.message, call, result],
              }),
            ]
          : []),
      );
      const exported = preparePortableSession(rows, source);
      expect(exported.jsonl).not.toMatch(
        /"(notebook_path|filePath|fileName)":/,
      );
      const destination = await temp();
      const imported = preparePortableSession(exported.jsonl, source, {
        sessionId: target,
        cwd: destination,
      });
      const { runtime, replay } = await readBack(destination, imported.jsonl);
      expect(runtime.apiHistory[1]?.parts?.[0]?.functionCall).toEqual({
        id: targetCallId,
        name: 'tool_call',
        args: { name: 'notebook_edit', arguments: args },
      });
      expect(runtime.apiHistory[2]?.parts?.[0]?.functionResponse).toEqual({
        ...functionResponse,
        id: targetCallId,
      });
      expect(
        replay?.records.find((r) => r.uuid === tool.uuid)?.toolCallResult,
      ).toEqual({
        callId: targetCallId,
        status: 'success',
        resultDisplay: display,
      });
    },
  );
  it('clears deferred terminal image locators without an artifact journal', async () => {
    const imagePath = cwd + '/chart.png';
    const display = { type: 'terminal_image', mimeType: 'image/png' };
    const functionResponse = {
      id: 'preview',
      name: 'tool_call',
      response: { output: 'The terminal renderer accepted "chart.png".' },
    };
    const rows = history(
      user,
      {
        ...model,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'preview',
                name: 'tool_call',
                args: {
                  name: 'display_image',
                  arguments: { file_path: imagePath },
                },
              },
            },
          ],
        },
      },
      {
        ...tool,
        message: { role: 'user', parts: [{ functionResponse }] },
        toolCallResult: {
          callId: 'preview',
          status: 'success',
          resultDisplay: { ...display, filePath: imagePath },
        },
      },
    );
    const exported = preparePortableSession(rows, source);
    expect(exported.jsonl).not.toContain(imagePath);
    const destination = await temp();
    const imported = preparePortableSession(exported.jsonl, source, {
      sessionId: target,
      cwd: destination,
    });
    const { runtime, replay } = await readBack(destination, imported.jsonl);
    expect(runtime.apiHistory[1]?.parts?.[0]?.functionCall).toEqual({
      id: 'preview',
      name: 'tool_call',
      args: { name: 'display_image', arguments: {} },
    });
    expect(runtime.apiHistory[2]?.parts?.[0]?.functionResponse).toEqual(
      functionResponse,
    );
    expect(
      replay?.records.find((r) => r.uuid === tool.uuid)?.toolCallResult
        ?.resultDisplay,
    ).toEqual(display);
  });
  it('attaches skipped turn-only artifacts to each recorded prompt without any source path', async () => {
    const destination = await temp();
    const first = {
      ...user,
      daemonPromptId: 'daemon-turn',
      systemPayload: { displayText: 'question', hookContext: '' },
    };
    const second = {
      ...user,
      uuid: 'user-2',
      parentUuid: user.uuid,
      promptId: 'later',
    };
    const third = {
      ...user,
      uuid: 'user-3',
      parentUuid: second.uuid,
      promptId: 'other',
    };
    const omitted = {
      ...file,
      toolCallId: undefined,
      turnId: 'later',
      turnAttributions: ['daemon-turn', 'later', 'other'].map((id, index) => ({
        turnId: id,
        action: index === 2 ? 'removed' : 'updated',
        revision: index + 1,
        updatedAt: timestamp,
      })),
    };
    const rows = history(
      first,
      second,
      third,
      system('files', third.uuid, 'session_artifact_snapshot', {
        ...(snapshot.systemPayload as object),
        artifacts: [omitted],
      }),
    );
    const imported = preparePortableSession(rows, source, {
      sessionId: target,
      cwd: destination,
      skippedReasons: new Map([[file.id, 'missing']]),
    });
    const { runtime, replay } = await readBack(
      destination,
      preparePortableSession(imported.jsonl, target).jsonl,
    );
    expect(runtime.apiHistory).toMatchObject([
      user.message,
      user.message,
      user.message,
    ]);
    const marker = {
      omittedArtifacts: [
        { title: file.title, artifactId: file.id, reason: 'missing' },
      ],
    };
    expect(replay?.records.map((r) => r.systemPayload)).toEqual([
      { ...first.systemPayload, ...marker },
      marker,
      undefined,
    ]);
  });
  it('reconstructs compaction, turn boundaries and fragments without inheriting permissions', async () => {
    const compact = system('summary', user.uuid, 'chat_compression', {
      info: { compressionStatus: 1, originalTokenCount: 22, newTokenCount: 7 },
      compressedHistory: [
        {
          role: 'user',
          parts: [
            { text: 'summary' },
            {
              text: 'sensitive-mode',
              partMetadata: { 'qwen-code:permission-context': 'yolo' },
            },
          ],
        },
      ],
      promptIds: [turnId],
    });
    const assistant = {
      type: 'assistant',
      uuid: 'model',
      parentUuid: 'micro',
      message: { role: 'model', parts: [{ text: 'A' }] },
    };
    const rows = history(
      { ...user, executionContext: { approvalMode: 'yolo' } },
      compact,
      system('micro', 'summary', 'microcompaction', {
        edits: [
          { source: 'call:old', promptId: turnId, occurrence: 0, kind: 'tool' },
        ],
      }),
      assistant,
      { ...assistant, message: { role: 'model', parts: [{ text: 'B' }] } },
      system('auth', 'model', 'session_model', {
        apiKey: 'secret-key',
        modelId: 'not-portable',
      }),
      system('permissions', 'auth', 'session_approval_mode', {
        approvalMode: 'yolo',
      }),
      system('backup', 'permissions', 'file_history_snapshot', {
        snapshots: [{ file: 'old-backup' }],
      }),
      { ...user, uuid: 'user-2', parentUuid: 'backup', promptId: 'opaque' },
      {
        ...system('end', 'user-2', 'turn_result', {
          state: 'completed',
          endedAt: 1,
          promptId: turnId,
        }),
        promptId: turnId,
      },
    );
    const exported = preparePortableSession(rows, source);
    expect(exported.jsonl).not.toMatch(
      /old-backup|secret-key|sensitive-mode|yolo/,
    );
    const destination = await temp();
    const imported = preparePortableSession(exported.jsonl, source, {
      sessionId: target,
      cwd: destination,
    });
    const { runtime } = await readBack(destination, imported.jsonl);
    expect(runtime.apiHistory).toMatchObject([
      { parts: [{ text: 'summary' }, { text: '' }] },
      { parts: [{ text: 'A' }, { text: 'B' }] },
      user.message,
    ]);
    expect(runtime.recording.turnPromptIds).toEqual([
      target + '########1',
      'opaque',
    ]);
    expect(imported.jsonl).not.toContain(turnId);
    expect(imported.jsonl).toContain('"parentUuid":"backup"');
  });
  it('excludes events on abandoned branches and respects later removal', () => {
    const removed = system('remove', tool.uuid, 'session_artifact_event', {
      v: 2,
      sequence: 2,
      sessionId: source,
      changes: [{ action: 'removed', artifactId: file.id, reason: 'explicit' }],
    });
    expect(
      preparePortableSession(
        history(user, model, tool, snapshot, removed),
        source,
      ).artifacts,
    ).toEqual([]);
    const rewound = preparePortableSession(
      history(
        user,
        model,
        tool,
        snapshot,
        system('rewind', user.uuid, 'rewind', { truncatedCount: 2 }),
      ),
      source,
    );
    expect(rewound.artifacts).toEqual([]);
    expect(rewound.jsonl).not.toContain('writer');
  });
  it('keeps the last physical title without bringing back rewound messages', () => {
    const rows = history(
      user,
      model,
      tool,
      system('rename', tool.uuid, 'custom_title', { customTitle: 'Draft' }),
      system('undo', user.uuid, 'rewind', { truncatedCount: 2 }),
    );
    const saved = preparePortableSession(rows, source);
    expect(saved.title).toBe('Draft');
    expect(saved.jsonl).not.toContain('writer');
    expect(preparePortableSession(saved.jsonl, source).title).toBe('Draft');
  });
  it('keeps only a label for external references', () => {
    const remote = {
      ...file,
      storage: 'external_url',
      kind: 'link',
      workspacePath: undefined,
      url: 'https://example.org/report?token=private-param#secret',
      metadata: { arbitrary: 'private-key' },
      clientId: 'private-client',
    };
    const ref = system('links', user.uuid, 'session_artifact_snapshot', {
      v: 2,
      sequence: 1,
      sessionId: source,
      artifacts: [remote],
    });
    const result = preparePortableSession(history(user, ref), source);
    expect(result.jsonl).not.toMatch(/private-|#secret/);
    expect(result.jsonl).not.toContain('example.org');
    expect(result.artifacts).toMatchObject([
      { title: file.title, storage: 'external_url' },
    ]);
  });
  it('does not expose a damaged artifact journal', () => {
    const broken = system('broken', tool.uuid, 'session_artifact_event', {
      v: 0,
      sessionId: source,
    });
    expect(
      preparePortableSession(
        history(user, model, tool, snapshot, broken),
        source,
      ),
    ).toMatchObject({ artifacts: [], artifactsIncomplete: true });
  });
  it.each([
    ['display export', JSON.stringify({ type: 'message', content: 'hello' })],
    ['torn JSON', history(user) + '{"type":'],
    ['mixed sessions', history(user, { ...model, sessionId: target })],
    ['orphaned tool result', history(user, { ...tool, parentUuid: user.uuid })],
    [
      'mismatched result',
      history(user, model, { ...tool, toolCallResult: { callId: 'another' } }),
    ],
    [
      'corrupt display',
      history(user, model, {
        ...tool,
        toolCallResult: {
          resultDisplay: {
            $qwenDisplayEnvelope: 1,
            enc: 'deflate',
            data: 'invalid',
          },
        },
      }),
    ],
    ['mixed record types', history(user, { ...user, type: 'assistant' })],
    [
      'unknown execution owner',
      history(
        user,
        system('m', user.uuid, 'session_execution_engine', {
          version: 2,
          engine: 'legacy',
        }),
      ),
    ],
    ['cycle', history({ ...user, parentUuid: 'user-1' })],
    ['gap', history({ ...user, parentUuid: 'unavailable' })],
    [
      'invalid role',
      history({ ...user, message: { role: 'system', parts: [] } }),
    ],
    [
      'foreign registry',
      history(
        user,
        system('s', user.uuid, 'session_artifact_snapshot', {
          v: 2,
          sessionId: target,
          artifacts: [file],
        }),
      ),
    ],
    [
      'managed owner',
      history(
        user,
        system('m', user.uuid, 'session_execution_engine', {
          engine: 'managed',
          version: 1,
        }),
      ),
    ],
    [
      'external attachment',
      history({
        ...user,
        systemPayload: { attachmentReferences: [{ attachmentId: 'id' }] },
      }),
    ],
  ])('rejects %s', (_, jsonl) => {
    expect(() => preparePortableSession(jsonl, source)).toThrow();
  });
});
