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

  it('drains a hidden Goal continuation before ordinary queued input', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
      result.current.enqueueGoalTurn({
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

    it('never lets user text queued after a peer message overtake it', () => {
      // Batching user entries across a waiting envelope would deliver the
      // later prompt ahead of the peer that was accepted first, so the
      // envelope is a barrier: only entries queued before it may batch.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('first text');
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
        result.current.addMessage('later text');
      });

      const submissions: Array<
        ReturnType<typeof result.current.popNextSubmission>
      > = [];
      act(() => {
        for (let i = 0; i < 3; i++) {
          submissions.push(result.current.popNextSubmission());
        }
      });

      expect(submissions[0]).toMatchObject({
        kind: 'user',
        modelText: 'first text',
      });
      expect(submissions[1]).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });
      expect(submissions[2]).toMatchObject({
        kind: 'user',
        modelText: 'later text',
      });
    });

    it('stops the idle barrier at the first waiting envelope, not the last', () => {
      // With two envelopes waiting and user text between them, the whole
      // content of the barrier is that the batch stops at the first. A
      // `findLastIndex` scan batches `typed later` across both envelopes and
      // delivers it ahead of the one accepted first — while a suite that only
      // ever queues one envelope cannot tell the two scans apart.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('typed first');
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
        result.current.addMessage('typed between');
        result.current.addPeerMessage('<envelope two>', 'Session A: two');
      });

      const submissions: Array<
        ReturnType<typeof result.current.popNextSubmission>
      > = [];
      act(() => {
        for (let i = 0; i < 4; i++) {
          submissions.push(result.current.popNextSubmission());
        }
      });

      // Arrival order, each envelope ahead of the text queued after it.
      expect(submissions.map((submission) => submission?.kind)).toEqual([
        'user',
        'peer',
        'user',
        'peer',
      ]);
      expect(submissions[0]).toMatchObject({ modelText: 'typed first' });
      expect(submissions[1]).toMatchObject({ modelText: '<envelope one>' });
      expect(submissions[2]).toMatchObject({ modelText: 'typed between' });
      expect(submissions[3]).toMatchObject({ modelText: '<envelope two>' });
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

    it('drains user text queued behind an envelope this boundary cannot deliver', () => {
      // The barrier's whole job is to stop text overtaking an envelope the
      // boundary is about to submit. With no mid-turn delivery on offer nothing
      // is taken here, so the envelope waits for Idle and the user's own input
      // behind it must not be held for the rest of the turn with it.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
        result.current.addMessage('typed text');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, false)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      expect(result.current.messageQueue).toEqual(['<envelope one>']);
    });

    it('arms the barrier only on the boundary saying it will deliver', () => {
      // The off side of the same contract as the case above: the identical
      // queue shape — a pinned `"now"` envelope ahead of typed text — with
      // only the third argument flipped must steer the user text. A boundary
      // that is not delivering owes no barrier, and hardcoding either verdict
      // (always-barrier or never-barrier) breaks one of the two cases.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
        result.current.addMessage('typed text');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, false)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      expect(result.current.messageQueue).toEqual(['<envelope one>']);
    });

    it('ignores a "next" envelope as a barrier even with mid-turn delivery on', () => {
      // Gating the barrier on the setting alone is not enough: `drainPeerEntries`
      // skips a "next" by design, so this boundary takes nothing and the input
      // queued behind that envelope still has to flow.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope next>', 'Session A: next', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'next',
        });
        result.current.addMessage('typed text');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      expect(result.current.messageQueue).toEqual(['<envelope next>']);
    });

    it('holds user text behind the envelope this boundary is taking', () => {
      // The other half of the rule: when the boundary is about to deliver an
      // envelope, text queued behind it waits — the steer parts are pushed
      // ahead of the peer parts, so draining it here would hand the model the
      // later input before the envelope accepted first.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
        result.current.addMessage('typed text');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual([
        '<envelope one>',
        'typed text',
      ]);
    });

    it('keeps the goal-turn bypass ahead of the barrier', () => {
      // The other half of the scan guard: while a Goal turn owns the session,
      // `/goal` commands steer with barrier-free priority even behind an
      // envelope this boundary is taking — deleting `goalTurnActive ||` from
      // the scan guard would hold the command for the rest of the turn, and
      // no other case passes both flags true.
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
        result.current.addMessage('/goal stop');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, true, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['/goal stop']);
      expect(result.current.messageQueue).toEqual(['<envelope one>']);
    });

    it('holds text queued behind an envelope its own steer drain promotes', () => {
      // The barrier must be decided against the queue the pop will actually
      // see. `drainQueue` runs first, and removing the user entry in front of
      // the envelope is exactly what promotes it to the head — so judging
      // eligibility against the queue as it stands answers "nothing takeable",
      // releases both typed entries, and the boundary then pops the envelope
      // and pushes it *behind* them: `typed B`, queued after the envelope was
      // accepted, reaches the model first. Red without the widened rule.
      const { result } = renderHook(() => useMessageQueue());
      const now = (msgId: string) => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      });

      act(() => {
        result.current.addMessage('typed A');
        result.current.addPeerMessage(
          '<envelope now>',
          'Session A: now',
          now('m1'),
        );
        result.current.addMessage('typed B');
      });

      expect(
        result.current.firstMidTurnTakeablePeerDelivery(),
      ).not.toBeUndefined();

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      // Only the entry ahead of the envelope leaves; the one behind it waits.
      expect(drained).toEqual(['typed A']);
      expect(result.current.messageQueue).toEqual([
        '<envelope now>',
        'typed B',
      ]);
      // And the pop the boundary runs next really does take it, which is what
      // made the barrier owed.
      let popped: string[] = [];
      act(() => {
        popped = result.current
          .drainPeerEntries(1)
          .map(({ modelText }) => modelText);
      });
      expect(popped).toEqual(['<envelope now>']);
    });

    it('keeps an entry the barrier left behind in the queue', () => {
      // `rest` is identity-based, not predicate-based. Whatever `scan` excluded
      // must stay queued whether or not it would have been drainable: reverting
      // `rest` to a predicate filter deletes the deferred entry — it never
      // entered `drained`, yet the predicate would drop it from the queue
      // without steering, popping, projecting or reporting it. The drainable
      // entry behind the barrier is a deferred USER message, so the witness
      // stays on the raw-string channel's own terms.
      const { result } = renderHook(() => useMessageQueue());
      const now = (msgId: string) => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      });

      act(() => {
        result.current.addMessage('typed first');
        result.current.addPeerMessage(
          '<envelope now>',
          'Session A: now',
          now('m1'),
        );
        result.current.addMessage('typed later', true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(true, false, true)
          .map(({ text }) => text);
      });
      // The scan stops at the envelope this boundary takes, so only the user
      // entry ahead of it is a candidate here; the deferred entry behind it
      // stays queued even though `includeDeferred` would take it.
      expect(drained).toEqual(['typed first']);
      expect(result.current.messageQueue).toEqual([
        '<envelope now>',
        'typed later',
      ]);

      // And peer text never rides this raw-string channel, whatever the flags
      // say: the exclusion is structural (`!message.peer` in `shouldDrain`),
      // so an envelope inside the drainable scan is left queued, not steered.
      // Dropping that exclusion turns this arm red with the envelope's raw
      // text as the drained steer.
      act(() => {
        result.current.clearQueue();
        result.current.addPeerMessage('<envelope next>', 'Session A: next', {
          msgId: 'm2',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'next',
        });
        result.current.addPeerMessage(
          '<envelope now>',
          'Session A: now',
          now('m3'),
        );
        result.current.addMessage('typed later');
      });
      let peerDrained: string[] = [];
      act(() => {
        peerDrained = result.current
          .drainQueue(true, false, true)
          .map(({ text }) => text);
      });
      expect(peerDrained).toEqual([]);
      expect(result.current.messageQueue).toEqual([
        '<envelope next>',
        '<envelope now>',
        'typed later',
      ]);
    });

    it('names as a barrier only the envelope the boundary drain can take', () => {
      // The barrier and the pop consult one predicate; this pins them to each
      // other so changing either side alone turns this red instead of letting
      // the two disagree about what is waiting.
      const now = (msgId: string) => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      });
      const next = (msgId: string) => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'next' as const,
      });

      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('typed text');
        result.current.addPeerMessage(
          '<envelope now>',
          'Session A: now',
          now('m1'),
        );
      });
      // A pop taken before the boundary has drained would find no leading
      // peer, but that is not what the boundary does: it drains `typed text`
      // into the steer batch first, and that removal promotes the envelope.
      // The envelope is therefore this boundary's to deliver and is a barrier,
      // so the eligibility answer must be yes even while the pop is empty.
      expect(
        result.current.firstMidTurnTakeablePeerDelivery(),
      ).not.toBeUndefined();
      expect(result.current.drainPeerEntries(1)).toEqual([]);
      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      let popped: string[] = [];
      act(() => {
        popped = result.current
          .drainPeerEntries(1)
          .map(({ modelText }) => modelText);
      });
      expect(popped).toEqual(['<envelope now>']);

      act(() => {
        result.current.clearQueue();
        result.current.addPeerMessage(
          '<envelope next>',
          'Session A: next',
          next('m2'),
        );
      });
      expect(result.current.firstMidTurnTakeablePeerDelivery()).toBeUndefined();
      expect(result.current.drainPeerEntries(1)).toEqual([]);

      act(() => {
        result.current.addPeerMessage(
          '<envelope now>',
          'Session A: now',
          now('m3'),
        );
      });
      expect(
        result.current.firstMidTurnTakeablePeerDelivery(),
      ).not.toBeUndefined();
      // The only state-mutating call of this test, so it runs inside act()
      // like its siblings: unflushed, the queue read below would still show
      // the skipped "next" and the taken envelope.
      let taken: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        taken = result.current.drainPeerEntries(1);
      });
      expect(taken.map(({ modelText }) => modelText)).toEqual([
        '<envelope now>',
      ]);
      // The identity-based `rest` keeps the skipped "next" queued.
      expect(result.current.messageQueue).toEqual(['<envelope next>']);
    });

    it('walls the takeable scan at an entry the steer drain leaves behind', () => {
      // The pop takes a "now" only from the leading run of peer entries, so
      // the scan must answer for that run as the boundary will leave it: an
      // entry the steer drain does not take — a slash command, or text
      // deferred past the turn — left ahead of an envelope is a wall the pop
      // breaks on, and nothing behind it is this boundary's to deliver. Let
      // the scan slip past the wall and it barriers on a delivery the pop
      // cannot make, freezing the user's own input for the whole turn.
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('/help');
        result.current.addPeerMessage('<envelope now>', 'Session A: now', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
      });
      expect(result.current.firstMidTurnTakeablePeerDelivery()).toBeUndefined();
      // The pop agrees with the scan: the wall holds for it too.
      expect(result.current.drainPeerEntries(1)).toEqual([]);

      // Same wall for deferred text.
      act(() => {
        result.current.clearQueue();
        result.current.addMessage('typed later', true);
        result.current.addPeerMessage('<envelope again>', 'Session A: now', {
          msgId: 'm2',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
      });
      expect(result.current.firstMidTurnTakeablePeerDelivery()).toBeUndefined();
      expect(result.current.drainPeerEntries(1)).toEqual([]);

      // The wall must hold through the drain layer too, not only the scan:
      // with the wall gone the barrier sits on the envelope, `drained` comes
      // back empty ahead of it, and the `drained.length === 0` early return
      // freezes `typed text` behind a delivery the pop cannot make. The
      // trailing drainable entry is what makes the two outcomes differ.
      act(() => {
        result.current.clearQueue();
        result.current.addMessage('/help');
        result.current.addPeerMessage('<envelope again>', 'Session A: now', {
          msgId: 'm3',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
        result.current.addMessage('typed text');
      });
      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      expect(result.current.messageQueue).toEqual([
        '/help',
        '<envelope again>',
      ]);

      // Same through-drain check with the deferred entry as the wall.
      act(() => {
        result.current.clearQueue();
        result.current.addMessage('typed later', true);
        result.current.addPeerMessage('<envelope again>', 'Session A: now', {
          msgId: 'm4',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
        result.current.addMessage('typed text');
      });
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      expect(result.current.messageQueue).toEqual([
        'typed later',
        '<envelope again>',
      ]);
    });

    it('drains leading peer envelopes with projection and delivery pin', () => {
      // The mid-turn channel is structured, not raw text: without these two
      // fields the drain can neither attribute the message nor re-check its
      // recipient before injecting it into a running turn.
      const { result } = renderHook(() => useMessageQueue());
      const now = (msgId: string) => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      });

      act(() => {
        result.current.addPeerMessage(
          '<envelope one>',
          'Session A: one',
          now('m1'),
        );
        result.current.addPeerMessage(
          '<envelope two>',
          'Session A: two',
          now('m2'),
        );
        result.current.addMessage('typed text');
      });

      let batch: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        batch = result.current.drainPeerEntries(2);
      });

      expect(batch).toEqual([
        {
          modelText: '<envelope one>',
          displayText: 'Session A: one',
          delivery: now('m1'),
        },
        {
          modelText: '<envelope two>',
          displayText: 'Session A: two',
          delivery: now('m2'),
        },
      ]);
      // Typed input is not the mid-turn drain's to take.
      expect(result.current.messageQueue).toEqual(['typed text']);
    });

    it('takes only envelopes the sender marked now', () => {
      const { result } = renderHook(() => useMessageQueue());
      const pin = (msgId: string, priority: 'now' | 'next') => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority,
      });

      act(() => {
        result.current.addPeerMessage(
          '<wait>',
          'Session A: wait',
          pin('m1', 'next'),
        );
        result.current.addPeerMessage(
          '<urgent>',
          'Session A: urgent',
          pin('m2', 'now'),
        );
      });

      let batch: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        batch = result.current.drainPeerEntries(2);
      });
      // The urgency a sender stated on the frame is what the field is for, so
      // "now" is taken past a "next" that agreed to wait for the boundary.
      expect(batch.map(({ modelText }) => modelText)).toEqual(['<urgent>']);
      // The deferred one keeps its place in line for the idle drain.
      expect(result.current.messageQueue).toEqual(['<wait>']);
    });

    it('takes nothing when no envelope asks for immediate delivery', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addPeerMessage('<wait>', 'Session A: wait', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'next',
        });
        // No pin at all: the wire default is "next", not "now".
        result.current.addPeerMessage('<bare>', 'Session A: bare');
      });

      let batch: ReturnType<typeof result.current.drainPeerEntries> = [
        { modelText: 'untouched', displayText: 'untouched' },
      ];
      act(() => {
        batch = result.current.drainPeerEntries(2);
      });
      expect(batch).toEqual([]);
      expect(result.current.messageQueue).toEqual(['<wait>', '<bare>']);
    });

    it('never lets a peer envelope overtake user text queued ahead of it', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('typed first');
        result.current.addPeerMessage('<urgent>', 'Session A: urgent', {
          msgId: 'm1',
          from: '/tmp/peer.sock',
          toSessionId: 's1',
          priority: 'now',
        });
      });

      let batch: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        batch = result.current.drainPeerEntries(1);
      });
      // Priority decides among peers only: what the user typed stays ahead.
      expect(batch).toEqual([]);
      expect(result.current.messageQueue).toEqual(['typed first', '<urgent>']);
    });

    it('stops a mid-turn peer drain at the limit and at the first user entry', () => {
      const { result } = renderHook(() => useMessageQueue());
      const now = (msgId: string) => ({
        msgId,
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      });

      act(() => {
        result.current.addPeerMessage(
          '<envelope one>',
          'Session A: one',
          now('m1'),
        );
        result.current.addPeerMessage(
          '<envelope two>',
          'Session A: two',
          now('m2'),
        );
        result.current.addPeerMessage(
          '<envelope three>',
          'Session A: three',
          now('m3'),
        );
      });

      let batch: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        batch = result.current.drainPeerEntries(2);
      });
      expect(batch.map(({ modelText }) => modelText)).toEqual([
        '<envelope one>',
        '<envelope two>',
      ]);

      act(() => {
        result.current.addMessage('typed text');
      });
      act(() => {
        batch = result.current.drainPeerEntries(2);
      });
      // Only the run at the head: the envelope waits its turn beside the
      // typed entry rather than overtaking it.
      expect(batch.map(({ modelText }) => modelText)).toEqual([
        '<envelope three>',
      ]);
      expect(result.current.messageQueue).toEqual(['typed text']);
    });

    it('restores a mid-turn batch still peer, deferred, and ahead of user text', () => {
      const { result } = renderHook(() => useMessageQueue());
      const delivery = {
        msgId: 'm1',
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      };

      let batch: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        result.current.addPeerMessage(
          '<envelope one>',
          'Session A: one',
          delivery,
        );
        batch = result.current.drainPeerEntries(1);
      });
      act(() => {
        result.current.addMessage('typed text');
      });
      act(() => {
        result.current.restorePeerEntries(
          batch.map((entry) => ({ ...entry, displayed: true })),
        );
      });

      // The raw-text steer channel may take typed input, but it must not take
      // the restored envelope: it carries neither attribution nor delivery pin,
      // and peer-authored text must never reach user preprocessing. And the
      // restored envelope is a leading `"now"` — exactly what this boundary
      // takes — so the barrier `popNextSubmission` enforces holds here too:
      // nothing behind it overtakes it into a submission, and the model reads
      // the envelope before the typed text.
      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, false, true)
          .map(({ text }) => text);
      });
      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual([
        '<envelope one>',
        'typed text',
      ]);

      // Same restored entry with the barrier OFF: only the typed text leaves
      // by the raw-text channel, and the restored envelope waits for its own
      // structured route. (The peer tag alone now pins that — the structural
      // `!message.peer` exclusion — so this is the belt to that braces.)
      act(() => {
        result.current.clearQueue();
        result.current.restorePeerEntries(
          batch.map((entry) => ({ ...entry, displayed: true })),
        );
        result.current.addMessage('typed text');
      });
      act(() => {
        drained = result.current
          .drainQueue(false, false, false)
          .map(({ text }) => text);
      });
      expect(drained).toEqual(['typed text']);
      expect(result.current.messageQueue).toEqual(['<envelope one>']);
      // Put the typed text back so the idle pops below see the same queue the
      // barrier arm above left.
      act(() => {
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
        displayed: true,
        delivery,
      });
      act(() => {
        submission = result.current.popNextSubmission();
      });
      // The typed text follows its envelope, never ahead of it.
      expect(submission).toMatchObject({ kind: 'user' });
    });

    it('carries the displayed marker through restore and a later drain', () => {
      // The mid-turn hook's retry dedup rests on this link: a restore that
      // marked an entry must hand the marker back on the next drain. It
      // lives in `drainPeerEntries`' return mapping — delete the `displayed`
      // spread there and a retry re-renders the notification every time
      // while the model still receives one message.
      const { result } = renderHook(() => useMessageQueue());
      const delivery = {
        msgId: 'm1',
        from: '/tmp/peer.sock',
        toSessionId: 's1',
        priority: 'now' as const,
      };
      act(() => {
        result.current.addPeerMessage(
          '<envelope one>',
          'Session A: one',
          delivery,
        );
      });
      let batch: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        batch = result.current.drainPeerEntries(1);
      });
      expect(batch).toHaveLength(1);
      const restored = batch.map((entry) => ({ ...entry, displayed: true }));
      act(() => {
        result.current.restorePeerEntries(restored);
      });
      let again: ReturnType<typeof result.current.drainPeerEntries> = [];
      act(() => {
        again = result.current.drainPeerEntries(1);
      });
      expect(again).toHaveLength(1);
      // A fresh projection object, not the restored one: the marker must
      // ride the returned field, never object identity.
      expect(again[0]).not.toBe(restored[0]);
      expect(again[0]!.displayed).toBe(true);
    });
  });
});
