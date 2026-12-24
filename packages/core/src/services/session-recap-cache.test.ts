/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { GenerateTextOptions } from '../core/baseLlmClient.js';
import { content } from '../test-utils/model-fixtures.js';
import { SessionRecapGenerator } from './sessionRecap.js';

function fixture() {
  const history = [
    content('user', { text: 'What next?' }),
    content('model', { text: 'Run tests.' }),
  ];
  const generateText = vi.fn(async (_opts: GenerateTextOptions) => ({
    text: '<recap>Testing.</recap>',
  }));
  const config = {
    getLlmClient: () => ({ getHistoryShallow: () => history }),
    getBaseLlmClient: () => ({ generateText }),
    getModel: () => 'primary',
    getFastModel: () => 'fast',
    getContentGeneratorConfig: () => ({ baseUrl: 'provider-1' }),
    getOutputLanguageFilePath: (): string | undefined => undefined,
  };
  const generator = new SessionRecapGenerator();
  const run = (automatic = true, signal?: AbortSignal) =>
    generator.generate(config as unknown as Config, automatic, signal);
  return { history, generateText, config, run, generator };
}

describe('live recap', () => {
  it('coalesces mixed triggers, reuses only automatic and refreshes the cached success', async () => {
    const { run, generateText, history } = fixture();
    const original = structuredClone(history);
    const first = await Promise.all([run(), run(false), run()]);
    expect(generateText).toHaveBeenCalledOnce();
    expect(first).toEqual(
      Array(3).fill({
        recap: 'Testing.',
        outcome: 'success',
        contentVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(history).toEqual(original);
    history.push(
      content('model', { thought: true, text: 'private' }),
      content('user', {
        functionResponse: { name: 'tool', response: { result: 'data' } },
      }),
    );
    expect(await run()).toEqual(first[0]);
    expect(generateText).toHaveBeenCalledOnce();
    generateText.mockResolvedValueOnce({ text: '<recap>New</recap>' });
    expect((await run(false)).recap).toBe('New');
    expect((await run()).recap).toBe('New');
    expect(generateText).toHaveBeenCalledTimes(2);
    history[1] = content('model', { text: 'Run build.' });
    expect((await run()).contentVersion).not.toBe(first[0].contentVersion);
    history[1] = original[1];
    await run();
    expect(generateText).toHaveBeenCalledTimes(4);
  });

  it('isolates model, endpoint and changed language at the same path', async () => {
    const { run, generateText, config } = fixture();
    const dir = await mkdtemp(path.join(tmpdir(), 'recap-s2-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'language.md');
    config.getOutputLanguageFilePath = () => file;
    await writeFile(file, 'French');
    const first = await run();
    await run();
    expect(generateText).toHaveBeenCalledOnce();
    config.getFastModel = () => 'faster';
    await run();
    config.getContentGeneratorConfig = () => ({ baseUrl: 'provider-2' });
    await run();
    await writeFile(file, 'German');
    expect((await run()).contentVersion).toBe(first.contentVersion);
    expect(generateText).toHaveBeenCalledTimes(4);
    expect(generateText.mock.calls[3][0]).toMatchObject({
      model: 'faster',
      systemInstruction: expect.stringContaining('German'),
    });
  });

  it('bounds multilingual text including instructions, keeps the tail and versions only what is sent', async () => {
    const { history, run, generateText } = fixture();
    const large = '中🚀'.repeat(20000);
    history[0] = content('user', { text: 'before' + large + 'goal' });
    history[1] = content('model', { text: large + 'next' });
    const first = await run();
    const { contents, systemInstruction } = generateText.mock.calls[0][0];
    const text = contents.flatMap((m) => m.parts?.map((p) => p.text)).join('');
    expect(
      Buffer.byteLength(String(systemInstruction) + text),
    ).toBeLessThanOrEqual(8192);
    expect(text).toContain('goal');
    expect(text).toContain('next');
    expect(text).not.toContain('�');
    history[0] = content('user', { text: 'after' + large + 'goal' });
    expect(await run()).toEqual(first);
    expect(generateText).toHaveBeenCalledOnce();
    history[1] = content('model', { text: large + 'done' });
    expect((await run()).contentVersion).not.toBe(first.contentVersion);
  });

  it('does not memoize missing context, unavailable models, exceptions or empty tags', async () => {
    const { run, generateText, history, config } = fixture();
    const last = history.pop()!;
    history.push(content('model', { text: 'hidden', thought: true }));
    expect((await run()).outcome).toBe('insufficient_context');
    history[1] = last;
    config.getFastModel = () => '';
    expect((await run()).outcome).toBe('model_unavailable');
    config.getFastModel = () => 'fast';
    generateText
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ text: '' })
      .mockResolvedValueOnce({ text: '<recap></recap>' });
    for (const result of await Promise.all([run(), run()]))
      expect(result).toMatchObject({
        recap: null,
        outcome: 'generation_failed',
      });
    expect((await run()).outcome).toBe('generation_failed');
    expect((await run()).outcome).toBe('generation_failed');
    expect((await run()).outcome).toBe('success');
    expect(generateText).toHaveBeenCalledTimes(4);
  });

  it('releases stalled work on abort even if a provider ignores its signal', async () => {
    const { run, generateText } = fixture();
    const controller = new AbortController();
    generateText.mockImplementationOnce(() => new Promise(() => {}));
    const pending = run(true, controller.signal);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledOnce());
    const follower = new AbortController();
    const joined = run(true, follower.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(generateText).toHaveBeenCalledOnce();
    follower.abort();
    expect((await joined).outcome).toBe('cancelled');
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(false);
    controller.abort();
    expect((await pending).outcome).toBe('cancelled');
    expect((await run()).outcome).toBe('success');
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it('keeps the latest success when an older generation completes last', async () => {
    const { run, generateText, history } = fixture();
    let finish!: (result: { text: string }) => void;
    generateText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = run();
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledOnce());
    history[1] = content('model', { text: 'newer' });
    const current = await run();
    finish({ text: '<recap>Old</recap>' });
    expect((await old).recap).toBe('Old');
    expect(await run()).toEqual(current);
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it('bounds different in-flight versions and cancels them on disposal', async () => {
    const { run, generateText, history, generator } = fixture();
    generateText.mockImplementation(() => new Promise(() => {}));
    const work = Array.from({ length: 5 }, (_, i) => {
      history[1] = content('model', { text: String(i) });
      return run();
    });
    expect((await work.pop()!).outcome).toBe('generation_failed');
    expect(generateText).toHaveBeenCalledTimes(4);
    generator.dispose();
    for (const result of await Promise.all(work))
      expect(result.outcome).toBe('cancelled');
    for (const [opts] of generateText.mock.calls)
      expect(opts.abortSignal.aborted).toBe(true);
  });

  it('keeps shared work alive when creator times out before a late joiner and caches its success', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { run, generateText } = fixture();
    let finish!: (result: { text: string }) => void;
    generateText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );

    const creator = run(true);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledOnce());

    await vi.advanceTimersByTimeAsync(50_000);
    const joiner = run(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(generateText).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(5_000);
    expect((await creator).outcome).toBe('cancelled');
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    finish({ text: '<recap>Slow recap</recap>' });
    const joined = await joiner;
    expect(joined).toMatchObject({
      recap: 'Slow recap',
      outcome: 'success',
    });
    expect(await run(true)).toEqual(joined);
    expect(generateText).toHaveBeenCalledOnce();
  });

  it('keeps shared work alive when creator aborts while a follower is still waiting', async () => {
    const { run, generateText } = fixture();
    let finish!: (result: { text: string }) => void;
    generateText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );

    const creatorCtrl = new AbortController();
    const followerCtrl = new AbortController();
    const creator = run(true, creatorCtrl.signal);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledOnce());
    const follower = run(true, followerCtrl.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(generateText).toHaveBeenCalledOnce();

    creatorCtrl.abort();
    expect((await creator).outcome).toBe('cancelled');
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(false);

    finish({ text: '<recap>Survived</recap>' });
    const joined = await follower;
    expect(joined).toMatchObject({
      recap: 'Survived',
      outcome: 'success',
    });
    expect(await run(true)).toEqual(joined);
    expect(generateText).toHaveBeenCalledOnce();
  });

  it('caps chained late joiners at the shared deadline and releases the pending slot', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { run, generateText } = fixture();
    generateText.mockImplementationOnce(() => new Promise(() => {}));

    const first = run(true);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledOnce());

    await vi.advanceTimersByTimeAsync(50_000);
    const second = run(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await first).outcome).toBe('cancelled');
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(45_000);
    const third = run(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await second).outcome).toBe('cancelled');
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect((await third).outcome).toBe('cancelled');
    expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(true);

    expect((await run(true)).outcome).toBe('success');
    expect(generateText).toHaveBeenCalledTimes(2);
  });
});
