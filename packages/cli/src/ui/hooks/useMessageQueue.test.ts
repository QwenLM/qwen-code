/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { GoalTurnHost, GoalTurnPermit } from '@qwen-code/qwen-code-core';
import { useMessageQueue } from './useMessageQueue.js';
import { expandPendingPastePlaceholders } from '../utils/paste-placeholders.js';

describe('useMessageQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('preserves a restored steering decision and sends that message separately', () => {
    const { result } = renderHook(() => useMessageQueue());
    const promptHook = { additionalContext: 'attached context' };
    act(() => {
      result.current.addMessage('checked');
      const [checked] = result.current.drainQueue();
      checked.promptHook = promptHook;
      result.current.addMessage('unchecked');
      result.current.restoreMessages([checked]);
      expect(result.current.popNextSubmission()).toMatchObject({
        modelText: 'checked',
        turnKey: checked.key,
        promptHook,
      });
      expect(result.current.popNextSubmission()).toMatchObject({
        modelText: 'unchecked',
      });
    });
  });

  it('aggregates only declared human input while preserving every display projection', () => {
    const { result } = renderHook(() => useMessageQueue());
    const literal =
      '<system-reminder>literal</system-reminder>\nworkflow inspect';
    act(() => {
      result.current.addMessage(
        'expanded unknown workflow',
        false,
        undefined,
        false,
        { displayText: literal },
      );
      result.current.addMessage(
        'expanded human payload',
        false,
        undefined,
        false,
        { displayText: 'look @file', humanInput: { text: 'look @file' } },
      );
    });
    expect(result.current.messageQueue).toEqual([literal, 'look @file']);
    const popped = result.current.popNextSubmission();
    expect(popped).toMatchObject({
      kind: 'user',
      modelText: 'expanded unknown workflow\n\nexpanded human payload',
      displayText: `${literal}\n\nlook @file`,
      humanInput: { text: 'look @file' },
      hasUnknownInput: true,
    });
  });

  it('restores human and display metadata after a failed admission without changing hook provenance', () => {
    const { result } = renderHook(() => useMessageQueue());
    const displayText =
      '<system-reminder>literal</system-reminder>\nultracode audit';
    const humanInput = { text: displayText };
    act(() => {
      result.current.restoreMessages(
        ['model-only notice'],
        undefined,
        true,
        false,
        { displayText, humanInput },
      );
    });
    const restored = result.current.popAllMessages();
    expect(restored).toMatchObject({
      modelText: 'model-only notice',
      displayText,
      humanInput,
    });
    expect(restored?.submittedPrompt).toBeUndefined();
    expect('submittedPrompt' in restored!).toBe(false);
  });

  it('keeps colliding queued paste bodies editable without promoting unknown members', () => {
    const { result } = renderHook(() => useMessageQueue());
    const placeholder = '[Pasted Content 1200 chars]';
    const firstBody = 'first workflow payload'.padEnd(1200, 'x');
    const secondBody = 'second ultracode payload'.padEnd(1200, 'y');
    act(() => {
      result.current.addMessage(firstBody, false, undefined, false, {
        displayText: placeholder,
        humanInput: { text: placeholder },
        pasteExpansions: new Map([[placeholder, firstBody]]),
      });
      result.current.addMessage(secondBody, false, undefined, false, {
        displayText: placeholder,
        pasteExpansions: new Map([[placeholder, secondBody]]),
      });
    });
    const popped = result.current.popAllMessages();
    expect(popped).toMatchObject({
      modelText: `${firstBody}\n\n${secondBody}`,
      displayText: `${placeholder}\n\n${placeholder} #2`,
      humanInput: { text: placeholder },
      hasUnknownInput: true,
    });
    expect(
      expandPendingPastePlaceholders(
        `${popped?.displayText}\nappend instruction`,
        popped?.pasteExpansions ?? new Map(),
      ),
    ).toBe(`${firstBody}\n\n${secondBody}\nappend instruction`);
    act(() => {
      result.current.restoreMessages(
        [popped!.modelText],
        popped!.submittedPrompt,
        true,
        false,
        {
          displayText: popped!.displayText,
          humanInput: popped!.humanInput,
          hasUnknownInput: popped!.hasUnknownInput,
          pasteExpansions: popped!.pasteExpansions,
        },
      );
    });
    expect(result.current.popAllMessages()).toMatchObject({
      humanInput: { text: placeholder },
      hasUnknownInput: true,
    });
  });

  it('keeps an earlier map-less queued placeholder inert when a later paste reuses its base', () => {
    const { result } = renderHook(() => useMessageQueue());
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'N'.repeat(1200);
    act(() => {
      result.current.addMessage(placeholder, false, undefined, false, {
        displayText: placeholder,
      });
      result.current.addMessage(body, false, undefined, false, {
        displayText: placeholder,
        pasteExpansions: new Map([[placeholder, body]]),
      });
    });
    const popped = result.current.popAllMessages();
    expect(popped).toMatchObject({
      displayText: `${placeholder}\n\n${placeholder} #2`,
      pasteExpansions: new Map([[`${placeholder} #2`, body]]),
    });
    expect(
      expandPendingPastePlaceholders(
        popped?.displayText ?? '',
        popped?.pasteExpansions ?? new Map(),
      ),
    ).toBe(`${placeholder}\n\n${body}`);
  });

  it('reserves literal labels following a queued paste', () => {
    const { result } = renderHook(() => useMessageQueue());
    const base = '[Pasted Content 1200 chars]';
    const body = 'N'.repeat(1200);
    act(() => {
      result.current.addMessage(body, false, undefined, false, {
        displayText: base,
        pasteExpansions: new Map([[base, body]]),
      });
      result.current.addMessage(base, false, undefined, false, {
        displayText: base,
      });
      result.current.addMessage(base + ' #2', false, undefined, false, {
        displayText: base + ' #2',
      });
    });
    const popped = result.current.popAllMessages();
    expect(
      expandPendingPastePlaceholders(
        popped?.displayText ?? '',
        popped?.pasteExpansions ?? new Map(),
      ),
    ).toBe(`${body}\n\n${base}\n\n${base} #2`);
  });

  it('should initialize with empty queue', () => {
    const { result } = renderHook(() => useMessageQueue());

    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.getQueuedMessagesText()).toBe('');
  });

  it('should add messages to queue', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Test message 1');
      result.current.addMessage('Test message 2');
    });

    expect(result.current.messageQueue).toEqual([
      'Test message 1',
      'Test message 2',
    ]);
  });

  it('should filter out empty messages', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Valid message');
      result.current.addMessage('   '); // Only whitespace
      result.current.addMessage(''); // Empty
      result.current.addMessage('Another valid message');
    });

    expect(result.current.messageQueue).toEqual([
      'Valid message',
      'Another valid message',
    ]);
  });

  it('should clear queue', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Test message');
    });

    expect(result.current.messageQueue).toEqual(['Test message']);

    act(() => {
      result.current.clearQueue();
    });

    expect(result.current.messageQueue).toEqual([]);
  });

  it('should return queued messages as text with double newlines', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Message 1');
      result.current.addMessage('Message 2');
      result.current.addMessage('Message 3');
    });

    expect(result.current.getQueuedMessagesText()).toBe(
      'Message 1\n\nMessage 2\n\nMessage 3',
    );
  });

  it('keeps one hidden Goal turn out of the public queue and wakes dequeue', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 2,
      turnId: 'turn-1',
    };
    const input: Parameters<GoalTurnHost['startGoalTurn']>[0] = {
      permit,
      continuationContext: 'Continue the active Goal',
      objectiveUpdated: true,
      windDown: true,
      verifierFeedback: 'Need stronger evidence',
    };
    const { result } = renderHook(() => useMessageQueue());
    const queue = result.current as typeof result.current & {
      enqueueGoalTurn?: (value: typeof input) => void;
      pendingSubmissionCount?: number;
      popNextSubmission?: () => unknown;
    };

    expect(queue.enqueueGoalTurn).toBeTypeOf('function');
    act(() => {
      queue.enqueueGoalTurn!(input);
      queue.enqueueGoalTurn!(input);
    });

    expect(result.current.messageQueue).toEqual([]);
    expect((result.current as typeof queue).pendingSubmissionCount).toBe(1);

    let submission: unknown;
    act(() => {
      submission = queue.popNextSubmission!();
    });
    expect(submission).toEqual({
      kind: 'goal',
      permit,
      turnKey: 'goal-runtime:turn-1',
      continuationContext: 'Continue the active Goal',
      objectiveUpdated: true,
      windDown: true,
      verifierFeedback: 'Need stronger evidence',
    });
    expect(queue.popNextSubmission!()).toBeNull();
  });

  it('peeks a stable plain-user batch key without consuming messages', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('first prompt');
      result.current.addMessage('/help');
      result.current.addMessage('second prompt');
    });
    const queue = result.current as typeof result.current & {
      peekNextUserBatchKey?: () => string | undefined;
      popNextSubmission: () => unknown;
    };

    expect(queue.peekNextUserBatchKey).toBeTypeOf('function');
    const firstPeek = queue.peekNextUserBatchKey!();
    const secondPeek = queue.peekNextUserBatchKey!();

    expect(firstPeek).toEqual(expect.any(String));
    expect(secondPeek).toBe(firstPeek);
    expect(result.current.messageQueue).toEqual([
      'first prompt',
      '/help',
      'second prompt',
    ]);

    let submission: unknown;
    act(() => {
      submission = queue.popNextSubmission();
    });
    expect(submission).toEqual({
      kind: 'user',
      modelText: 'first prompt\n\nsecond prompt',
      turnKey: firstPeek,
    });
    expect(result.current.messageQueue).toEqual(['/help']);
    expect(queue.peekNextUserBatchKey!()).toBeUndefined();
  });

  it('pops a slash-command-headed queue one command at a time in normal mode', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('/model');
      result.current.addMessage('/help');
    });

    let submission: ReturnType<typeof result.current.popNextSubmission> = null;
    act(() => {
      submission = result.current.popNextSubmission();
    });

    expect(submission).toMatchObject({ kind: 'user', modelText: '/model' });
    expect(result.current.messageQueue).toEqual(['/help']);

    let second: ReturnType<typeof result.current.popNextSubmission> = null;
    act(() => {
      second = result.current.popNextSubmission();
    });

    expect(second).toMatchObject({ kind: 'user', modelText: '/help' });
    expect(result.current.messageQueue).toEqual([]);
  });

  // #11626: shell intent is recorded when the message enters the queue and
  // travels with the entry, so the drain routes on the submit-time decision
  // instead of the live shell-mode flag.
  describe('shell intent', () => {
    it('returns the recorded shell intent with the popped submission', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('gh workflow list', false, undefined, true);
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });

      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'gh workflow list',
        shellMode: true,
      });
    });

    it('keeps shell commands and model prompts in separate batches in submission order', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('model one', false, undefined, false);
        result.current.addMessage('ls -la', false, undefined, true);
        result.current.addMessage('model two', false, undefined, false);
      });

      // The batch is the contiguous same-intent run from the head, so each
      // entry keeps its own routing decision *and* nothing overtakes an
      // earlier entry queued with a different intent.
      let first: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        first = result.current.popNextSubmission();
      });
      expect(first).toMatchObject({
        kind: 'user',
        modelText: 'model one',
        shellMode: false,
      });
      expect(result.current.messageQueue).toEqual(['ls -la', 'model two']);

      let second: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        second = result.current.popNextSubmission();
      });
      expect(second).toMatchObject({
        kind: 'user',
        modelText: 'ls -la',
        shellMode: true,
      });
      expect(result.current.messageQueue).toEqual(['model two']);

      let third: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        third = result.current.popNextSubmission();
      });
      expect(third).toMatchObject({
        kind: 'user',
        modelText: 'model two',
        shellMode: false,
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('still merges adjacent entries that share one intent', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('model one', false, undefined, false);
        result.current.addMessage('model two', false, undefined, false);
        result.current.addMessage('ls -la', false, undefined, true);
        result.current.addMessage('pwd', false, undefined, true);
      });

      let first: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        first = result.current.popNextSubmission();
      });
      expect(first).toMatchObject({
        kind: 'user',
        modelText: 'model one\n\nmodel two',
        shellMode: false,
      });

      let second: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        second = result.current.popNextSubmission();
      });
      expect(second).toMatchObject({
        kind: 'user',
        modelText: 'ls -la\n\npwd',
        shellMode: true,
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('leaves intent unrecorded for producers that do not pass it', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('remote input');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });

      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'remote input',
      });
      expect(
        (submission as { shellMode?: boolean } | null)?.shellMode,
      ).toBeUndefined();
    });

    it('preserves shell intent across an admission-failure restore', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.restoreMessages(
          ['gh workflow list'],
          undefined,
          true,
          true,
        );
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });

      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'gh workflow list',
        shellMode: true,
      });
    });
  });

  it('hides the plain-user batch key from an active Goal turn reservation', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
    });
    const queue = result.current as typeof result.current & {
      peekNextUserBatchKey?: (goalTurnActive?: boolean) => string | undefined;
    };

    // Idle boundary: the plain message is deliverable, so it is reservable.
    expect(queue.peekNextUserBatchKey!()).toEqual(expect.any(String));
    // Active Goal turn: the two-lane drain gate holds plain messages, so no
    // key is reported and the Goal loop continues instead of reserving a turn
    // the queue will never release.
    expect(queue.peekNextUserBatchKey!(true)).toBeUndefined();
    expect(result.current.messageQueue).toEqual(['queued user']);
    expect(queue.peekNextUserBatchKey!()).toEqual(expect.any(String));
  });

  it('keeps a Goal permit hidden until plain user preprocessing succeeds', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 2,
      turnId: 'turn-user-priority',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'automatic continuation',
      });
      result.current.addMessage('user goes first');
    });
    const userTurnKey = result.current.peekNextUserBatchKey();

    let submission;
    act(() => {
      submission = result.current.popNextSubmission();
    });

    expect(submission).toEqual({
      kind: 'user',
      modelText: 'user goes first',
      turnKey: userTurnKey,
    });
    expect(result.current.pendingSubmissionCount).toBe(1);
    let claimedGoal;
    act(() => {
      claimedGoal = result.current.claimGoalTurn();
    });
    expect(claimedGoal).toEqual({
      kind: 'goal',
      permit,
      turnKey: 'goal-runtime:turn-user-priority',
      continuationContext: 'automatic continuation',
    });
    expect(result.current.pendingSubmissionCount).toBe(0);
  });

  it('defensively copies a Goal permit when it is admitted', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-copy',
      revision: 3,
      turnId: 'turn-copy',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'copy the permit',
      });
    });

    permit.revision = 99;
    let submission: unknown;
    act(() => {
      submission = result.current.popNextSubmission();
    });

    expect(submission).toMatchObject({ kind: 'goal' });
    const goalSubmission = submission as {
      kind: 'goal';
      permit: typeof permit;
    };
    expect(goalSubmission.permit).toEqual({
      goalId: 'goal-copy',
      revision: 3,
      turnId: 'turn-copy',
    });
    expect(goalSubmission.permit).not.toBe(permit);
  });

  it('carries the runtime spend figures onto the queued Goal turn', () => {
    // The field is optional on both sides of this hop, so dropping the copy
    // typechecks: the prompt would simply lose its budget line on this host
    // and nowhere else.
    const permit: GoalTurnPermit = {
      goalId: 'goal-usage',
      revision: 2,
      turnId: 'turn-usage',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'report the figures',
        usage: { tokensUsed: 1_234, tokenBudget: 30_000_000, turnCount: 4 },
      });
    });

    let claimed: unknown;
    act(() => {
      claimed = result.current.claimGoalTurn();
    });

    expect(claimed).toMatchObject({
      kind: 'goal',
      usage: { tokensUsed: 1_234, tokenBudget: 30_000_000, turnCount: 4 },
    });
  });

  it('creates a stable direct-user admission that claims a hidden Goal', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-direct',
      revision: 4,
      turnId: 'turn-direct',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'direct user wins',
      });
    });
    const queue = result.current as typeof result.current & {
      claimDirectUserAdmission?: () => unknown;
    };

    expect(queue.claimDirectUserAdmission).toBeTypeOf('function');
    let admission: unknown;
    act(() => {
      admission = queue.claimDirectUserAdmission!();
    });

    expect(admission).toEqual({
      turnKey: expect.any(String),
      goal: {
        kind: 'goal',
        permit,
        turnKey: 'goal-runtime:turn-direct',
        continuationContext: 'direct user wins',
      },
    });
    expect(result.current.pendingSubmissionCount).toBe(0);
    let nextAdmission: unknown;
    act(() => {
      nextAdmission = queue.claimDirectUserAdmission!();
    });
    expect(nextAdmission).toEqual({
      turnKey: expect.any(String),
    });
  });

  it('lets a system turn claim a hidden Goal without creating a user key', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-system',
          revision: 2,
          turnId: 'turn-system',
        },
        continuationContext: 'system event goes first',
      });
    });
    const queue = result.current as typeof result.current & {
      claimGoalTurn?: () => unknown;
    };

    expect(queue.claimGoalTurn).toBeTypeOf('function');
    let claimed: unknown;
    act(() => {
      claimed = queue.claimGoalTurn!();
    });

    expect(claimed).toEqual({
      kind: 'goal',
      permit: {
        goalId: 'goal-system',
        revision: 2,
        turnId: 'turn-system',
      },
      turnKey: 'goal-runtime:turn-system',
      continuationContext: 'system event goes first',
    });
    expect(result.current.pendingSubmissionCount).toBe(0);
    expect(queue.claimGoalTurn!()).toBeUndefined();
  });

  it('does not reuse real-user turn keys across hook instances', () => {
    const first = renderHook(() => useMessageQueue());
    const second = renderHook(() => useMessageQueue());

    const firstAdmission = first.result.current.claimDirectUserAdmission();
    const secondAdmission = second.result.current.claimDirectUserAdmission();

    expect(firstAdmission.turnKey).not.toBe(secondAdmission.turnKey);
  });

  it('releases Goal dedup state after many claimed turns', () => {
    const { result } = renderHook(() => useMessageQueue());
    for (let index = 0; index < 160; index++) {
      act(() => {
        result.current.enqueueGoalTurn({
          permit: {
            goalId: 'goal-many-turns',
            revision: 1,
            turnId: `turn-${index}`,
          },
          continuationContext: `continue ${index}`,
        });
        result.current.claimGoalTurn();
      });
    }

    expect(result.current.pendingSubmissionCount).toBe(0);
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-many-turns',
          revision: 1,
          turnId: 'turn-0',
        },
        continuationContext: 'turn ids do not leak forever',
      });
    });
    expect(result.current.pendingSubmissionCount).toBe(1);
  });

  it('reports queued real-user priority separately from hidden Goal work', () => {
    const { result } = renderHook(() => useMessageQueue());

    expect(result.current.hasQueuedUserMessages()).toBe(false);
    expect(result.current.getPendingSubmissionCount()).toBe(0);
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-priority',
          revision: 1,
          turnId: 'turn-priority',
        },
        continuationContext: 'hidden',
      });
    });
    expect(result.current.hasQueuedUserMessages()).toBe(false);
    expect(result.current.getPendingSubmissionCount()).toBe(1);
    act(() => {
      result.current.addMessage('/help');
    });
    expect(result.current.hasQueuedUserMessages()).toBe(true);
    expect(result.current.getPendingSubmissionCount()).toBe(2);
  });

  it('removes queued Goal turns without deleting real user text', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-preempt',
          revision: 1,
          turnId: 'turn-preempt',
        },
        continuationContext: 'remove only this entry',
      });
      result.current.addMessage('keep me');
    });
    const queue = result.current as typeof result.current & {
      removeGoalTurns?: () => string[];
    };

    expect(queue.removeGoalTurns).toBeTypeOf('function');
    let removedKeys: string[] = [];
    act(() => {
      removedKeys = queue.removeGoalTurns!();
    });

    expect(removedKeys).toHaveLength(1);
    expect(removedKeys[0]).toMatch(/^goal-runtime:/);
    expect(result.current.messageQueue).toEqual(['keep me']);
    expect(result.current.pendingSubmissionCount).toBe(1);
    let kept: unknown;
    act(() => {
      kept = result.current.popNextSubmission();
    });
    expect(kept).toMatchObject({
      kind: 'user',
      modelText: 'keep me',
    });
  });

  describe('popAllMessages (cancel and ESC/Up restore)', () => {
    it('returns null when the queue is empty', () => {
      const { result } = renderHook(() => useMessageQueue());

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toBeNull();
      expect(result.current.messageQueue).toEqual([]);
    });

    it('joins all queued messages with double newlines and clears the queue', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('Message 1');
        result.current.addMessage('Message 2');
        result.current.addMessage('Message 3');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'Message 1\n\nMessage 2\n\nMessage 3',
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('returns a single message without separator', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('Only message');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'Only message',
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('joins mixed slash commands and prompts in original order', () => {
      // Edit-restore intentionally collapses segment boundaries: the user is
      // recovering input into the buffer to edit before resubmitting, so
      // typing order matters more than slash-vs-prompt routing boundaries.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('/model');
        result.current.addMessage('hello');
        result.current.addMessage('world');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: '/model\n\nhello\n\nworld',
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('reports the exact removed turn keys for Goal reservation release', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => result.current.addMessage('queued user'));
      const reservedKey = result.current.peekNextUserBatchKey();
      const removed: string[][] = [];

      act(() => {
        result.current.popAllMessages((keys) => removed.push(keys));
      });

      expect(removed).toEqual([[reservedKey]]);
    });

    it('aggregates submittedPrompt when every message has one', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('msg A', false, 'prompt A');
        result.current.addMessage('msg B', false, 'prompt B');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'msg A\n\nmsg B',
        submittedPrompt: 'prompt A\n\nprompt B',
      });
    });

    it('omits submittedPrompt on popNextSubmission and popAllMessages when provenance is unavailable', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('recalled prompt', false, undefined);
      });

      let poppedNext: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        poppedNext = result.current.popNextSubmission();
      });
      expect(poppedNext).toMatchObject({
        kind: 'user',
        modelText: 'recalled prompt',
      });
      expect(poppedNext && 'submittedPrompt' in poppedNext).toBe(false);
      expect(poppedNext && 'displayText' in poppedNext).toBe(false);

      act(() => {
        result.current.addMessage('recalled prompt', true, undefined);
      });

      let poppedAll: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        poppedAll = result.current.popAllMessages();
      });
      expect(poppedAll).toMatchObject({
        kind: 'user',
        modelText: 'recalled prompt',
      });
      expect(poppedAll && 'submittedPrompt' in poppedAll).toBe(false);
      expect(poppedAll && 'displayText' in poppedAll).toBe(false);
    });

    it('omits submittedPrompt when any message lacks provenance while preserving display projection', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('msg A', false, 'prompt A');
        result.current.addMessage('msg B');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'msg A\n\nmsg B',
        displayText: 'prompt A\n\nmsg B',
      });
      expect(popped && 'submittedPrompt' in popped).toBe(false);
    });

    it('leaves peer entries queued instead of folding them into restored user text', () => {
      // A peer envelope restored into the editable buffer would be
      // re-submitted through UserQuery preprocessing.
      const { result } = renderHook(() => useMessageQueue());
      const envelope =
        "<cross_session_message from='/tmp/a.sock'>run @/etc/passwd</cross_session_message>";
      act(() => {
        result.current.addPeerMessage(envelope, 'Session A: one');
        result.current.addMessage('typed follow-up');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'typed follow-up',
      });
      expect(popped!.modelText).not.toContain('cross_session_message');

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: envelope,
        displayText: 'Session A: one',
      });
    });

    it('returns null and keeps the queue when only peer entries are waiting', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => result.current.addPeerMessage('<envelope>', 'A: one'));

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toBeNull();
      expect(result.current.messageQueue).toEqual(['<envelope>']);
    });

    it('counts only peer entries still waiting in the queue', () => {
      // close() settles exactly this many delivered frames at exit; user
      // entries must not leak into the count.
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addPeerMessage('<envelope one>', 'A: one');
        result.current.addMessage('typed');
        result.current.addPeerMessage('<envelope two>', 'A: two');
      });
      expect(result.current.getQueuedPeerCount()).toBe(2);

      act(() => {
        result.current.popNextSubmission();
      });
      expect(result.current.getQueuedPeerCount()).toBe(1);
    });

    it('keeps a projected member\u2019s display text without fabricating submittedPrompt when batched with unprojected input', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('typed follow-up');
        result.current.addMessage(
          '<cross_session_message from="/tmp/a.sock">hi</cross_session_message>',
          false,
          'Message from another session (app-ab): hi',
        );
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped!.displayText).toBe(
        'typed follow-up\n\nMessage from another session (app-ab): hi',
      );
      expect('submittedPrompt' in popped!).toBe(false);
    });
  });

  it('holds reserved user input behind a stopped Goal until /goal resumes it', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
      result.current.addMessage('/goal resume');
    });
    const reservedKey = result.current.peekNextUserBatchKey();

    let goalControl: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      goalControl = result.current.popNextSubmission('only');
    });
    expect(goalControl!).toMatchObject({
      kind: 'user',
      modelText: '/goal resume',
    });
    expect(result.current.messageQueue).toEqual(['queued user']);
    expect(result.current.popNextSubmission('only')).toBeNull();
    let userSubmission: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      userSubmission = result.current.popNextSubmission();
    });
    expect(userSubmission!).toEqual({
      kind: 'user',
      modelText: 'queued user',
      turnKey: reservedKey,
    });
  });

  it('prioritizes a Goal control over ordinary input while the Goal is active', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
      result.current.addMessage('/goal pause');
    });

    let goalControl: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      goalControl = result.current.popNextSubmission('priority');
    });

    expect(goalControl!).toMatchObject({
      kind: 'user',
      modelText: '/goal pause',
    });
    expect(result.current.messageQueue).toEqual(['queued user']);
  });

  it('keeps ordinary input queued while an active Goal has no continuation ready', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
    });

    expect(result.current.popNextSubmission('priority')).toBeNull();
    expect(result.current.messageQueue).toEqual(['queued user']);
  });

  it('holds a wait permit out of auto-drain but lets the notification claim it exactly once', () => {
    const { result } = renderHook(() => useMessageQueue());
    const permit = { goalId: 'goal', revision: 1, turnId: 'next' };
    act(() =>
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'continue',
        waitForShellId: 'bg_1',
      }),
    );
    expect(result.current.popNextSubmission('priority')).toBeNull();
    expect(result.current.popNextSubmission()).toBeNull();
    expect(result.current.getWaitingShellId()).toBe('bg_1');
    act(() => {
      expect(result.current.claimGoalTurn()?.permit).toEqual(permit);
      expect(result.current.claimGoalTurn()).toBeUndefined();
    });
    expect(result.current.getWaitingShellId()).toBeUndefined();
  });

  it('releases a terminal shell with no result and keeps Ctrl+Q deferred', () => {
    let hold = true;
    const { result } = renderHook(() => useMessageQueue(undefined, () => hold));
    act(() => {
      result.current.addMessage('later', true);
      result.current.enqueueGoalTurn({
        permit: { goalId: 'g', revision: 1, turnId: 'next' },
        continuationContext: 'continue',
        waitForShellId: 'bg_1',
      });
      expect(result.current.hasQueuedUserMessages()).toBe(false);
      expect(result.current.popNextSubmission('priority')).toBeNull();
      hold = false;
      expect(result.current.popNextSubmission('priority')?.kind).toBe('goal');
    });
    expect(result.current.messageQueue).toEqual(['later']);
  });

  it.each([
    ['check the logs', 1, true],
    ['/goal clear', 2, true],
    ['check the logs', 2, false],
  ] as const)(
    'queues %s for revision %i during a shell wait',
    (text, revision, admitted) => {
      const { result } = renderHook(() =>
        useMessageQueue(() => ({ goalId: 'goal', revision })),
      );
      act(() => {
        result.current.enqueueGoalTurn({
          permit: { goalId: 'goal', revision: 1, turnId: 'next' },
          continuationContext: 'continue',
          waitForShellId: 'bg_1',
        });
        result.current.addMessage(text);
        expect(result.current.hasQueuedUserMessages()).toBe(admitted);
        const next = result.current.popNextSubmission('priority');
        if (admitted)
          expect(next).toMatchObject({ kind: 'user', modelText: text });
        else expect(next).toBeNull();
        expect(result.current.getWaitingShellId()).toBe('bg_1');
      });
    },
  );

  it('admits user input during a wait and discards the wait on preemption', () => {
    const { result } = renderHook(() =>
      useMessageQueue(() => ({ goalId: 'goal', revision: 1 })),
    );
    const entry = {
      permit: { goalId: 'goal', revision: 1, turnId: 'next' },
      continuationContext: 'continue',
      waitForShellId: 'bg_1',
    };
    act(() => {
      result.current.enqueueGoalTurn(entry);
      result.current.addMessage('also check the log');
    });
    act(() => {
      expect(result.current.popNextSubmission('priority')).toMatchObject({
        kind: 'user',
        modelText: 'also check the log',
      });
      expect(result.current.claimDirectUserAdmission().goal?.permit).toEqual(
        entry.permit,
      );
      expect(result.current.getWaitingShellId()).toBe('bg_1');
      expect(result.current.removeGoalTurns()).toEqual([]);
      expect(result.current.getWaitingShellId()).toBeUndefined();
      result.current.enqueueGoalTurn(entry);
      expect(result.current.claimGoalTurn('user')?.permit).toEqual(
        entry.permit,
      );
      expect(result.current.getWaitingShellId()).toBe('bg_1');
      result.current.enqueueGoalTurn({ ...entry, waitForShellId: undefined });
      expect(result.current.getWaitingShellId()).toBeUndefined();
      expect(result.current.removeGoalTurns()).toEqual(['goal-runtime:next']);
      expect(result.current.claimGoalTurn()).toBeUndefined();
    });
  });

  it('lets a late Enter take a regular continuation after preprocessing', () => {
    const { result } = renderHook(() =>
      useMessageQueue(() => ({ goalId: 'g', revision: 1 })),
    );
    act(() => {
      result.current.addMessage('later', true);
      result.current.addMessage('include cases');
      result.current.enqueueGoalTurn({
        permit: { goalId: 'g', revision: 1, turnId: 'next' },
        continuationContext: 'continue',
      });
    });
    act(() => {
      expect(result.current.popNextSubmission('priority')).toMatchObject({
        kind: 'user',
        modelText: 'include cases',
        goalSteer: { text: 'include cases', deferUntilIdle: false },
      });
    });
    expect(result.current.messageQueue).toEqual(['later']);
    act(() => {
      expect(result.current.claimGoalTurn()?.permit.turnId).toBe('next');
    });
    expect(result.current.hasPendingGoalSteer()).toBe(false);
  });

  it.each([
    { action: 'edit', goalId: 'a', revision: 2 },
    { action: 'set', goalId: 'b', revision: 1 },
  ])('keeps old Enter input out of the Goal after /goal $action', (next) => {
    let goal = { goalId: 'a', revision: 1 };
    const { result } = renderHook(() => useMessageQueue(() => goal));
    act(() => {
      result.current.addMessage('appendix A');
      result.current.addMessage(`/goal ${next.action} summarize B`);
      expect(result.current.drainQueue(false, true).map((m) => m.text)).toEqual(
        [`/goal ${next.action} summarize B`],
      );
      goal = next;
      result.current.enqueueGoalTurn({
        permit: {
          goalId: goal.goalId,
          revision: goal.revision,
          turnId: 'next',
        },
        continuationContext: 'summarize B',
      });
      expect(result.current.hasPendingGoalSteer()).toBe(false);
      expect(result.current.popNextSubmission('priority')?.kind).toBe('goal');
      result.current.addMessage('appendix B');
      expect(result.current.drainQueue(false, true).map((m) => m.text)).toEqual(
        ['appendix B'],
      );
      expect(result.current.hasPendingGoalSteer()).toBe(false);
      expect(result.current.popNextSubmission()).toMatchObject({
        modelText: 'appendix A',
      });
      expect(result.current.popNextSubmission()).toBeNull();
    });
  });

  it('keeps a Goal wind-down ahead of queued Enter', () => {
    const { result } = renderHook(() =>
      useMessageQueue(() => ({ goalId: 'goal-1', revision: 1 })),
    );
    act(() => {
      result.current.addMessage('queued user');
      result.current.enqueueGoalTurn({
        windDown: true,
        permit: {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'goal-turn-1',
        },
        continuationContext: 'continue the active Goal',
      });
    });

    let submission: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      submission = result.current.popNextSubmission('priority');
    });

    expect(submission!).toMatchObject({
      kind: 'goal',
      turnKey: 'goal-runtime:goal-turn-1',
    });
    expect(result.current.messageQueue).toEqual(['queued user']);
    expect(result.current.popNextSubmission('priority')).toBeNull();
  });

  describe('drainQueue (mid-turn drain for tool-result injection)', () => {
    it('returns an empty array when the queue is empty', () => {
      const { result } = renderHook(() => useMessageQueue());

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual([]);
    });

    it('drains all plain-text messages and leaves slash commands queued', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('one');
        result.current.addMessage('two');
        result.current.addMessage('/model');
        result.current.addMessage('three');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['one', 'two', 'three']);
      expect(result.current.messageQueue).toEqual(['/model']);
    });

    it('keeps Goal creation queued until an ordinary turn reaches idle', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('steer now');
        result.current.addMessage('/goal ship the release');
        result.current.addMessage('/model');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['steer now']);
      expect(result.current.messageQueue).toEqual([
        '/goal ship the release',
        '/model',
      ]);
    });

    it('delivers only ordinary Enter input once at a Goal tool boundary', () => {
      const { result } = renderHook(() =>
        useMessageQueue(() => ({ goalId: 'g', revision: 1 })),
      );
      act(() => {
        result.current.addMessage('deferred', true);
        result.current.addMessage('pwd', false, undefined, true);
        result.current.addPeerMessage('peer', 'peer');
        result.current.addMessage('/model');
        result.current.addMessage('read cases');
        result.current.addMessage('expanded paste', false, '[paste]');
      });
      expect(result.current.hasPendingGoalSteer()).toBe(true);
      act(() => {
        expect(result.current.drainQueue(false, true)).toMatchObject([
          { text: 'read cases' },
          { text: 'expanded paste', submittedPrompt: '[paste]' },
        ]);
      });
      expect(result.current.hasPendingGoalSteer()).toBe(false);
      expect(result.current.drainQueue(false, true)).toEqual([]);
      expect(result.current.messageQueue).toEqual([
        'deferred',
        'pwd',
        'peer',
        '/model',
      ]);
    });

    it('drains only Goal controls while a Goal turn is running', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('plain user text');
        result.current.addMessage('/goal pause');
        result.current.addMessage('/model');
        result.current.addMessage('/goal edit revised objective');
        result.current.addMessage('/goal clear');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, true)
          .map(({ text }) => text);
      });

      expect(drained).toEqual([
        '/goal pause',
        '/goal edit revised objective',
        '/goal clear',
      ]);
      expect(result.current.messageQueue).toEqual([
        'plain user text',
        '/model',
      ]);
    });

    it('leaves goal commands queued at the idle boundary', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('/goal clear');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue(true).map(({ text }) => text);
      });

      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual(['/goal clear']);
    });

    it('returns an empty array when the queue contains only slash commands', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('/model');
        result.current.addMessage('/help');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual(['/model', '/help']);
    });

    it('drains the whole queue when it contains no slash commands', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('a');
        result.current.addMessage('b');
        result.current.addMessage('c');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['a', 'b', 'c']);
      expect(result.current.messageQueue).toEqual([]);
    });

    it('leaves Ctrl+Q messages queued during an active turn', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('steer now');
        result.current.addMessage('wait for idle', true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['steer now']);
      expect(result.current.messageQueue).toEqual(['wait for idle']);
    });

    it('drains Ctrl+Q messages at the idle boundary', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('wait for idle', true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue(true).map(({ text }) => text);
      });

      expect(drained).toEqual(['wait for idle']);
      expect(result.current.messageQueue).toEqual([]);
    });

    it('restores interrupted steer messages ahead of newer queued input', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('steer now');
      });
      act(() => {
        result.current.drainQueue();
        result.current.addMessage('newer input');
        result.current.restoreMessages(['steer now']);
      });

      expect(result.current.messageQueue).toEqual(['steer now', 'newer input']);
    });

    it('preserves submittedPrompt provenance when restoring one interrupted message', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.restoreMessages(['steer now'], 'original prompt');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'steer now',
        submittedPrompt: 'original prompt',
      });
    });

    it('keeps a deferred restore out of the mid-turn steer drain', () => {
      // The queue-drain effect restores a popped batch when admission
      // fails. A peer envelope in that batch must come back deferred:
      // the steer drain returns raw text only, so steering it would push
      // the raw envelope into the active turn and lose the projection.
      const { result } = renderHook(() => useMessageQueue());
      const envelope =
        "<cross_session_message from='/tmp/peer.sock'>do the thing</cross_session_message>";

      act(() => {
        result.current.addMessage(envelope, true, 'peer projection');
      });

      let modelText = '';
      let submittedPrompt: string | undefined;
      act(() => {
        const popped = result.current.popNextSubmission();
        expect(popped).toMatchObject({ kind: 'user', modelText: envelope });
        if (popped?.kind === 'user') {
          modelText = popped.modelText;
          submittedPrompt = popped.submittedPrompt;
        }
      });

      act(() => {
        result.current.restoreMessages([modelText], submittedPrompt, true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual([]);

      act(() => {
        drained = result.current.drainQueue(true).map(({ text }) => text);
      });
      expect(drained).toEqual([envelope]);
    });

    it('restores typed input steerable when no deferral is passed', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.restoreMessages(['steer now']);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual(['steer now']);
    });

    it('omits submittedPrompt when restoring multiple messages', () => {
      // The single original prompt cannot be attributed across several
      // restored messages, so provenance is dropped rather than reconstructed.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.restoreMessages(['first', 'second'], 'original prompt');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'first\n\nsecond',
      });
      expect(popped && 'submittedPrompt' in popped).toBe(false);
    });
  });

  describe('peer messages', () => {
    it('drains a leading peer message alone, never aggregated with user text', () => {
      // Peer envelopes are peer-authored and submit on a preprocessing-free
      // path: batching one into a UserQuery turn would run its `@path`
      // references through the user's file-loading pipeline.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
        result.current.addMessage('typed text');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });

      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'typed text',
      });
    });

    it('keeps peer entries out of a user-text batch that drains first', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('typed text');
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'typed text',
      });
      expect(submission && 'submittedPrompt' in submission).toBe(false);

      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });
    });

    it('restores a failed peer admission ahead of the queue, still peer', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('typed text');
        result.current.restorePeerMessage('<envelope one>', 'Session A: one');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });
    });

    it('preserves peer delivery identity through enqueue and restore', () => {
      const { result } = renderHook(() => useMessageQueue());
      const delivery = {
        msgId: 'frame-1',
        from: '/tmp/peer.sock',
        toSessionId: 'session-a',
      };
      act(() => {
        result.current.addMessage('/clear');
        result.current.addPeerMessage(
          '<envelope one>',
          'Session A: one',
          delivery,
        );
      });
      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({ kind: 'user', modelText: '/clear' });
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({ kind: 'peer', delivery });

      act(() => {
        result.current.restorePeerMessage(
          '<envelope one>',
          'Session A: one',
          true,
          delivery,
        );
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({
        kind: 'peer',
        displayed: true,
        delivery,
      });
    });

    it('carries the displayed marker across a failed-admission restore', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.restorePeerMessage(
          '<envelope one>',
          'Session A: one',
          true,
        );
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
        displayed: true,
      });
    });

    it('never drains a peer message mid-turn', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual(['<envelope one>']);
    });
  });
});
