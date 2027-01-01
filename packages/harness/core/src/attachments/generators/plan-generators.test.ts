/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlanStateManager } from '../../plan/planStateManager.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import type { Message } from '../../protocol/transcript/message.js';
import { createAttachmentMessage } from '../factory.js';
import { createAttachmentContext } from '../get-attachments.js';
import {
  PlanModeAttachment,
  PlanModeExitAttachment,
  PlanModeReentryAttachment,
} from '../types.js';
import {
  getPlanModeAttachments,
  getPlanModeExitAttachment,
  getPlanModeReentryAttachment,
} from './plan-generators.js';

describe('plan reminder history scheduling', () => {
  let directory: string;
  let manager: PlanStateManager;
  let ctx: ReturnType<typeof createAttachmentContext>;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'plan-reminder-'));
    manager = new PlanStateManager();
    manager.enter();
    ctx = createAttachmentContext(directory);
    ctx.currentPlanFilePath = path.join(directory, 'plan.md');
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const turns = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      createUserMessage(`turn ${index}`),
    );
  const lastReminder = () =>
    createAttachmentMessage(
      new PlanModeAttachment({
        type: 'plan_mode',
        reminderType: 'full',
        isActive: true,
        planFilePath: ctx.currentPlanFilePath!,
        planExists: false,
      }),
    );
  const generate = (messages: Message[] = []) =>
    getPlanModeAttachments(ctx, undefined, manager, messages);

  it('emits full on entry using the current path from a legacy host', () => {
    manager.enableInterviewPhase();
    const [attachment] = generate();
    expect(attachment).toMatchObject({
      reminderType: 'full',
      isSubAgent: false,
      planFilePath: ctx.currentPlanFilePath,
      planExists: false,
    });
    expect(attachment.toTranscript()).not.toHaveProperty('interviewPhase');
    expect(attachment.toTranscript()).not.toHaveProperty('explorationTools');
    expect(JSON.stringify(attachment.toUserMessages())).toContain('Phase 1:');
    expect(JSON.stringify(attachment.toUserMessages())).not.toContain(
      '1. **Explore**',
    );
  });

  it('sends a full reminder when a restored fileless plan becomes file-backed', () => {
    const fileless = lastReminder();
    delete fileless.attachment['planFilePath'];
    const [restored] = generate([fileless]);
    expect(restored).toMatchObject({
      reminderType: 'full',
      planFilePath: ctx.currentPlanFilePath,
    });
    expect(generate([fileless, createAttachmentMessage(restored)])).toEqual([]);
  });

  it('requires an active plan and a known plan path', () => {
    manager.exit();
    expect(generate()).toEqual([]);
    manager.enter();
    ctx.currentPlanFilePath = undefined;
    expect(generate()).toEqual([]);
  });

  it('emits nothing through four human messages and sparse at the fifth', () => {
    const messages = [lastReminder(), ...turns(4)];
    expect(generate(messages)).toEqual([]);
    messages.push(createUserMessage('fifth'));
    const [attachment] = generate(messages);
    expect(attachment.reminderType).toBe('sparse');
    messages.push(createAttachmentMessage(attachment));
    expect(generate(messages)).toEqual([]);
  });

  it('does not count meta messages, tool results, or mixed tool-result messages', () => {
    const messages: Message[] = [
      lastReminder(),
      ...turns(4),
      createUserMessage('synthetic reminder', { isMeta: true }),
      createUserMessage('summary', { isMeta: true, isCompactSummary: true }),
      // Old transcripts may lack sourceToolAssistantUUID entirely.
      createUserMessage([
        { type: 'tool_result', tool_use_id: 'read', content: 'done' },
      ]),
      createUserMessage([
        { type: 'text', text: 'tool context' },
        { type: 'tool_result', tool_use_id: 'bash', content: 'done' },
      ]),
    ];
    expect(generate(messages)).toEqual([]);
    messages.push(createUserMessage('next human prompt'));
    expect(generate(messages)[0].reminderType).toBe('sparse');
  });

  it('uses message content rather than the optional source UUID to count turns', () => {
    const prompt = createUserMessage('actual prompt');
    prompt.sourceToolAssistantUUID = 'legacy-link';
    expect(
      generate([lastReminder(), ...turns(4), prompt])[0].reminderType,
    ).toBe('sparse');
  });

  it('does not mistake an incomplete legacy tool_result block for a tool result', () => {
    const malformed = createUserMessage('legacy input');
    malformed.message.content = [
      { type: 'tool_result', content: 'missing tool_use_id' },
    ] as unknown as typeof malformed.message.content;
    expect(
      generate([lastReminder(), ...turns(4), malformed])[0].reminderType,
    ).toBe('sparse');
  });

  it('cycles full at reminders 1, 6, and 11 using persisted history', () => {
    const messages: Message[] = [];
    const types: string[] = [];
    for (let index = 0; index < 11; index++) {
      const [attachment] = generate(messages);
      types.push(attachment.reminderType);
      messages.push(createAttachmentMessage(attachment), ...turns(5));
    }
    expect(types).toEqual([
      'full',
      'sparse',
      'sparse',
      'sparse',
      'sparse',
      'full',
      'sparse',
      'sparse',
      'sparse',
      'sparse',
      'full',
    ]);
  });

  it('counts reentry as a throttle boundary but not as a full/sparse reminder', () => {
    const reentry = createAttachmentMessage(
      new PlanModeReentryAttachment({
        type: 'plan_mode_reentry',
        planFilePath: ctx.currentPlanFilePath!,
      }),
    );
    expect(generate([reentry, ...turns(4)])).toEqual([]);
    expect(generate([reentry, ...turns(5)])[0].reminderType).toBe('full');
  });

  it('resets the cycle at an exit and after compaction removes reminder history', () => {
    const exit = createAttachmentMessage(
      new PlanModeExitAttachment({
        type: 'plan_mode_exit',
        planFilePath: ctx.currentPlanFilePath!,
        planExists: false,
      }),
    );
    expect(generate([lastReminder(), exit])[0].reminderType).toBe('full');
    const summary = createUserMessage('compacted history', {
      isMeta: true,
      isCompactSummary: true,
    });
    expect(generate([summary])[0].reminderType).toBe('full');
    const compactReminder = createAttachmentMessage(generate([summary])[0]);
    expect(generate([summary, compactReminder])).toEqual([]);
  });

  it('uses the same schedule for subagents without adding the main Phase 1', () => {
    ctx.isMainAgent = false;
    ctx.agentId = 'child';
    const [attachment] = getPlanModeAttachments(
      ctx,
      { plansDir: directory, sessionId: 'session' },
      manager,
      [],
    );
    expect(attachment.isSubAgent).toBe(true);
    expect(attachment.planFilePath).toContain('-agent-child.md');
    expect(JSON.stringify(attachment.toUserMessages())).not.toContain(
      'Phase 1:',
    );
    expect(generate([createAttachmentMessage(attachment)])).toEqual([]);
  });

  it('requires an exit and an existing plan before consuming reentry', () => {
    writeFileSync(ctx.currentPlanFilePath!, 'existing plan');
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toEqual([]);
    rmSync(ctx.currentPlanFilePath!);
    manager.exit();
    manager.enter();
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toEqual([]);
    writeFileSync(ctx.currentPlanFilePath!, 'restored plan');
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toHaveLength(
      1,
    );
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toEqual([]);
  });

  it('does not consume reentry while inactive or when the path is unknown', () => {
    manager.exit();
    manager.enter();
    manager.exit();
    writeFileSync(ctx.currentPlanFilePath!, 'existing plan');
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toEqual([]);
    manager.enter();
    const planFilePath = ctx.currentPlanFilePath;
    ctx.currentPlanFilePath = undefined;
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toEqual([]);
    ctx.currentPlanFilePath = planFilePath;
    expect(getPlanModeReentryAttachment(ctx, undefined, manager)).toHaveLength(
      1,
    );
  });

  it('recovers exit from history without a runtime flag and stops at an exit marker', () => {
    const restored = new PlanStateManager();
    writeFileSync(ctx.currentPlanFilePath!, 'existing plan');
    const messages: Message[] = [lastReminder()];
    const [exit] = getPlanModeExitAttachment(
      ctx,
      undefined,
      restored,
      messages,
    );
    expect(exit).toMatchObject({
      planExists: true,
      planFilePath: ctx.currentPlanFilePath,
    });
    messages.push(createAttachmentMessage(exit));
    expect(
      getPlanModeExitAttachment(ctx, undefined, restored, messages),
    ).toEqual([]);
  });

  it('emits a runtime exit once, without assuming the plan file exists', () => {
    manager.exit();
    expect(
      getPlanModeExitAttachment(ctx, undefined, manager)[0].planExists,
    ).toBe(false);
    expect(getPlanModeExitAttachment(ctx, undefined, manager)).toEqual([]);
    manager.enter();
    expect(
      getPlanModeExitAttachment(ctx, undefined, manager, [lastReminder()]),
    ).toEqual([]);
  });
});
