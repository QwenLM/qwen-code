/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  getPostCompactMessages,
  retainCompactionPrefix,
} from './compaction-prefix.js';
import { buildPostCompactHistory } from './compact-utils.js';
import {
  normalizeMessagesForAPI,
  convertMessages,
} from '../protocol/provider/request-converter.js';
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
} from '../protocol/transcript/conversions.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import {
  DateChangeAttachment,
  ModelAttachment,
  SkillListingAttachment,
  PostCompactRestoredFilesAttachment,
} from '../attachments/types.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { getSkillListingAttachments } from '../attachments/generators/skill-generators.js';
import { getCriticalSystemReminderAttachment } from '../attachments/generators/system-generators.js';
import { finalizePostCompact } from './post-compact-finalize.js';
import type { Config } from '../config/config.js';
import type { Message } from './message-types.js';
import { emptySnapshotSource } from '../test-utils/listed-model.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { sha1 } from '../utils/paths.js';

const inspectDigest = sha1(JSON.stringify(['inspect', 'inspect files']));

function fixture() {
  const first = createAssistantMessage({
    messageId: 'old',
    model: 'test',
    blocks: [{ type: 'text', text: 'old response' }],
    stopReason: 'end_turn',
  });
  const kept = createAssistantMessage({
    model: 'test',
    messageId: 'kept',
    blocks: [
      {
        type: 'tool_use',
        id: 'read-kept',
        name: 'Read',
        input: { file_path: '/tmp/kept.ts' },
      },
    ],
  });
  const result = createToolResultMessage(
    [
      {
        type: 'tool_result',
        tool_use_id: 'read-kept',
        content: 'KEPT_RESULT',
        is_error: false,
      },
    ],
    kept.uuid,
  );
  const listing = createAttachmentMessage(
    new SkillListingAttachment({
      type: 'skill_listing',
      names: ['inspect'],
      fingerprints: [{ name: 'inspect', digest: inspectDigest }],
      skillCount: 1,
      isInitial: true,
      content: '- inspect: inspect files',
    }),
  );
  const sections = [
    listing,
    createAttachmentMessage(
      new DateChangeAttachment({
        type: 'date_change',
        newDate: '2026-11-11',
        isInitial: true,
      }),
    ),
    ...['Environment', 'Auto Mode', 'hook', 'Agent tool', 'gitStatus'].map(
      (text) =>
        createUserMessage(`<system-reminder>${text}</system-reminder>`, {
          isMeta: true,
        }),
    ),
  ];
  const startup = createUserMessage(
    '<system-reminder>agentsMd</system-reminder>',
    { isMeta: true },
  );
  const history = [
    createUserMessage('M1_TASK'),
    ...sections,
    first,
    createUserMessage('M8_TASK'),
    kept,
    result,
  ];
  return { history, sections, startup, kept, result };
}

function compact(history: Message[]) {
  const next = buildPostCompactHistory('SUMMARY', [], new Set(), {
    trigger: 'auto',
    preTokens: 10000,
  });
  retainCompactionPrefix(history, next);
  return next;
}

describe('post-compaction delivery', () => {
  it('does not redeliver a pending tool call retained by full-summary recovery', () => {
    const { kept } = fixture();
    const next = buildPostCompactHistory('SUMMARY', [kept], new Set(), {
      trigger: 'auto',
      preTokens: 10000,
    });
    expect(next.at(-1)).toBe(kept);
    expect(next[0]).not.toHaveProperty('compactMetadata.preservedSegment');
    expect(getPostCompactMessages([kept], next)).toEqual(next.slice(0, -1));
  });

  it('delivers only new messages while leaving retained tool calls, results and history intact', () => {
    const { history, kept, result } = fixture();
    const user = createUserMessage('Next task');
    const prefixAssistant = createAssistantMessage({
      messageId: 'prefix',
      model: 'test',
      blocks: [{ type: 'text', text: 'Context' }],
    });
    const next = buildPostCompactHistory('SUMMARY', [], new Set(), {
      trigger: 'auto',
      preTokens: 10000,
    });
    retainCompactionPrefix(history, next, [kept, result, user]);
    next.push(prefixAssistant, kept, result, user);
    const before = structuredClone(next);
    const delivered = getPostCompactMessages([...history, user], next);

    expect(delivered).toEqual(next.slice(0, -3));
    expect(delivered).toContain(prefixAssistant);
    expect(next).toEqual(before);
    for (const message of delivered) expect(next).toContain(message);
  });

  it.each([undefined, []])(
    'excludes retained history even without a retained UUID list (%s)',
    (messageUuids) => {
      const { history } = fixture();
      const next = buildPostCompactHistory('SUMMARY', [], new Set(), {
        trigger: 'auto',
        preTokens: 10000,
      });
      const boundary = next.find((message) => message.type === 'system');
      if (!boundary?.compactMetadata) throw new Error('Expected boundary');
      boundary.compactMetadata.preservedSegment = {
        headUuid: 'head',
        anchorUuid: 'anchor',
        tailUuid: 'tail',
        messageUuids,
      };
      const additions = [...next];
      next.push(...history);
      expect(getPostCompactMessages(history, next)).toEqual(additions);
      expect(getPostCompactMessages(history, history)).toEqual([]);
    },
  );
});

describe('segmented user context assembly', () => {
  it(
    'preserves the user prefix and places restored files chronologically after the retained tool result',
    () => {
      const { history, startup, kept, result } = fixture();
      const before = normalizeMessagesForAPI([startup, ...history]);
      const prefixContent = before[0].content;
      if (!Array.isArray(prefixContent)) throw new Error('Expected prefix blocks');
      const expected = prefixContent.filter(
        (b: { text?: string }) => b.text?.trim() !== 'M1_TASK',
      );
      const next = compact(history);
      next.push(kept, result);
      const recovery = createAttachmentMessage(
        new PostCompactRestoredFilesAttachment({
          type: 'post_compact_restored_files',
          files: [
            {
              filePath: '/tmp/restored.ts',
              content: 'RECOVERED_FILE',
              truncated: false,
            },
          ],
        }),
      );
      next.push(recovery);
      const after = normalizeMessagesForAPI([startup, ...next]);
      expect(after[0].role).toBe('user');
      const restoredContent = after[0].content;
      if (!Array.isArray(restoredContent)) throw new Error('Expected restored blocks');
      expect(
        restoredContent
          .slice(0, expected.length)
          .map((b: { text: string }) => b.text.trim()),
      ).toEqual(expected.map((b: { text: string }) => b.text.trim()));
      expect(JSON.stringify(after[0])).not.toContain('RECOVERED_FILE');
      expect(after[2]).toMatchObject({ role: 'tool', toolCallId: 'read-kept' });
      expect(String(after[2].content)).toContain('KEPT_RESULT');
      expect(String(after[2].content)).toContain('RECOVERED_FILE');
      expect(String(after[2].content).indexOf('KEPT_RESULT')).toBeLessThan(
        String(after[2].content).indexOf('RECOVERED_FILE'),
      );
      expect(next.at(-2)).toBe(result);
      const wire = convertMessages(after);
      expect(wire.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
      expect(String(wire[2].content)).toContain('KEPT_RESULT');
      expect(String(wire[2].content)).toContain('RECOVERED_FILE');
      expect(JSON.stringify(after).match(/RECOVERED_FILE/g)).toHaveLength(1);
      expect(JSON.stringify(after).match(/KEPT_RESULT/g)).toHaveLength(1);
      // Metadata survives JSONL round-trip, without provider-visible flags.
      expect(
        normalizeMessagesForAPI([startup, ...JSON.parse(JSON.stringify(next))]),
      ).toEqual(after);
      expect(JSON.stringify(wire)).not.toContain('isCompactionPrefix');
    },
  );

  it('keeps multimodal restored files paired with their Read call outside tool_result', () => {
    const { history, startup, kept, result } = fixture();
    const next = compact(history);
    next.push(kept, result);
    next.push(
      createAttachmentMessage(
        new PostCompactRestoredFilesAttachment({
          type: 'post_compact_restored_files',
          files: [
            {
              filePath: '/tmp/notebook.ipynb',
              content: '',
              truncated: false,
              formattedParts: [
                { type: 'text', text: 'cell 1 output' },
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    mediaType: 'image/png',
                    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    const after = normalizeMessagesForAPI([startup, ...next]);
    expect(after.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(after[2].content).toBe('KEPT_RESULT');
    expect(JSON.stringify(after[3])).toContain('Called the Read tool');
    expect(JSON.stringify(after[3])).toContain('/tmp/notebook.ipynb');
    expect(JSON.stringify(after[3])).toContain('"type":"image"');
  });

  it('still folds separate text-only system reminders into tool_result when the user also sends an image', () => {
    const { history, startup, kept, result } = fixture();
    const next = compact(history);
    next.push(kept, result);
    next.push(
      createAttachmentMessage(
        getCriticalSystemReminderAttachment('SEPARATE_REMINDER'),
      ),
    );
    next.push({
      type: 'user',
      uuid: 'user-image-turn',
      timestamp: '2026-09-14T00:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this screenshot' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            },
          },
        ],
      },
    });
    const after = normalizeMessagesForAPI([startup, ...next]);
    expect(after.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(String(after[2].content)).toContain('KEPT_RESULT');
    expect(String(after[2].content)).toContain('SEPARATE_REMINDER');
    expect(JSON.stringify(after[3])).not.toContain('SEPARATE_REMINDER');
    expect(JSON.stringify(after[3])).toContain('Look at this screenshot');
    expect(JSON.stringify(after[3])).toContain('"type":"image"');
  });

  it('does not capture user tasks, old tools, or repeat prefixes on the next compaction', () => {
    const { history, sections, kept, result } = fixture();
    const next = compact(history);
    expect(
      next.filter((m) => m.isCompactionPrefix && !m.isCompactSummary),
    ).toHaveLength(sections.length);
    expect(JSON.stringify(next)).not.toContain('M1_TASK');
    next.push(kept, result);
    const again = compact(next);
    expect(
      again.filter((m) => m.isCompactionPrefix && !m.isCompactSummary),
    ).toHaveLength(sections.length);
  });

  it('restores retained listing baselines rather than re-announcing an unchanged skill at the tool tail', async () => {
    const { history } = fixture();
    const next = compact(history);
    const ctx = createAttachmentContext('/tmp');
    const config = {
      getApprovedPlanPath: () => null,
      isPlanMode: () => false,
      isWorkflowsEnabled: () => false,
      getModel: () => 'test',
      getModelProviderManager: emptySnapshotSource.getModelProviderManager,
      getToolRegistry: () => ({ hasToolEnabled: () => true }),
      getSkillManager: () => ({
        getActiveSkillsWithTimestamp: () => [],
        getModelVisibleSkills: () => [
          {
            name: 'inspect',
            description: 'inspect files',
            location: '/tmp/inspect',
            body: '',
          },
        ],
        isAdminEnabled: () => true,
        getUsageScore: () => 0,
        getSkillVisibilityOverride: () => undefined,
      }),
      getSkillVisibilityOverrides: () => ({}),
      getSkillListingMaxDescChars: () => 160,
      getSkillListingBudgetFraction: () => 0.05,
    } as unknown as Config;
    const restored = await finalizePostCompact({
      workingHistory: history,
      newHistory: next,
      targetDir: '/tmp',
      ctx,
      config,
    });
    expect(
      restored.attachmentMessages.filter(
        (m) => m.attachment.type === 'skill_listing',
      ),
    ).toEqual([]);
    expect([...ctx.sentSkillFingerprints.get('main')!]).toEqual([
      ['inspect', inspectDigest],
    ]);
  });

  it.each(['changed', 'retained-delta', 'legacy'] as const)(
    'restores per-skill fingerprints from retained history: %s',
    async (state) => {
      const ctx = createAttachmentContext('/tmp', 'worker');
      const otherScope = new Map([['other', 'unrelated-digest']]);
      ctx.sentSkillFingerprints.set('other-agent', otherScope);
      const skills = ['inspect', 'audit'].map((name) => ({
        name,
        description: `${name} files`,
        location: `/tmp/${name}`,
        skillRoot: `/tmp/${name}`,
        body: '',
      }));
      const [initial] = await getSkillListingAttachments(ctx, skills);
      const { history } = fixture();
      if (state === 'legacy') delete initial.fingerprints;
      history[1] = createAttachmentMessage(initial);
      const next = compact(history);
      const currentSkills = [
        skills[0],
        { ...skills[1], description: 'audit changed files' },
      ];
      if (state === 'retained-delta') {
        const [delta] = await getSkillListingAttachments(ctx, currentSkills);
        next.push(createAttachmentMessage(delta));
      }
      const config = {
        getApprovedPlanPath: () => null,
        isPlanMode: () => false,
        getModel: () => 'test',
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
        getToolRegistry: () => ({ hasToolEnabled: () => true }),
        getSkillManager: () => ({
          getActiveSkillsWithTimestamp: () => [],
          getModelVisibleSkills: () => currentSkills,
          isAdminEnabled: () => true,
          getUsageScore: () => 0,
          getSkillVisibilityOverride: () => undefined,
        }),
        getSkillVisibilityOverrides: () => ({}),
        getSkillListingMaxDescChars: () => 160,
        getSkillListingBudgetFraction: () => 0.05,
      } as unknown as Config;

      const restored = await finalizePostCompact({
        workingHistory: history,
        newHistory: next,
        targetDir: '/tmp',
        ctx,
        config,
      });
      const listings = restored.attachmentMessages.filter(
        (message) => message.attachment.type === 'skill_listing',
      );
      const expectedNames =
        state === 'legacy' ? ['inspect', 'audit'] : ['audit'];
      expect(listings).toMatchObject(
        state === 'retained-delta'
          ? []
          : [{ attachment: { names: expectedNames, isInitial: false } }],
      );
      expect(await getSkillListingAttachments(ctx, currentSkills)).toEqual([]);
      expect(ctx.sentSkillFingerprints.get('other-agent')).toBe(otherScope);
      expect([...otherScope]).toEqual([['other', 'unrelated-digest']]);
    },
  );

  it('does not re-emit agent_listing_delta when effectiveModel falls back to config.getModel()', async () => {
    const ctx = createAttachmentContext('/tmp');
    const getAvailableAgentListing = vi.fn((model?: string) => [
      {
        name: 'Explore',
        description: 'Fast read-only search agent',
        toolPolicy:
          model === 'qwen4-max'
            ? 'All tools except Edit, TaskCreate'
            : 'All tools except Edit',
      },
    ]);
    const toolRegistry = {
      hasToolEnabled: () => true,
      getTool: (name: string) =>
        name === 'Agent'
          ? {
              getAvailableAgentListing,
              isAgentTypeAvailable: () => true,
            }
          : undefined,
    };
    const agentRegistry = {
      getAgentListing: getAvailableAgentListing,
    };
    const { history } = fixture();
    const { AgentListingDeltaAttachment } = await import(
      '../attachments/models/agent-attachments.js'
    );
    history.splice(
      1,
      0,
      createAttachmentMessage(
        new AgentListingDeltaAttachment({
          type: 'agent_listing_delta',
          isInitial: true,
          addedTypes: ['Explore'],
          addedLines: [
            '- Explore: Fast read-only search agent (Tools: All tools except Edit, TaskCreate)',
          ],
          removedTypes: [],
          showConcurrencyNote: true,
        }),
      ),
    );
    const next = compact(history);
    const config = makeFakeConfig({
      model: 'qwen4-max',
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    vi.spyOn(config, 'getApprovedPlanPath').mockReturnValue(undefined);
    vi.spyOn(config, 'isPlanMode').mockReturnValue(false);
    vi.spyOn(config, 'getModel').mockReturnValue('qwen4-max');
    vi.spyOn(config, 'getModelProviderManager').mockReturnValue(
      emptySnapshotSource.getModelProviderManager(),
    );
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(toolRegistry as never);

    const restored = await finalizePostCompact({
      workingHistory: history,
      newHistory: next,
      targetDir: '/tmp',
      ctx,
      config,
      // Intentionally omit effectiveModel & toolRegistry to verify fallback parity
      externalContext: { agentRegistry } as unknown as Parameters<
        typeof finalizePostCompact
      >[0]['externalContext'],
    });

    const agentDeltas = restored.attachmentMessages.filter(
      (message) => message.attachment.type === 'agent_listing_delta',
    );
    expect(agentDeltas).toEqual([]);
    expect(getAvailableAgentListing).toHaveBeenCalledWith('qwen4-max');
  });

  it('retains model identity attachments in the compaction prefix', () => {
    const { history } = fixture();
    const modelMsg = createAttachmentMessage(
      new ModelAttachment({
        type: 'model',
        identity: { modelId: 'qwen4-max' },
      }),
    );
    history.splice(1, 0, modelMsg);
    const next = compact(history);
    const retained = next.filter(
      (message) =>
        message.type === 'attachment' && message.attachment.type === 'model',
    );
    expect(retained).toHaveLength(1);
    expect(retained[0].isCompactionPrefix).toBe(true);
    const normalized = normalizeMessagesForAPI(
      JSON.parse(JSON.stringify(next)),
    );
    expect(JSON.stringify(normalized)).toContain(
      'You are powered by the model qwen4-max.',
    );
  });
});
