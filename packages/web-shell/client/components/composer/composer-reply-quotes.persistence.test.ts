// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReplyQuote } from '../../utils/reply-quote';

describe('reply quote draft persistence', () => {
  afterEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it('restores quotes from localStorage after a fresh module load and clears with the draft', async () => {
    const storageKey = 'qwen-web-shell-session-draft:persist-test';
    const quote = createReplyQuote({
      messageId: 'assistant-persist',
      text: 'Persisted quote',
    })!;
    const first = await import('./composer-reply-quotes');
    first.saveReplyQuoteDraft(storageKey, [quote]);
    expect(localStorage.getItem(`${storageKey}:reply-quotes`)).not.toBeNull();

    vi.resetModules();
    const reloaded = await import('./composer-reply-quotes');
    expect(reloaded.loadReplyQuoteDraft(storageKey)).toEqual([quote]);

    reloaded.saveReplyQuoteDraft(storageKey, []);
    vi.resetModules();
    const cleared = await import('./composer-reply-quotes');
    expect(cleared.loadReplyQuoteDraft(storageKey)).toEqual([]);
    expect(localStorage.getItem(`${storageKey}:reply-quotes`)).toBeNull();
  });

  it('migrates stored or explicit current quotes and clears the source key', async () => {
    const fromKey = 'qwen-web-shell-pending-task-draft:migrate-source';
    const storedTarget = 'qwen-web-shell-session-draft:migrate-a';
    const explicitTarget = 'qwen-web-shell-session-draft:migrate-b';
    const storedQuote = createReplyQuote({
      messageId: 'assistant-migrate-stored',
      text: 'Stored quote',
    })!;
    const currentQuote = createReplyQuote({
      messageId: 'assistant-migrate-current',
      text: 'Current quote',
    })!;
    const mod = await import('./composer-reply-quotes');

    mod.saveReplyQuoteDraft(fromKey, [storedQuote]);
    mod.migrateReplyQuoteDraft(fromKey, storedTarget);
    expect(mod.loadReplyQuoteDraft(storedTarget)).toEqual([storedQuote]);
    expect(mod.loadReplyQuoteDraft(fromKey)).toEqual([]);

    mod.saveReplyQuoteDraft(fromKey, [storedQuote]);
    mod.migrateReplyQuoteDraft(fromKey, explicitTarget, [currentQuote]);
    expect(mod.loadReplyQuoteDraft(explicitTarget)).toEqual([currentQuote]);
    expect(mod.loadReplyQuoteDraft(fromKey)).toEqual([]);
  });
});
