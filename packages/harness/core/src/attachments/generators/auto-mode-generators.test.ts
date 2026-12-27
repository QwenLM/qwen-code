/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CriticalSystemReminderAttachment } from '../models/system-attachments.js';
import { AutoModeAttachment } from '../models/auto-mode-attachments.js';
import { AutoModeExitAttachment } from '../models/auto-mode-attachments.js';
import { UltraEffortEnterAttachment } from '../models/workflow-attachments.js';
import { UltraEffortExitAttachment } from '../models/workflow-attachments.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getAutoModeAttachments,
  getAutoModeExitAttachment,
  getYoloBashReminderAttachments,
  getUltraEffortAttachments,
  AUTO_MODE_ATTACHMENT_CONFIG,
  ULTRA_EFFORT_ATTACHMENT_CONFIG,
} from './auto-mode-generators.js';
import { AutoClassifier } from '../../permissions/permission-modes/auto/auto-classifier.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { Attachment } from '../types.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { SIMPLE_SYSTEM_PROMPT_ENV } from '../../prompts/bundle-resolver.js';
import {
  EDIT_TOOL_NAME,
  SHELL_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../tools/tool-names.js';

function humanTurn(): Message {
  return {
    type: 'user',
    message: { role: 'user', content: 'hi' },
  } as unknown as Message;
}

function toolResultTurn(): Message {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: 'result',
        },
      ],
    },
    sourceToolAssistantUUID: 'assistant-1',
  } as unknown as Message;
}

function unlinkedToolResultTurn(): Message {
  const message = toolResultTurn();
  if (message.type === 'user') {
    delete message.sourceToolAssistantUUID;
  }
  return message;
}

function attachmentMsg(attachment: Attachment): Message {
  return { type: 'attachment', attachment } as unknown as Message;
}

const autoModeMsg = () =>
  attachmentMsg(
    new AutoModeAttachment({ type: 'auto_mode', reminderType: 'full' }),
  );
const autoModeExitMsg = () =>
  attachmentMsg(new AutoModeExitAttachment({ type: 'auto_mode_exit' }));

describe('getAutoModeAttachments', () => {
  it('returns nothing outside auto mode', () => {
    expect(getAutoModeAttachments('default', [])).toEqual([]);
    expect(getAutoModeAttachments('yolo', [])).toEqual([]);
    expect(getAutoModeAttachments(undefined, [])).toEqual([]);
  });

  it('attaches a full reminder on the first turn in auto mode', () => {
    expect(getAutoModeAttachments('auto', [])).toEqual([
      { type: 'auto_mode', reminderType: 'full' },
    ]);
  });

  it('stays silent until the turn gap has passed', () => {
    const messages = [autoModeMsg(), humanTurn(), humanTurn()];
    expect(getAutoModeAttachments('auto', messages)).toEqual([]);
  });

  it('does not count tool results as human turns', () => {
    const messages: Message[] = [autoModeMsg()];
    for (let i = 0; i < 10; i++) messages.push(toolResultTurn());
    expect(getAutoModeAttachments('auto', messages)).toEqual([]);
  });

  it('attaches a sparse reminder once the turn gap has passed', () => {
    const messages: Message[] = [autoModeMsg()];
    for (
      let i = 0;
      i < AUTO_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS;
      i++
    ) {
      messages.push(humanTurn());
    }
    // Second attachment of this stint → sparse.
    expect(getAutoModeAttachments('auto', messages)).toEqual([
      { type: 'auto_mode', reminderType: 'sparse' },
    ]);
  });

  it('restarts the full/sparse cycle after leaving and re-entering', () => {
    const messages: Message[] = [
      autoModeMsg(),
      autoModeMsg(),
      autoModeExitMsg(),
    ];
    for (
      let i = 0;
      i < AUTO_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS;
      i++
    ) {
      messages.push(humanTurn());
    }
    // The exit boundary hides the earlier attachments, so this is #1 again.
    expect(getAutoModeAttachments('auto', messages)).toEqual([
      { type: 'auto_mode', reminderType: 'full' },
    ]);
  });
});

describe('getAutoModeExitAttachment', () => {
  let classifier: AutoClassifier;

  beforeEach(() => {
    classifier = new AutoClassifier();
  });

  it('returns nothing when auto mode was never left', () => {
    expect(
      getAutoModeExitAttachment(classifier, 'session-1', 'default'),
    ).toEqual([]);
  });

  it('emits once after auto mode was left', () => {
    classifier.setNeedsExitAttachment('session-1', true);
    expect(
      getAutoModeExitAttachment(classifier, 'session-1', 'default', [
        autoModeMsg(),
      ]),
    ).toEqual([{ type: 'auto_mode_exit' }]);
    expect(
      getAutoModeExitAttachment(classifier, 'session-1', 'default'),
    ).toEqual([]);
  });

  it('consumes the exit flag silently when there is no active marker', () => {
    for (const history of [[], [autoModeMsg(), autoModeExitMsg()]]) {
      classifier.setNeedsExitAttachment('session-1', true);
      expect(
        getAutoModeExitAttachment(classifier, 'session-1', 'default', history),
      ).toEqual([]);
      expect(
        getAutoModeExitAttachment(classifier, 'session-1', 'default', [
          autoModeMsg(),
        ]),
      ).toEqual([]);
    }
  });

  it('discards the notice when auto mode was re-entered first', () => {
    classifier.setNeedsExitAttachment('session-1', true);
    expect(getAutoModeExitAttachment(classifier, 'session-1', 'auto')).toEqual(
      [],
    );
  });

  // The reason the flag hangs off the session rather than the module: in a
  // process running two sessions, one leaving Auto must not announce an exit
  // in the other's transcript.
  it('keeps the notice inside the session that left auto mode', () => {
    const other = new AutoClassifier();
    classifier.setNeedsExitAttachment('session-1', true);
    expect(getAutoModeExitAttachment(other, 'session-2', 'default')).toEqual(
      [],
    );
    expect(
      getAutoModeExitAttachment(classifier, 'session-1', 'default', [
        autoModeMsg(),
      ]),
    ).toEqual([{ type: 'auto_mode_exit' }]);
  });

  it('emits nothing when the host never threaded a config', () => {
    expect(
      getAutoModeExitAttachment(undefined, 'session-1', 'default'),
    ).toEqual([]);
  });
});

describe('getUltraEffortAttachments', () => {
  const ultraEnter = (reminderType: 'full' | 'sparse' = 'full') =>
    attachmentMsg(
      new UltraEffortEnterAttachment({
        type: 'ultra_effort_enter',
        reminderType,
      }),
    );
  const ultraExit = () =>
    attachmentMsg(new UltraEffortExitAttachment({ type: 'ultra_effort_exit' }));

  it('emits a full reminder on the first active user turn', () => {
    expect(getUltraEffortAttachments(true, [])).toEqual([
      { type: 'ultra_effort_enter', reminderType: 'full' },
    ]);
  });

  it('emits a sparse reminder after ten ordinary user turns', () => {
    const messages: Message[] = [ultraEnter()];
    for (
      let i = 0;
      i < ULTRA_EFFORT_ATTACHMENT_CONFIG.TURNS_BETWEEN_MAINTENANCE;
      i++
    ) {
      messages.push(humanTurn());
    }
    expect(getUltraEffortAttachments(true, messages)).toEqual([
      { type: 'ultra_effort_enter', reminderType: 'sparse' },
    ]);
  });

  it('does not count tool-result or meta user messages', () => {
    const meta = { ...humanTurn(), isMeta: true } as Message;
    const messages: Message[] = [ultraEnter()];
    for (let i = 0; i < 10; i++) {
      messages.push(toolResultTurn(), unlinkedToolResultTurn(), meta);
    }
    expect(getUltraEffortAttachments(true, messages)).toEqual([]);
  });

  it('emits one exit after leaving and a full reminder after re-entering', () => {
    expect(getUltraEffortAttachments(false, [ultraEnter()])).toEqual([
      { type: 'ultra_effort_exit' },
    ]);
    expect(
      getUltraEffortAttachments(false, [ultraEnter(), ultraExit()]),
    ).toEqual([]);
    expect(
      getUltraEffortAttachments(true, [ultraEnter(), ultraExit()]),
    ).toEqual([{ type: 'ultra_effort_enter', reminderType: 'full' }]);
  });
});

describe('getYoloBashReminderAttachments', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function makeYoloCtx(overrides?: {
    leanBashGuidanceEnabled?: boolean;
    mode?: 'default' | 'yolo' | 'auto';
    planMode?: boolean;
    isMainAgent?: boolean;
    bundle?: 'lean' | 'full';
    toolNames?: string[];
  }) {
    vi.stubEnv(
      SIMPLE_SYSTEM_PROMPT_ENV,
      overrides?.bundle === 'full' ? '0' : '1',
    );
    const config = makeFakeConfig({
      sessionId: 'yolo-test',
      model: 'test-model',
    });
    vi.spyOn(config, 'getModel').mockReturnValue('test-model');
    vi.spyOn(config, 'getSessionState').mockReturnValue({
      sessionId: 'yolo-test',
      startedInYolo: (overrides?.mode ?? 'yolo') === 'yolo',
      leanBashGuidanceEnabled: overrides?.leanBashGuidanceEnabled ?? true,
      modelIdentityAttachmentEnabled: true,
    });
    vi.spyOn(config, 'isPlanMode').mockReturnValue(
      overrides?.planMode ?? false,
    );
    vi.spyOn(config, 'getPermissionMode').mockReturnValue(
      overrides?.mode ?? 'yolo',
    );
    const toolNames = overrides?.toolNames ?? [
      SHELL_TOOL_NAME,
      EDIT_TOOL_NAME,
      WRITE_FILE_TOOL_NAME,
    ];
    const toolRegistry = {
      hasToolEnabled: (name: string) => toolNames.includes(name),
    };
    return {
      ctx: {
        config,
        isMainAgent: overrides?.isMainAgent ?? true,
      },
      externalContext: { toolRegistry },
    };
  }

  it('replays a structured bypass steer and deduplicates against the retained history', () => {
    const { ctx, externalContext } = makeYoloCtx();
    const first = getYoloBashReminderAttachments(ctx, externalContext, []);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      type: 'auto_mode',
      bypass: true,
      steerOnly: true,
      bashFirst: true,
      bashFirstSteer: 'relaxed',
    });

    const replay = new AutoModeAttachment(first[0].toTranscript());
    expect(replay.toUserMessages()).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `<system-reminder>
While bypass permissions mode is active:

You can do much of your work through the Bash tool when it is the simpler route: read files with cat, head, or sed -n, search with grep and find, and make small, mechanical file changes with sed, heredocs, or short scripts instead of the dedicated Read, Edit, or Write tools. The choice is yours: prefer Edit or Write when a shell edit would be fragile, such as exact or multi-line replacements, or sed/awk flags that differ between GNU and BSD/macOS.
</system-reminder>`,
          },
        ],
      },
    ]);

    const withReminder = [attachmentMsg(first[0]), humanTurn()];
    expect(
      getYoloBashReminderAttachments(ctx, externalContext, withReminder),
    ).toEqual([]);

    const afterCompact = [
      ...withReminder,
      { type: 'system', subtype: 'compact_boundary', content: '' } as Message,
    ];
    expect(
      getYoloBashReminderAttachments(ctx, externalContext, afterCompact),
    ).toEqual([]);
    expect(
      getYoloBashReminderAttachments(
        ctx,
        externalContext,
        afterCompact.slice(-1),
      ),
    ).toHaveLength(1);
  });

  it('replays the recorded guidance variant without consulting current settings', () => {
    const { ctx, externalContext } = makeYoloCtx();
    const [first] = getYoloBashReminderAttachments(ctx, externalContext);
    const strict = new AutoModeAttachment({
      ...first.toTranscript(),
      bashFirstSteer: 'strict',
    });
    expect(JSON.stringify(strict.toUserMessages())).toContain(
      'Fall back to a dedicated tool only when Bash genuinely cannot do the job.',
    );
  });

  it('uses the last mode marker regardless of text or elapsed turns', () => {
    const { ctx, externalContext } = makeYoloCtx();
    const collect = (...history: Message[]) =>
      getYoloBashReminderAttachments(ctx, externalContext, history);
    const [bypass] = collect();
    const previous = attachmentMsg(bypass);
    const [block] = bypass.toUserMessages()[0].content;
    if (typeof block === 'string' || block.type !== 'text')
      throw new Error('expected text');
    const sameText = attachmentMsg(
      new CriticalSystemReminderAttachment({
        type: 'critical_system_reminder',
        content: block.text.replace(
          /^<system-reminder>\n|\n<\/system-reminder>$/g,
          '',
        ),
      }),
    );
    expect(collect(sameText)).toHaveLength(1);
    expect(collect(autoModeMsg())).toEqual([]);
    expect(
      collect(
        autoModeExitMsg(),
        previous,
        ...Array.from({ length: 12 }, humanTurn),
      ),
    ).toEqual([]);
    expect(collect(previous, autoModeExitMsg())).toHaveLength(1);
    expect(getAutoModeAttachments('auto', [previous])).toMatchObject([
      { type: 'auto_mode', reminderType: 'full' },
    ]);
  });

  it('keeps bypass deduplication across default and plan until an Auto exit', () => {
    const { ctx, externalContext } = makeYoloCtx();
    const collect = (history: Message[]) =>
      getYoloBashReminderAttachments(ctx, externalContext, history);
    const history = [attachmentMsg(collect([])[0])];
    vi.mocked(ctx.config.getPermissionMode).mockReturnValue('default');
    expect(collect([])).toEqual([]);
    vi.mocked(ctx.config.getPermissionMode).mockReturnValue('yolo');
    expect(collect(history)).toEqual([]);
    vi.mocked(ctx.config.isPlanMode).mockReturnValue(true);
    expect(collect([])).toEqual([]);
    vi.mocked(ctx.config.isPlanMode).mockReturnValue(false);
    expect(collect(history)).toEqual([]);
    const classifier = new AutoClassifier();
    classifier.setNeedsExitAttachment('session-1', true);
    const [exit] = getAutoModeExitAttachment(
      classifier,
      'session-1',
      'yolo',
      history,
    );
    expect(exit).toMatchObject({
      type: 'auto_mode_exit',
      bashFirst: true,
      steerOnly: true,
    });
    expect(collect([...history, attachmentMsg(exit)])).toHaveLength(1);
  });

  it.each([
    { names: ['CodeMode'], expected: 0 },
    { names: ['Bash', 'Read'], expected: 0 },
    { names: ['Edit', 'Write'], expected: 0 },
    { names: [], expected: 0 },
    { names: ['Bash', 'Write'], expected: 1 },
  ])(
    'uses the final declarations $names over the registry',
    ({ names, expected }) => {
      const { ctx, externalContext } = makeYoloCtx();
      expect(
        getYoloBashReminderAttachments(ctx, {
          ...externalContext,
          declaredTools: names.map((name) => ({ name })),
        }),
      ).toHaveLength(expected);
    },
  );

  it.each([
    ['selected-model', 'selected-model'],
    [undefined, 'test-model'],
  ])(
    'resolves fallback declarations for model %s',
    (effectiveModel, expected) => {
      const { ctx, externalContext } = makeYoloCtx();
      const declarations = vi.fn(() => [{ name: 'CodeMode' }]);
      expect(
        getYoloBashReminderAttachments(ctx, {
          effectiveModel,
          toolRegistry: {
            ...externalContext.toolRegistry,
            getModelFunctionDeclarations: declarations,
          },
        }),
      ).toEqual([]);
      expect(declarations).toHaveBeenCalledWith(expected);
    },
  );

  it.each([
    { active: true, isMcp: false, expected: 0 },
    { active: false, isMcp: false, expected: 1 },
    { active: true, isMcp: true, expected: 1 },
  ])(
    'checks aliases and active built-in CodeMode ($active, MCP $isMcp)',
    ({ active, isMcp, expected }) => {
      const { ctx, externalContext } = makeYoloCtx();
      expect(
        getYoloBashReminderAttachments(ctx, {
          toolRegistry: {
            ...externalContext.toolRegistry,
            getCodeModeExposure: () => (active ? 'on' : undefined),
          },
          declaredTools: [
            { name: 'shell', aliases: ['Bash'] },
            { name: 'modify', aliases: ['Edit'] },
            { name: 'script', aliases: ['CodeMode'], isMcp },
          ],
        }),
      ).toHaveLength(expected);
    },
  );

  it('uses the same gates for Full and ordinary subagents', () => {
    const subagent = makeYoloCtx({ isMainAgent: false, bundle: 'full' });
    expect(
      getYoloBashReminderAttachments(
        subagent.ctx,
        subagent.externalContext,
        [],
      ),
    ).toHaveLength(1);
  });

  it('respects plan mode, tool presence, and leanBashGuidanceEnabled', () => {
    const plan = makeYoloCtx({ planMode: true });
    expect(
      getYoloBashReminderAttachments(plan.ctx, plan.externalContext, []),
    ).toEqual([]);

    const disabled = makeYoloCtx({ leanBashGuidanceEnabled: false });
    expect(
      getYoloBashReminderAttachments(
        disabled.ctx,
        disabled.externalContext,
        [],
      ),
    ).toEqual([]);

    const noEditors = makeYoloCtx({ toolNames: [SHELL_TOOL_NAME] });
    expect(
      getYoloBashReminderAttachments(
        noEditors.ctx,
        noEditors.externalContext,
        [],
      ),
    ).toEqual([]);
  });
});
