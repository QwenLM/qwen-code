// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPrSuggestionFillTracker,
  isDerivedFromPrSuggestionFill,
  isTrustedPrSuggestionWorkspace,
  planPrSuggestionFill,
  prSuggestionFillStorageKey,
  type PrSuggestionFillEditor,
  type PrSuggestionFillRecord,
} from './pr-suggestion-fill';

beforeEach(() => {
  localStorage.clear();
});

const PR_URL = 'https://github.com/org/repo/pull/42';
const OWNER = JSON.stringify(['/repo', 's1', PR_URL]);

const analyzeRecord: PrSuggestionFillRecord = {
  owner: OWNER,
  key: 'key-1',
  kind: 'analyze',
  prompt: `Summarize issues\nCheck the current state and head branch of ${PR_URL}\nRead only: make no local or remote changes.`,
  sessionId: 's1',
  workspaceCwd: '/repo',
  prUrl: PR_URL,
};

const fixCiRecord: PrSuggestionFillRecord = {
  owner: OWNER,
  key: 'key-1',
  kind: 'ci',
  prompt: `Fix CI & push\nCheck the current state and head branch of ${PR_URL}\nCommit and push necessary changes to that branch only after verification passes.`,
  sessionId: 's1',
  workspaceCwd: '/repo',
  prUrl: PR_URL,
};

function createFakeEditor(
  initial = '',
  options?: { shellMode?: boolean; withReplaceTextRange?: boolean },
) {
  let text = initial;
  let shellMode = options?.shellMode ?? false;
  const focus = vi.fn();
  const insertText = vi.fn(
    (
      chunk: string,
      opts?: {
        position?: 'start' | 'end' | 'cursor';
        mode?: 'append' | 'replace';
      },
    ) => {
      if (opts?.mode === 'replace') {
        text = chunk;
      } else {
        text += chunk;
      }
      focus();
    },
  );
  const replaceTextRange = vi.fn((from: number, to: number, chunk: string) => {
    text = text.slice(0, from) + chunk + text.slice(to);
    focus();
  });
  const editor: PrSuggestionFillEditor = {
    getText: () => text,
    insertText,
    focus,
    isShellMode: () => shellMode,
    ...(options?.withReplaceTextRange !== false ? { replaceTextRange } : {}),
  };
  return {
    editor,
    getText: () => text,
    setText: (next: string) => {
      text = next;
    },
    setShellMode: (next: boolean) => {
      shellMode = next;
    },
    focus,
    insertText,
    replaceTextRange,
  };
}

describe('planPrSuggestionFill', () => {
  it('appends on first fill and replaces only the PR segment when switching actions', () => {
    expect(planPrSuggestionFill('', false, null, analyzeRecord)).toEqual({
      kind: 'append',
      insertText: analyzeRecord.prompt,
    });
    // Exact match: replace full draft with the new action prompt.
    expect(
      planPrSuggestionFill(
        analyzeRecord.prompt,
        false,
        analyzeRecord,
        fixCiRecord,
      ),
    ).toEqual({
      kind: 'replace',
      from: 0,
      to: analyzeRecord.prompt.length,
      insertText: fixCiRecord.prompt,
    });
    // Preserves custom text written before the PR prompt.
    const prefixed = `Please check tests first\n${analyzeRecord.prompt}`;
    expect(
      planPrSuggestionFill(prefixed, false, analyzeRecord, fixCiRecord),
    ).toEqual({
      kind: 'replace',
      from: 'Please check tests first\n'.length,
      to: prefixed.length,
      insertText: fixCiRecord.prompt,
    });
    // Clicking the same action again only focuses without mutating text.
    expect(
      planPrSuggestionFill(fixCiRecord.prompt, false, fixCiRecord, fixCiRecord),
    ).toEqual({ kind: 'focus' });
    expect(
      planPrSuggestionFill(
        `User note\n${fixCiRecord.prompt}`,
        false,
        fixCiRecord,
        fixCiRecord,
      ),
    ).toEqual({ kind: 'focus' });
  });
  it('conservatively falls back to append when the user edited the filled segment or switched PR owner', () => {
    const edited = `${analyzeRecord.prompt}\nAlso inspect flaky timeouts.`;
    expect(
      planPrSuggestionFill(edited, false, analyzeRecord, fixCiRecord),
    ).toEqual({
      kind: 'append',
      insertText: `\n${fixCiRecord.prompt}`,
    });
    const otherOwnerRecord: PrSuggestionFillRecord = {
      ...fixCiRecord,
      owner: JSON.stringify([
        '/repo',
        's1',
        'https://github.com/org/repo/pull/99',
      ]),
    };
    expect(
      planPrSuggestionFill(
        analyzeRecord.prompt,
        false,
        analyzeRecord,
        otherOwnerRecord,
      ),
    ).toEqual({
      kind: 'append',
      insertText: `\n${otherOwnerRecord.prompt}`,
    });
  });
  it('rejects shell mode, leading slash/bang drafts, and empty prompts', () => {
    expect(planPrSuggestionFill('', true, null, analyzeRecord)).toEqual({
      kind: 'reject',
    });
    expect(planPrSuggestionFill('/help', false, null, analyzeRecord)).toEqual({
      kind: 'reject',
    });
    expect(
      planPrSuggestionFill('  /compact', false, null, analyzeRecord),
    ).toEqual({
      kind: 'reject',
    });
    expect(
      planPrSuggestionFill('!git status', false, null, analyzeRecord),
    ).toEqual({
      kind: 'reject',
    });
    expect(planPrSuggestionFill('  !ls', false, null, analyzeRecord)).toEqual({
      kind: 'reject',
    });
    expect(
      planPrSuggestionFill('', false, null, { ...analyzeRecord, prompt: '' }),
    ).toEqual({
      kind: 'reject',
    });
  });
});

describe('isDerivedFromPrSuggestionFill', () => {
  it('accepts exact, extended, and partially edited prompts while rejecting unrelated or command text', () => {
    expect(
      isDerivedFromPrSuggestionFill(analyzeRecord.prompt, analyzeRecord),
    ).toBe(true);
    expect(
      isDerivedFromPrSuggestionFill(
        `Focus on auth\n${analyzeRecord.prompt}\nThanks!`,
        analyzeRecord,
      ),
    ).toBe(true);
    // User trimmed the trailing instruction but kept the PR URL and one prompt line.
    expect(
      isDerivedFromPrSuggestionFill(
        `Summarize issues\nCheck only lint on ${PR_URL}`,
        analyzeRecord,
      ),
    ).toBe(true);
    // A fully rewritten unrelated prompt that only mentions the URL must not match.
    expect(
      isDerivedFromPrSuggestionFill(
        `Deploy a release tomorrow ${PR_URL}`,
        analyzeRecord,
      ),
    ).toBe(false);
    // A single generic line alone must not suppress the bar; two kept lines still match.
    expect(
      isDerivedFromPrSuggestionFill('Summarize issues please', analyzeRecord),
    ).toBe(false);
    expect(
      isDerivedFromPrSuggestionFill(
        'Summarize issues\nRead only: make no local or remote changes.',
        analyzeRecord,
      ),
    ).toBe(true);
    const emptyPromptRecord = { ...analyzeRecord, prompt: '' };
    expect(isDerivedFromPrSuggestionFill('x', emptyPromptRecord)).toBe(false);
    // Unrelated message replacing the whole draft must not match.
    expect(
      isDerivedFromPrSuggestionFill(
        'Explain how vitest setup works here',
        analyzeRecord,
      ),
    ).toBe(false);
    // Empty and slash/shell commands never match.
    expect(isDerivedFromPrSuggestionFill('   ', analyzeRecord)).toBe(false);
    expect(isDerivedFromPrSuggestionFill('/clear', analyzeRecord)).toBe(false);
    expect(isDerivedFromPrSuggestionFill('!git diff', analyzeRecord)).toBe(
      false,
    );
    // A prompt for a different PR sharing boilerplate lines must not match.
    const otherPr = 'https://github.com/org/repo/pull/99';
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, otherPr),
        fixCiRecord,
      ),
    ).toBe(false);
    // A scheme-less reference to a different PR must not match either.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, 'github.com/org/repo/pull/99'),
        fixCiRecord,
      ),
    ).toBe(false);
    // A different host with the same repo path and PR number must not match.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(
          PR_URL,
          'https://github.company.test/org/repo/pull/42',
        ),
        fixCiRecord,
      ),
    ).toBe(false);
    // Explicit cross-repo link with the same PR number must not match.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, 'https://github.com/x/y/pull/42'),
        fixCiRecord,
      ),
    ).toBe(false);
    // The same PR referenced without scheme or with www still matches.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, 'github.com/org/repo/pull/42'),
        fixCiRecord,
      ),
    ).toBe(true);
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(
          PR_URL,
          'https://www.github.com/org/repo/pull/42',
        ),
        fixCiRecord,
      ),
    ).toBe(true);
    // Same-PR scheme-less URL inside parentheses still matches.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, '(github.com/org/repo/pull/42)'),
        fixCiRecord,
      ),
    ).toBe(true);
    // Explicit PR shorthands (not bare #N) to a different PR must not match.
    for (const shorthand of [
      'PR 99',
      'pull/99',
      'pull request 99',
      'PR-99',
      'merge request 99',
      'pull/424',
      'org/repo#99',
      'other/repo/pull/42',
      'x/y#42',
    ]) {
      expect(
        isDerivedFromPrSuggestionFill(
          fixCiRecord.prompt.replaceAll(PR_URL, shorthand),
          fixCiRecord,
        ),
      ).toBe(false);
    }
    // A PR number that extends the filled number as a prefix must not match.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(
          PR_URL,
          'https://github.com/org/repo/pull/424',
        ),
        fixCiRecord,
      ),
    ).toBe(false);
    // Host-less /pull/N paths to a different number still match number shorthand.
    for (const hostless of ['org/repo/pull/99', '/pull/99']) {
      expect(
        isDerivedFromPrSuggestionFill(
          fixCiRecord.prompt.replaceAll(PR_URL, hostless),
          fixCiRecord,
        ),
      ).toBe(false);
    }
    // Replacing the PR target line itself with a different PR reference (#999
    // or repo/pull/999) must not match the original PR.
    for (const targetRetarget of ['#99', 'repo/pull/999', '/pull/99']) {
      expect(
        isDerivedFromPrSuggestionFill(
          fixCiRecord.prompt.replaceAll(PR_URL, targetRetarget),
          fixCiRecord,
        ),
      ).toBe(false);
    }
    // Same-number target and incidental issue / job-name mentions do not veto.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, '#42'),
        fixCiRecord,
      ),
    ).toBe(true);
    expect(
      isDerivedFromPrSuggestionFill(
        `${fixCiRecord.prompt}\nFixes issue #45 (job #2)`,
        fixCiRecord,
      ),
    ).toBe(true);
    expect(
      isDerivedFromPrSuggestionFill(
        `Fix CI & push\nCheck CI status\nbuild (#2) + Fixes issue #45\nCommit and push necessary changes to that branch only after verification passes.`,
        fixCiRecord,
      ),
    ).toBe(true);
    // Replacing the entire target line with #99 (dropping the prefix) must not match.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt
          .split('\n')
          .map((line) => (line.includes(PR_URL) ? '#99' : line))
          .join('\n'),
        fixCiRecord,
      ),
    ).toBe(false);
    // Custom template with %url% alone on its line and %pr% templates.
    const urlOnlyRecord = {
      ...fixCiRecord,
      prompt: `Fix CI for repo\n${PR_URL}\nInvestigate failing checks and fix root cause\nPush changes after local verification passes`,
    };
    expect(
      isDerivedFromPrSuggestionFill(
        urlOnlyRecord.prompt
          .split('\n')
          .map((line) => (line.includes(PR_URL) ? '#999' : line))
          .join('\n'),
        urlOnlyRecord,
      ),
    ).toBe(false);
    const prTokenRecord = {
      ...fixCiRecord,
      prompt: `Fix #42\nCheck current state and branch of the PR carefully\nInvestigate failing checks and fix root causes\nCommit and push after local verification passes`,
    };
    expect(
      isDerivedFromPrSuggestionFill(
        prTokenRecord.prompt.replace('#42', '#999'),
        prTokenRecord,
      ),
    ).toBe(false);
    // Bare number after the target prefix is also a target replacement.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, '99'),
        fixCiRecord,
      ),
    ).toBe(false);
    // Same PR number with trailing issue mention on the target line still matches.
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, '#42 (fixes #99)'),
        fixCiRecord,
      ),
    ).toBe(true);
    // A second line sharing the target prefix never overrides a kept PR URL.
    expect(
      isDerivedFromPrSuggestionFill(
        `${fixCiRecord.prompt}\nCheck the current state and head branch of #999`,
        fixCiRecord,
      ),
    ).toBe(true);
    // Appending another PR to an intact prompt still handles the filled PR.
    expect(
      isDerivedFromPrSuggestionFill(
        `${fixCiRecord.prompt}\nAlso look at https://github.com/org/repo/pull/99`,
        fixCiRecord,
      ),
    ).toBe(true);
  });

  it.each([
    'https://github.com/other/repo/pulls/42',
    'https://github.com/other/repo/pulls/123',
    'https://gitlab.com/other/repo/merge_requests/42',
    'other/repo/pulls/42',
    'other/repo/merge_requests/42',
    'other/repo #42',
    'other/repo# 42',
  ])('rejects cross-repo pull variants targeting %s', (url) => {
    expect(
      isDerivedFromPrSuggestionFill(
        fixCiRecord.prompt.replaceAll(PR_URL, url),
        fixCiRecord,
      ),
    ).toBe(false);
  });

  it('rejects a standalone #N target line displaced from the target slot', () => {
    const fourLine = {
      ...fixCiRecord,
      prompt: `Fix CI & push\nCheck the current state and head branch of ${PR_URL}\nFailing checks: 2 failing (build, lint)\nCommit and push necessary changes to that branch only after verification passes.`,
    };
    const displaced = fourLine.prompt
      .split('\n')
      .filter((l) => !l.includes(PR_URL))
      .join('\n');
    expect(isDerivedFromPrSuggestionFill(`#999\n${displaced}`, fourLine)).toBe(
      false,
    );
    expect(isDerivedFromPrSuggestionFill(`${displaced}\n#999`, fourLine)).toBe(
      false,
    );
    for (const first of [
      '#999 please',
      '#999 (target)',
      'Target #999',
      'Fix #999',
      '# 999',
    ]) {
      expect(
        isDerivedFromPrSuggestionFill(`${first}\n${displaced}`, fourLine),
      ).toBe(false);
    }
  });

  it('locates target relative to suggestion with a non-empty pre-existing draft', () => {
    const url = fixCiRecord.prUrl!;
    const replaceTarget = (text: string) =>
      text
        .split('\n')
        .map((line) => (line.includes(url) ? '#999' : line))
        .join('\n');
    expect(
      isDerivedFromPrSuggestionFill(
        `Please keep the patch minimal.\n${replaceTarget(fixCiRecord.prompt)}`,
        fixCiRecord,
      ),
    ).toBe(false);
    expect(
      isDerivedFromPrSuggestionFill(
        `Please keep the patch minimal.\n${fixCiRecord.prompt}`,
        fixCiRecord,
      ),
    ).toBe(true);
    const urlAlone = {
      ...fixCiRecord,
      prompt: `Fix conflicts\n${url}\nResolve and push after verification`,
    };
    expect(
      isDerivedFromPrSuggestionFill(
        `Please keep the patch minimal.\n${replaceTarget(urlAlone.prompt)}`,
        urlAlone,
      ),
    ).toBe(false);
  });

  it('checks bare %pr% target number position before line similarity', () => {
    const url = 'https://github.com/org/repo/pull/200';
    const record = {
      ...fixCiRecord,
      prUrl: url,
      prompt:
        'Run gh pr checkout 200\nResolve all conflicts\nPush after verification',
    };
    expect(
      isDerivedFromPrSuggestionFill(
        'Run gh pr checkout 999\nResolve all conflicts\nPush after verification',
        record,
      ),
    ).toBe(false);
    expect(isDerivedFromPrSuggestionFill(record.prompt, record)).toBe(true);
    expect(
      isDerivedFromPrSuggestionFill(
        'Run gh pr checkout 200\nResolve conflicts in 3 modules\nPush after verification',
        record,
      ),
    ).toBe(true);
  });

  it('handles duplicate draft lines, bare target lines, and draft issue numbers', () => {
    const url = fixCiRecord.prUrl!;
    const ciRecord = {
      ...fixCiRecord,
      prompt: `Fix CI & push\n${url}\nPush changes after verification passes.`,
    };
    // Duplicate line equal to prompt line 0 must not skew the suggestion offset.
    expect(
      isDerivedFromPrSuggestionFill(
        'Fix CI & push\n#999\nPush changes after verification passes.',
        ciRecord,
      ),
    ).toBe(false);
    // Whole target line replaced by bare number or prose ending in a number.
    expect(
      isDerivedFromPrSuggestionFill(
        ciRecord.prompt
          .split('\n')
          .map((l) => (l.includes(url) ? '999' : l))
          .join('\n'),
        ciRecord,
      ),
    ).toBe(false);
    expect(
      isDerivedFromPrSuggestionFill(
        ciRecord.prompt
          .split('\n')
          .map((l) => (l.includes(url) ? 'Run gh pr checkout 999' : l))
          .join('\n'),
        ciRecord,
      ),
    ).toBe(false);
    // Bare %pr% template below a draft mentioning issue #123 stays un-vetoed.
    const barePr = {
      ...ciRecord,
      prUrl: 'https://github.com/org/repo/pull/200',
      prompt:
        'Run gh pr checkout 200\nResolve all conflicts\nPush after verification',
    };
    expect(
      isDerivedFromPrSuggestionFill(
        `See issue #123 for background.\n${barePr.prompt}`,
        barePr,
      ),
    ).toBe(true);
  });

  it('does not freeze on a large slash-free paste', () => {
    const started = performance.now();
    expect(
      isDerivedFromPrSuggestionFill('a'.repeat(100_000), fixCiRecord),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('createPrSuggestionFillTracker', () => {
  it('restores lastFill after a reload and clears persisted state on draft clear or submit', () => {
    const first = createPrSuggestionFillTracker();
    const started = createFakeEditor('Note');
    expect(first.fill(started.editor, analyzeRecord)).toBe(true);
    const reloaded = createPrSuggestionFillTracker();
    const restored = createFakeEditor(`Note\n${analyzeRecord.prompt}`);
    expect(reloaded.fill(restored.editor, fixCiRecord)).toBe(true);
    expect(restored.getText()).toBe(`Note\n${fixCiRecord.prompt}`);
    reloaded.syncDraft('  ', { sessionId: 's1', workspaceCwd: '/repo' });
    expect(createPrSuggestionFillTracker().getLastFill()).toBeNull();
    localStorage.setItem(
      prSuggestionFillStorageKey(analyzeRecord),
      '{"owner":"x"}',
    );
    const invalidReload = createPrSuggestionFillTracker();
    const invalidEditor = createFakeEditor(analyzeRecord.prompt);
    expect(invalidReload.fill(invalidEditor.editor, fixCiRecord)).toBe(true);
    expect(invalidEditor.getText()).toBe(
      `${analyzeRecord.prompt}\n${fixCiRecord.prompt}`,
    );
    const submitting = createPrSuggestionFillTracker();
    const fresh = createFakeEditor('');
    expect(submitting.fill(fresh.editor, fixCiRecord)).toBe(true);
    submitting.prepareSubmit(fixCiRecord.prompt, {
      sessionId: 's1',
      workspaceCwd: '/repo',
    })?.();
    expect(createPrSuggestionFillTracker().getLastFill()).toBeNull();
  });
  it('scopes restored fill attribution to each draft workspace and session', () => {
    const prUrlB = 'https://github.com/org/repo/pull/43';
    const recordB: PrSuggestionFillRecord = {
      owner: JSON.stringify(['/repo', 's2', prUrlB]),
      key: 'key-2',
      kind: 'conflict',
      prompt: `Resolve conflicts for ${prUrlB}`,
      sessionId: 's2',
      workspaceCwd: '/repo',
      prUrl: prUrlB,
    };
    const tabA = createPrSuggestionFillTracker();
    expect(tabA.fill(createFakeEditor('').editor, analyzeRecord)).toBe(true);
    const tabB = createPrSuggestionFillTracker();
    expect(tabB.fill(createFakeEditor('').editor, recordB)).toBe(true);

    // Reloading A must still replace A's draft even though B wrote later.
    const reloadedA = createPrSuggestionFillTracker();
    const editorA = createFakeEditor(`Note\n${analyzeRecord.prompt}`);
    expect(reloadedA.fill(editorA.editor, fixCiRecord)).toBe(true);
    expect(editorA.getText()).toBe(`Note\n${fixCiRecord.prompt}`);

    // Clearing A's draft removes only A's attribution; B stays restorable.
    reloadedA.syncDraft('', { sessionId: 's1', workspaceCwd: '/repo' });
    const reloadedB = createPrSuggestionFillTracker();
    const editorB = createFakeEditor(recordB.prompt);
    const recordB2 = {
      ...recordB,
      kind: 'ci' as const,
      prompt: 'Fix CI for B',
    };
    expect(reloadedB.fill(editorB.editor, recordB2)).toBe(true);
    expect(editorB.getText()).toBe('Fix CI for B');
  });
  it('accepts every suggestion kind in persisted fill records', () => {
    for (const kind of [
      'conflict',
      'ci',
      'verify',
      'review',
      'changes',
      'behind',
      'comment',
      'handoff',
      'all',
      'analyze',
      'deep',
    ] as const) {
      localStorage.clear();
      const tracker = createPrSuggestionFillTracker();
      const prompt = `Persisted ${kind} prompt`;
      expect(
        tracker.fill(createFakeEditor('').editor, {
          ...analyzeRecord,
          kind,
          prompt,
        }),
      ).toBe(true);
      const reloaded = createPrSuggestionFillTracker();
      const editor = createFakeEditor(`Note\n${prompt}`);
      expect(reloaded.fill(editor.editor, fixCiRecord)).toBe(true);
      expect(editor.getText()).toBe(`Note\n${fixCiRecord.prompt}`);
    }
  });
  it('replaces via replaceTextRange while preserving user prefix and falls back to mode:replace when unavailable', () => {
    const tracker = createPrSuggestionFillTracker();
    const fake = createFakeEditor('Note for agent');
    const expand = vi.fn();
    expect(tracker.fill(fake.editor, analyzeRecord, expand)).toBe(true);
    expect(expand).toHaveBeenCalledOnce();
    expect(fake.getText()).toBe(`Note for agent\n${analyzeRecord.prompt}`);
    // Switching action replaces only the trailing PR prompt segment.
    expect(tracker.fill(fake.editor, fixCiRecord, expand)).toBe(true);
    expect(fake.replaceTextRange).toHaveBeenCalledOnce();
    expect(fake.getText()).toBe(`Note for agent\n${fixCiRecord.prompt}`);
    expect(tracker.getLastFill()).toEqual(fixCiRecord);
    // Fallback path when editor lacks replaceTextRange.
    const fallbackTracker = createPrSuggestionFillTracker();
    const fallbackEditor = createFakeEditor('Custom prefix\n', {
      withReplaceTextRange: false,
    });
    expect(fallbackTracker.fill(fallbackEditor.editor, analyzeRecord)).toBe(
      true,
    );
    expect(fallbackEditor.getText()).toBe(
      `Custom prefix\n${analyzeRecord.prompt}`,
    );
    expect(fallbackTracker.fill(fallbackEditor.editor, fixCiRecord)).toBe(true);
    expect(fallbackEditor.insertText).toHaveBeenLastCalledWith(
      `Custom prefix\n${fixCiRecord.prompt}`,
      { mode: 'replace' },
    );
    expect(fallbackEditor.getText()).toBe(
      `Custom prefix\n${fixCiRecord.prompt}`,
    );
  });
  it('refuses shell mode or slash drafts without calling expand or clobbering lastFill', () => {
    const tracker = createPrSuggestionFillTracker();
    const fake = createFakeEditor('');
    const expand = vi.fn();
    expect(tracker.fill(fake.editor, analyzeRecord)).toBe(true);
    fake.setShellMode(true);
    expect(tracker.fill(fake.editor, fixCiRecord, expand)).toBe(false);
    expect(expand).not.toHaveBeenCalled();
    expect(tracker.getLastFill()).toEqual(analyzeRecord);
    fake.setShellMode(false);
    fake.setText('/status');
    expect(tracker.fill(fake.editor, fixCiRecord, expand)).toBe(false);
    expect(expand).not.toHaveBeenCalled();
    expect(tracker.getLastFill()).toEqual(analyzeRecord);
  });
  it('marks handled once on admitted submit, respects scope, ignores cleared drafts, and replays buffered commits', () => {
    const tracker = createPrSuggestionFillTracker();
    const fake = createFakeEditor('');
    const listener = vi.fn();
    const unsubscribe = tracker.subscribeHandled(listener);
    expect(tracker.fill(fake.editor, analyzeRecord)).toBe(true);
    expect(tracker.fill(fake.editor, fixCiRecord)).toBe(true);
    // Clearing draft in another session must not wipe this session's fill.
    tracker.syncDraft('', { sessionId: 'other', workspaceCwd: '/repo' });
    expect(tracker.getLastFill()).toEqual(fixCiRecord);
    // Submitting from another session must not match.
    expect(
      tracker.prepareSubmit(fixCiRecord.prompt, {
        sessionId: 'other',
        workspaceCwd: '/repo',
      }),
    ).toBeUndefined();
    // Prepare submit in the owning session, then clear draft (as composer does on submit).
    const commit = tracker.prepareSubmit(
      `${fixCiRecord.prompt}\nInspect tests first.`,
      { sessionId: 's1', workspaceCwd: '/repo' },
    );
    expect(commit).toBeTypeOf('function');
    tracker.syncDraft('', { sessionId: 's1', workspaceCwd: '/repo' });
    // Commit is idempotent and notifies with the latest replaced kind ('ci').
    commit!();
    commit!();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      owner: OWNER,
      key: 'key-1',
      kind: 'ci',
      sessionId: 's1',
      workspaceCwd: '/repo',
      prUrl: PR_URL,
    });
    // Clearing draft manually before typing an unrelated message prevents false handled marking.
    expect(tracker.fill(fake.editor, analyzeRecord)).toBe(true);
    tracker.syncDraft('   ', { sessionId: 's1', workspaceCwd: '/repo' });
    expect(tracker.getLastFill()).toBeNull();
    expect(
      tracker.prepareSubmit(analyzeRecord.prompt, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      }),
    ).toBeUndefined();
    // Commits arriving while no listener is attached replay when a listener subscribes.
    unsubscribe();
    expect(tracker.fill(fake.editor, analyzeRecord)).toBe(true);
    const bufferedCommit = tracker.prepareSubmit(analyzeRecord.prompt, {
      sessionId: 's1',
      workspaceCwd: '/repo',
    });
    bufferedCommit!();
    const lateListener = vi.fn();
    tracker.subscribeHandled(lateListener);
    expect(lateListener).toHaveBeenCalledTimes(1);
    expect(lateListener).toHaveBeenCalledWith({
      owner: OWNER,
      key: 'key-1',
      kind: 'analyze',
      sessionId: 's1',
      workspaceCwd: '/repo',
      prUrl: PR_URL,
    });
  });

  it('carries prHeadSha through localStorage restore into handled notifications', () => {
    const record = { ...fixCiRecord, prHeadSha: 'a'.repeat(40) };
    const first = createPrSuggestionFillTracker();
    const fake = createFakeEditor('');
    expect(first.fill(fake.editor, record)).toBe(true);

    const reloaded = createPrSuggestionFillTracker();
    const listener = vi.fn();
    reloaded.subscribeHandled(listener);
    reloaded.prepareSubmit(record.prompt, {
      sessionId: 's1',
      workspaceCwd: '/repo',
    })?.();
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        prUrl: PR_URL,
        prHeadSha: 'a'.repeat(40),
      }),
    );
  });

  it('does not emit handled when another PR prompt replaces the draft without clearing', () => {
    const tracker = createPrSuggestionFillTracker();
    const fake = createFakeEditor('');
    const listener = vi.fn();
    tracker.subscribeHandled(listener);
    expect(tracker.fill(fake.editor, fixCiRecord)).toBe(true);
    const otherPrompt = fixCiRecord.prompt.replaceAll(
      PR_URL,
      'https://github.com/org/repo/pull/99',
    );
    expect(
      tracker.prepareSubmit(otherPrompt, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      }),
    ).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  });

  it('committing an older fill does not wipe a newer fill sharing owner and key', () => {
    const tracker = createPrSuggestionFillTracker();
    const recordA: PrSuggestionFillRecord = { ...fixCiRecord, kind: 'ci' };
    const recordB: PrSuggestionFillRecord = {
      ...fixCiRecord,
      kind: 'review',
      prompt: `Review changes for ${PR_URL}\nCheck tests before merging.`,
    };
    expect(tracker.fill(createFakeEditor('').editor, recordA)).toBe(true);
    const commitA = tracker.prepareSubmit(recordA.prompt, {
      sessionId: 's1',
      workspaceCwd: '/repo',
    });
    expect(commitA).toBeDefined();
    // User fills a newer action for the same PR before A is admitted.
    expect(tracker.fill(createFakeEditor('').editor, recordB)).toBe(true);
    commitA!();
    expect(tracker.getLastFill()).toBe(recordB);
    expect(
      tracker.prepareSubmit(recordB.prompt, {
        sessionId: 's1',
        workspaceCwd: '/repo',
      }),
    ).toBeDefined();
  });
});

describe('isTrustedPrSuggestionWorkspace', () => {
  it('allows trusted ordinary/live workspaces and legacy fallback while blocking untrusted, missing-trust, empty-catalog, locked-mismatch, and unregistered cwds', () => {
    const workspaces = [
      { cwd: '/trusted', trusted: true },
      { cwd: '/live-trusted', trusted: true },
      { cwd: '/untrusted', trusted: false },
      { cwd: '/missing-trust' },
    ];
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/trusted',
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(true);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/live-trusted',
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(true);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/untrusted',
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(false);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/missing-trust',
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(false);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/unknown',
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(false);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: undefined,
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(false);
    // Explicit empty catalog must fail closed instead of falling back to legacy workspaceCwd.
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/legacy',
        workspaceCatalogAdvertised: true,
        workspaces: [],
        fallbackWorkspaceCwd: '/legacy',
      }),
    ).toBe(false);
    // Locked workspace boundaries and trust flags are enforced.
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/trusted',
        lockedWorkspaceCwd: '/other',
        lockedWorkspaceTrusted: true,
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(false);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/trusted',
        lockedWorkspaceCwd: '/trusted',
        lockedWorkspaceTrusted: false,
        workspaceCatalogAdvertised: true,
        workspaces,
      }),
    ).toBe(false);
    // Legacy daemons without a workspaces catalog fall back to capabilities.workspaceCwd.
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/legacy',
        workspaceCatalogAdvertised: false,
        workspaces: [],
        fallbackWorkspaceCwd: '/legacy',
      }),
    ).toBe(true);
    expect(
      isTrustedPrSuggestionWorkspace({
        activeWorkspaceCwd: '/other',
        workspaceCatalogAdvertised: false,
        workspaces: [],
        fallbackWorkspaceCwd: '/legacy',
      }),
    ).toBe(false);
  });
});
