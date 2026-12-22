/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  buildInboxPrPlaybookPrompt,
  dispatchInboxPrPlaybook,
  getInboxPrPlaybook,
  INBOX_PR_PLAYBOOKS,
  normalizeInboxPrModelOptions,
  recommendInboxPrPlaybook,
} from './event-inbox-pr-playbooks';

describe('event-inbox-pr-playbooks', () => {
  it('exposes presets, recommends playbooks by PR signal, and builds localized prompts', () => {
    expect(INBOX_PR_PLAYBOOKS.map((p) => p.id)).toEqual([
      'triple_fix',
      'fix_conflicts',
      'fix_ci_and_verify',
      'address_review',
    ]);
    expect(getInboxPrPlaybook('fix_conflicts').id).toBe('fix_conflicts');
    expect(recommendInboxPrPlaybook('conflict')).toBe('fix_conflicts');
    expect(recommendInboxPrPlaybook('failingCi')).toBe('fix_ci_and_verify');
    expect(recommendInboxPrPlaybook('unresolvedThreads')).toBe(
      'address_review',
    );
    expect(recommendInboxPrPlaybook('changesRequested')).toBe('address_review');
    expect(recommendInboxPrPlaybook('behind')).toBe('triple_fix');

    const promptEn = buildInboxPrPlaybookPrompt(
      'triple_fix',
      {
        prUrl: 'https://github.com/acme/tools/pull/42',
        signalLabel: '2 failing checks',
      },
      getTranslator('en'),
    );
    expect(promptEn).toContain('https://github.com/acme/tools/pull/42');
    expect(promptEn).toContain('2 failing checks');

    const promptZh = buildInboxPrPlaybookPrompt(
      'triple_fix',
      {
        prUrl: 'https://github.com/acme/tools/pull/42',
        signalLabel: 'CI 失败',
      },
      getTranslator('zh-CN'),
    );
    expect(promptZh).toContain('无方向审计');
    expect(promptZh).toContain('对抗审计');
  });

  it('normalizes model options without duplicates and prepends unknown default repair models', () => {
    expect(
      normalizeInboxPrModelOptions(
        [
          { id: 'qwen-flash', label: 'Qwen Flash' },
          { id: 'qwen-flash', label: 'Duplicate' },
          { id: '  ', label: 'Blank' },
        ],
        'cheap-repair-model',
      ),
    ).toEqual([
      { id: 'cheap-repair-model', label: 'cheap-repair-model' },
      { id: 'qwen-flash', label: 'Qwen Flash' },
    ]);
  });

  it('switches model transiently with persistDefault: false before sending prompt', async () => {
    const order: string[] = [];
    const setSessionModel = vi.fn(async () => {
      order.push('switch');
    });
    const sendPrompt = vi.fn(async () => {
      order.push('send');
    });

    const result = await dispatchInboxPrPlaybook({
      prompt: 'Run triple fix on PR #42',
      modelServiceId: 'qwen3-coder-flash',
      currentModelId: 'qwen3.8-max',
      setSessionModel,
      sendPrompt,
    });

    expect(result).toEqual({
      ok: true,
      modelSwitched: true,
      appliedModelId: 'qwen3-coder-flash',
    });
    expect(order).toEqual(['switch', 'send']);
    expect(setSessionModel).toHaveBeenCalledWith('qwen3-coder-flash', {
      persistDefault: false,
    });
    expect(sendPrompt).toHaveBeenCalledWith('Run triple fix on PR #42');
  });

  it('fails closed without sending prompt when transient model switch rejects', async () => {
    const setSessionModel = vi
      .fn()
      .mockRejectedValue(new Error('model rejected'));
    const sendPrompt = vi.fn();

    const result = await dispatchInboxPrPlaybook({
      prompt: 'Run triple fix',
      modelServiceId: 'qwen3-coder-flash',
      currentModelId: 'qwen3.8-max',
      setSessionModel,
      sendPrompt,
    });

    expect(result).toEqual({
      ok: false,
      stage: 'model_switch',
      error: 'model rejected',
    });
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('fails closed when caller requested a model override but daemon has no setSessionModel support', async () => {
    const sendPrompt = vi.fn();

    const result = await dispatchInboxPrPlaybook({
      prompt: 'Run triple fix',
      modelServiceId: 'qwen3-coder-flash',
      currentModelId: 'qwen3.8-max',
      sendPrompt,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('model_switch');
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('degrades gracefully to direct send when no model override is chosen or model matches current', async () => {
    const sendPrompt = vi.fn().mockResolvedValue(undefined);
    const setSessionModel = vi.fn();

    const noOverride = await dispatchInboxPrPlaybook({
      prompt: 'Fix conflicts',
      currentModelId: 'qwen3.8-max',
      sendPrompt,
    });
    expect(noOverride).toEqual({
      ok: true,
      modelSwitched: false,
      appliedModelId: 'qwen3.8-max',
    });

    const sameModel = await dispatchInboxPrPlaybook({
      prompt: 'Fix conflicts',
      modelServiceId: 'qwen3.8-max',
      currentModelId: 'qwen3.8-max',
      setSessionModel,
      sendPrompt,
    });
    expect(sameModel).toEqual({
      ok: true,
      modelSwitched: false,
      appliedModelId: 'qwen3.8-max',
    });
    expect(setSessionModel).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalledTimes(2);
  });

  it('reports send_prompt failure and rejects empty prompts fail-closed', async () => {
    const setSessionModel = vi.fn();
    const sendPrompt = vi.fn().mockRejectedValue(new Error('turn busy'));

    const empty = await dispatchInboxPrPlaybook({
      prompt: '   ',
      modelServiceId: 'cheap-model',
      setSessionModel,
      sendPrompt,
    });
    expect(empty).toEqual({
      ok: false,
      stage: 'send_prompt',
      error: 'Empty playbook prompt',
    });
    expect(setSessionModel).not.toHaveBeenCalled();

    const failed = await dispatchInboxPrPlaybook({
      prompt: 'Verify PR',
      sendPrompt,
    });
    expect(failed).toEqual({
      ok: false,
      stage: 'send_prompt',
      error: 'turn busy',
    });
  });
});
