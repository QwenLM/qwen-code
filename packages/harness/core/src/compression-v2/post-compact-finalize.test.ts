/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  collectPreservedReadFilePathsFromHistory,
  finalizePostCompact,
} from './post-compact-finalize.js';
import { createCompactBoundaryMessage } from './boundary.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import type {
  AssistantMessage,
  Message,
  UserMessage,
  ToolResultBlockParam,
} from '../protocol/transcript/message.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { getSkillListingAttachments } from '../attachments/generators/skill-generators.js';
import { SkillManager } from '../skills/skillManager.js';
import type { Config } from '../config/config.js';
import { emptySnapshotSource } from '../test-utils/listed-model.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import type {
  AgentUnifiedTask,
  BashUnifiedTask,
} from '../tasks/unified-task.js';
import { normalizeMessagesForAPI } from '../protocol/provider/request-converter.js';
import { applyPostCompact } from './apply-post-compact.js';
import { drainPendingPostCompactDeltaAttachments } from '../attachments/generators/restore-generators.js';
import { LanguageAttachment } from '../attachments/models/language-attachment.js';

// ---------------------------------------------------------------------------
// CTX64: Post-compact file restoration candidate collection
//
// Applied synchronously at compaction time by post-compact-finalize.ts. The
// helpers consume runtime `Message[]` (Anthropic-shaped) — assistant
// tool_use blocks paired with user tool_result blocks, matched by id.
// ---------------------------------------------------------------------------

let uuidCounter = 0;
function nextUuid(): string {
  uuidCounter += 1;
  return `uuid-${uuidCounter}`;
}

function assistantToolUse(
  id: string,
  input: Record<string, unknown>,
  toolName: string = READ_FILE_TOOL_NAME,
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: 'msg_test',

      model: 'claude-test',
      stop_reason: 'tool_use',

      usage: cloneUsage(),
      content: [{ type: 'tool_use', id, name: toolName, input }],
    },
  };
}

function userToolResult(
  toolUseId: string,
  content: ToolResultBlockParam['content'],
): UserMessage {
  return {
    type: 'user',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          is_error: false,
        },
      ],
    },
  };
}

function userText(text: string): UserMessage {
  return {
    type: 'user',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}

describe('finalizePostCompact attachment state', () => {
  it.each([
    { language: 'French', isMainAgent: true },
    { language: 'French', isMainAgent: false },
    { language: undefined, isMainAgent: false },
  ])(
    'restores historical reply language ($language, isMainAgent=$isMainAgent) with or without a new compact boundary',
    async ({ language, isMainAgent }) => {
      const priorLanguage = new LanguageAttachment({
        type: 'language',
        language: 'Chinese',
      });
      const workingHistory = [createAttachmentMessage(priorLanguage)];
      const config = makeFakeConfig({ language });
      const ctx = createAttachmentContext('/tmp/proj', 'session', {
        config,
        isMainAgent,
      });
      const boundary = createCompactBoundaryMessage({
        trigger: 'manual',
        preTokens: 10000,
      });
      const args = { workingHistory, config, ctx, targetDir: ctx.cwd };

      for (const newHistory of [[boundary, userText('Summary')], workingHistory]) {
        const { attachmentMessages } = await finalizePostCompact({
          ...args,
          newHistory,
        });
        expect(
          attachmentMessages
            .map(({ attachment }) => attachment)
            .filter(({ type }) => type === 'language'),
        ).toEqual([{ type: 'language', language: 'Chinese' }]);
      }
    },
  );

  it('restores background task status across compactions and refreshes deferred snapshots on drain', async () => {
    const registry = new TaskRegistry();
    const config = {
      taskRegistry: registry,
      getSessionId: () => 'session',
      getApprovedPlanPath: () => null,
      isPlanMode: () => false,
      getToolRegistry: () => ({ hasToolEnabled: () => false }),
      getModelProviderManager: emptySnapshotSource.getModelProviderManager,
    } as unknown as Config;
    const toolRegistry = { hasToolEnabled: () => true };
    const ctx = createAttachmentContext('/tmp/proj', 'session', {
      config,
      isMainAgent: true,
    });
    const compact = (next: Message[], prior: readonly Message[] = []) =>
      applyPostCompact(prior, next, {
        config,
        attachmentCtx: ctx,
        externalContext: { toolRegistry },
        replaceMessages: () => {},
        pushAttachments: () => {},
        transcriptParentUuid: () => null,
        setTranscriptParentUuid: () => {},
      });

    const agent: AgentUnifiedTask = {
      type: 'local_agent',
      id: 'a-worker',
      agentId: 'worker',
      taskId: 'run-1',
      agentName: 'reviewer',
      agentType: 'reviewer',
      sessionId: 'session',
      description: 'Review login',
      status: 'running',
      isBackgrounded: true,
      startTime: Date.now(),
      executionId: 1,
      notified: false,
      completionBehavior: 'notify',
      prompt: 'private prompt',
      outputPath: '/tmp/worker.jsonl',
    };
    const shell: BashUnifiedTask = {
      type: 'local_bash',
      id: 'b-shell',
      publicId: 'shell-public',
      sessionId: 'session',
      command: 'npm run targeted',
      description: 'unit tests',
      status: 'running',
      startTime: Date.now(),
      executionId: 2,
      notified: false,
      completionBehavior: 'notify',
      isBackgrounded: true,
      toolUseId: 'tu-shell',
      output: 'private output',
    };
    registry.register(agent);
    registry.register(shell);

    const summary = userText('Summary omits all background tasks');
    const first = await compact([summary]);
    const second = await compact([summary], first);
    for (const messages of [first, second]) {
      const statuses = messages.filter(
        (m) =>
          m.type === 'attachment' &&
          m.attachment.type === 'background_task_status',
      );
      expect(statuses).toHaveLength(2);
      const payload = JSON.stringify(normalizeMessagesForAPI([...messages]));
      expect(payload).toContain('worker');
      expect(payload).toContain('shell-public');
      expect(payload).not.toContain('private prompt');
      expect(payload).not.toContain('private output');
    }

    // Mid-tool compaction defers the attachment; draining re-snapshots live state.
    const pendingTool = assistantToolUse('tu-pending', { file_path: 'a.ts' });
    const deferred = await compact([summary, pendingTool], second);
    expect(
      deferred.some(
        (m) =>
          m.type === 'attachment' &&
          m.attachment.type === 'background_task_status',
      ),
    ).toBe(false);

    registry.update(agent.id, {
      status: 'completed',
      endTime: Date.now(),
      notified: false,
      result: 'completed body not inlined',
    });
    registry.update(shell.id, {
      status: 'completed',
      endTime: Date.now(),
      notified: true,
    });

    const drained = drainPendingPostCompactDeltaAttachments(ctx, toolRegistry);
    const drainedStatuses = drained.filter(
      (a) => a.type === 'background_task_status',
    );
    expect(drainedStatuses).toHaveLength(1);
    expect(drainedStatuses[0]).toMatchObject({
      kind: 'agent',
      taskId: 'worker',
      status: 'completed',
      outputPath: '/tmp/worker.jsonl',
    });
    expect(JSON.stringify(drainedStatuses[0].toUserMessages())).not.toContain(
      'completed body not inlined',
    );
  });

  it.each([true, false])(
    'deduplicates a truncated skill across compactions in the executing agent cache (main=%s)',
    async (isMainAgent) => {
      const manager = new SkillManager();
      const skill = {
        name: 'inspect',
        description: 'Inspect a file',
        location: '/skills/inspect/SKILL.md',
        skillRoot: '/skills/inspect',
        body: 'static instructions',
      };
      manager.addSkills([skill]);
      const ctx = createAttachmentContext('/tmp/proj', 'session-or-child', {
        isMainAgent,
      });
      const agentId = isMainAgent ? 'main' : ctx.agentId!;
      const otherAgent = isMainAgent ? 'child' : 'main';
      const full = 'rendered instructions '.repeat(1200);
      manager.activateSkill(skill.name, full, agentId);
      manager.activateSkill(skill.name, 'other agent instructions', otherAgent);
      const before = manager.getActiveSkillsWithTimestamp(agentId);
      const config = {
        getSkillManager: () => manager,
        getApprovedPlanPath: () => null,
        isPlanMode: () => false,
        getToolRegistry: () => ({ hasToolEnabled: () => false }),
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
      } as unknown as Config;
      const compact = (workingHistory: Message[], newHistory: Message[]) =>
        finalizePostCompact({
          workingHistory,
          newHistory,
          ctx,
          config,
          targetDir: ctx.cwd,
        });

      // A discarded invocation body must not suppress the first recovery.
      const body = { ...userText(full), isMeta: true };
      const first = await compact([body], []);
      const reminder = first.attachmentMessages.find(
        (m) => m.attachment.type === 'invoked_skills',
      )!;
      const cached = manager.getRenderedBody(skill.name, agentId);
      expect(cached).toHaveLength(20_000);
      expect(reminder.attachment).toMatchObject({
        skills: [{ name: skill.name, content: cached }],
      });
      expect(manager.getActiveSkillsWithTimestamp(agentId)).toEqual(before);

      const second = await compact([reminder], [reminder]);
      expect(
        second.attachmentMessages.map((m) => m.attachment.type),
      ).not.toContain('invoked_skills');

      manager.activateSkill(skill.name, full, agentId);
      await compact([body], [body]);
      expect(manager.getRenderedBody(skill.name, agentId)).toBe(full);
      expect(manager.getRenderedBody(skill.name, otherAgent)).toBe(
        'other agent instructions',
      );
    },
  );

  it.each(['available', 'no-tool', 'empty'] as const)(
    'uses interactive discovery after resetting only the compacted scope: %s',
    async (state) => {
      const ctx = createAttachmentContext('/tmp/proj');
      ctx.sentSkillFingerprints.set(
        'main',
        new Map([['example:inspect', 'old-digest']]),
      );
      ctx.sentSkillFingerprints.set(
        'child',
        new Map([['child-skill', 'child-digest']]),
      );
      const skill = {
        name: 'example:inspect',
        description: 'x'.repeat(400),
        source: 'plugin',
        location: '/tmp/skills/inspect',
        body: '',
      };
      const config = {
        isWorkflowsEnabled: () => true,
        getModel: () => 'claude-sonnet-4-6',
        getEffectiveContextWindow: () => 200_000,
        getApprovedPlanPath: () => null,
        isPlanMode: () => false,
        getSkillManager: () => ({
          getActiveSkillsWithTimestamp: () => [],
          getModelVisibleSkills: () => (state === 'empty' ? [] : [skill]),
          isAdminEnabled: () => true,
          getSkillVisibilityOverride: () => 'on',
          getUsageScore: () => 0,
        }),
        getToolRegistry: () => ({ hasToolEnabled: () => state !== 'no-tool' }),
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
        getSkillListingMaxDescChars: () => 400,
        getSkillListingBudgetFraction: () => undefined,
        getSkillVisibilityOverrides: () => ({ [skill.name]: 'name-only' }),
      } as unknown as Config;
      const result = await finalizePostCompact({
        workingHistory: [userText('before compact')],
        newHistory: [userText('compacted summary')],
        targetDir: '/tmp/proj',
        ctx,
        config,
      });
      const listings = result.attachmentMessages.filter(
        (message) => message.attachment.type === 'skill_listing',
      );
      expect(listings).toEqual(
        state === 'available'
          ? [
              expect.objectContaining({
                attachment: expect.objectContaining({
                  content: `- ${skill.name}: ${'x'.repeat(299)}…`,
                  names: [skill.name],
                  isInitial: true,
                }),
              }),
            ]
          : [],
      );
      expect([
        ...(ctx.sentSkillFingerprints.get('main')?.keys() ?? []),
      ]).toEqual(state === 'available' ? [skill.name] : []);
      expect([...ctx.sentSkillFingerprints.get('child')!]).toEqual([
        ['child-skill', 'child-digest'],
      ]);
    },
  );

  it('re-emits the complete model-visible skill listing after compaction', async () => {
    const ctx = createAttachmentContext('/tmp/proj', 'session');
    const skill = {
      name: 'inspect',
      description: 'Inspect a repository',
      location: '/tmp/skills/inspect',
      skillRoot: '/tmp/skills/inspect',
      body: 'Inspect carefully.',
    };
    const skills = [
      skill,
      { ...skill, name: 'review', description: 'Review a repository' },
    ];
    const [beforeCompact] = await getSkillListingAttachments(ctx, skills, true);
    const config = {
      isWorkflowsEnabled: () => false,
      getModel: () => 'test-model',
      getApprovedPlanPath: () => null,
      isPlanMode: () => false,
      getToolRegistry: () => ({ hasToolEnabled: () => true }),
      getSkillManager: () => ({
        getActiveSkillsWithTimestamp: () => [],
        getModelVisibleSkills: () => skills,
        getRenderedBody: () => skill.body,
        isAdminEnabled: () => true,
        getUsageScore: () => 0,
        getSkillVisibilityOverride: () => undefined,
      }),
      getModelProviderManager: emptySnapshotSource.getModelProviderManager,
      getSkillListingMaxDescChars: () => 160,
      getSkillListingBudgetFraction: () => 0.05,
      getSkillVisibilityOverrides: () => ({}),
    } as unknown as Config;

    const result = await finalizePostCompact({
      workingHistory: [userText('before compact')],
      newHistory: [userText('compacted summary')],
      targetDir: '/tmp/proj',
      ctx,
      config,
    });

    expect(
      result.attachmentMessages.find(
        (message) => message.attachment.type === 'skill_listing',
      )?.attachment,
    ).toMatchObject({
      type: 'skill_listing',
      names: ['inspect', 'review'],
      fingerprints: beforeCompact.fingerprints,
      isInitial: true,
    });
    expect(await getSkillListingAttachments(ctx, skills)).toEqual([]);
  });
});

describe('finalizePostCompact approved plan reference', () => {
  const targetDir = '/tmp/proj';
  const planPath = `${targetDir}/plans/approved plan.md`;
  const planBody = 'Body of the approved plan from an earlier Read.';

  function compactedSummary(text: string): Message[] {
    return [
      createCompactBoundaryMessage({
        trigger: 'manual',
        preTokens: 100,
        postTokens: 20,
        messagesSummarized: 2,
      }),
      createUserMessage(text, { isCompactSummary: true }),
    ];
  }

  function finalize(workingHistory: Message[], newHistory: Message[]) {
    return finalizePostCompact({
      workingHistory,
      newHistory,
      targetDir,
      ctx: createAttachmentContext(targetDir),
      config: {
        getApprovedPlanPath: () => planPath,
        isPlanMode: () => false,
      } as Config,
    });
  }

  it('does not repeat a plan path that is in the new summary', async () => {
    const { attachmentMessages } = await finalize(
      [userText('Continue the implementation.')],
      compactedSummary(`Continue from \`${planPath}\`. The first step is done.`),
    );

    expect(
      attachmentMessages.some(
        (message) => message.attachment.type === 'plan_file_reference',
      ),
    ).toBe(false);
  });

  it('emits one path-only Read hint when only retained messages or a similar filename mention it', async () => {
    const retained = [
      ...compactedSummary(`Old summary of ${planPath}`),
      userText(`Earlier request mentions ${planPath}`),
    ];
    const { attachmentMessages } = await finalize(
      [
        ...retained,
        assistantToolUse('read-plan', { file_path: planPath }),
        userToolResult('read-plan', planBody),
      ],
      [
        ...retained,
        ...compactedSummary(`A backup exists at \`${planPath}.bak\`.`),
      ],
    );

    const references = attachmentMessages.filter(
      (message) => message.attachment.type === 'plan_file_reference',
    );
    expect(references).toHaveLength(1);
    expect(references[0]?.attachment).toMatchObject({ planFilePath: planPath });
    expect(references[0]?.attachment).not.toHaveProperty('planContent');
    const projected = JSON.stringify(normalizeMessagesForAPI(references));
    expect(projected).toContain(planPath);
    expect(projected).toContain(READ_FILE_TOOL_NAME);
    expect(projected).not.toContain(planBody);
  });
});

describe('collectPreservedReadFilePathsFromHistory [CTX64]', () => {
  it('returns an empty set for empty history', () => {
    expect(collectPreservedReadFilePathsFromHistory([], '/tmp/proj')).toEqual(
      new Set(),
    );
  });

  it('collects read_file paths from tool_use + tool_result pairs', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/preserved.ts' }),
      userToolResult('r1', 'content'),
    ];
    const result = collectPreservedReadFilePathsFromHistory(
      history,
      '/tmp/proj',
    );
    expect(result).toEqual(new Set(['/tmp/proj/src/preserved.ts']));
  });

  it('pairs interleaved Read results and supports legacy path aliases', () => {
    const history: Message[] = [
      assistantToolUse('r1', { path: 'src/legacy.ts' }),
      assistantToolUse('r2', { file_path: './src/second.ts' }),
      userToolResult('r2', 'second'),
      userToolResult('r1', 'first'),
      assistantToolUse('', { file_path: 'src/no-id.ts' }),
      userToolResult('', 'legacy no id'),
    ];
    expect(
      collectPreservedReadFilePathsFromHistory(history, '/tmp/proj'),
    ).toEqual(
      new Set(['/tmp/proj/src/second.ts', '/tmp/proj/src/legacy.ts', '/tmp/proj/src/no-id.ts']),
    );
  });

  it('collects paths from <restored_files> text lines ("Path: xxx")', () => {
    const history: Message[] = [
      userText(
        '<restored_files>\nPath: /tmp/proj/src/from-restored.ts\nContent: snip\n</restored_files>',
      ),
    ];
    const result = collectPreservedReadFilePathsFromHistory(
      history,
      '/tmp/proj',
    );
    expect(result).toEqual(new Set(['/tmp/proj/src/from-restored.ts']));
  });

  it('unions paths from both tool pairs and restored text markers', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/from-tool.ts' }),
      userToolResult('r1', 'x'),
      userText('Path: /tmp/proj/src/from-text.ts'),
    ];
    const result = collectPreservedReadFilePathsFromHistory(
      history,
      '/tmp/proj',
    );
    expect(result).toEqual(
      new Set(['/tmp/proj/src/from-tool.ts', '/tmp/proj/src/from-text.ts']),
    );
  });

  it('ignores malformed content (missing message, non-record entries)', () => {
    const history = [
      null,
      {},
      { type: 'user' },
      { type: 'user', message: null },
      { type: 'user', message: { role: 'user', content: null } },
    ];
    expect(
      collectPreservedReadFilePathsFromHistory(
        history as unknown as Message[],
        '/tmp/proj',
      ),
    ).toEqual(new Set());
  });
});
