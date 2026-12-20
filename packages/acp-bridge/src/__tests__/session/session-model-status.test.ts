/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { readConfirmedSessionContextStatus } from '../../session-model-status.js';
import { modelIdFromConfigOptionResponse } from '../../session-startup-config.js';

function status(currentModelId: string) {
  return {
    state: { models: { currentModelId, availableModels: [] } },
  } as never;
}

interface TestEntry {
  events: object;
  modelChangeQueue: Promise<void>;
  modelRoundtripInFlight: boolean;
  modelPublishGeneration: number;
  currentModelId?: string;
}

function makeEntry(currentModelId: string | undefined = 'model-a'): TestEntry {
  return {
    events: {},
    modelChangeQueue: Promise.resolve(),
    modelRoundtripInFlight: false,
    modelPublishGeneration: 0,
    currentModelId,
  };
}

describe('readConfirmedSessionContextStatus', () => {
  it('waits for a pending model change and returns the settled model', async () => {
    const entry = makeEntry();
    let resolveQueue!: () => void;
    entry.modelChangeQueue = new Promise<void>((resolve) => {
      resolveQueue = resolve;
    });
    const readContext = vi.fn(async () => {
      expect(entry.currentModelId).toBe('model-b');
      return status('model-b');
    });
    const invalidateContext = vi.fn();
    const pending = readConfirmedSessionContextStatus('s1', {
      getEntry: () => entry,
      readContext,
      invalidateContext,
    });
    await Promise.resolve();
    expect(readContext).not.toHaveBeenCalled();
    entry.currentModelId = 'model-b';
    entry.modelPublishGeneration = 1;
    resolveQueue();
    await expect(pending).resolves.toMatchObject({
      state: { models: { currentModelId: 'model-b' } },
    });
    expect(readContext).toHaveBeenCalledOnce();
    expect(invalidateContext).not.toHaveBeenCalled();
  });

  it('retries when the model changes during the status read', async () => {
    const entry = makeEntry();
    const readContext = vi
      .fn()
      .mockImplementationOnce(async () => {
        entry.currentModelId = 'model-b';
        entry.modelPublishGeneration = 1;
        return status('model-a');
      })
      .mockImplementationOnce(async () => status('model-b'));
    const invalidateContext = vi.fn();
    await expect(
      readConfirmedSessionContextStatus('s1', {
        getEntry: () => entry,
        readContext,
        invalidateContext,
      }),
    ).resolves.toMatchObject({
      state: { models: { currentModelId: 'model-b' } },
    });
    expect(readContext).toHaveBeenCalledTimes(2);
    expect(invalidateContext).toHaveBeenCalledOnce();
  });

  it('fails closed when the confirmed model never matches', async () => {
    const entry = makeEntry();
    const readContext = vi.fn(async () => status('model-b'));
    const invalidateContext = vi.fn();
    await expect(
      readConfirmedSessionContextStatus('s1', {
        getEntry: () => entry,
        readContext,
        invalidateContext,
      }),
    ).rejects.toThrow(/changed during delegation/);
    expect(readContext).toHaveBeenCalledTimes(5);
    expect(invalidateContext).toHaveBeenCalledTimes(5);
  });

  it('rejects a missing entry or unconfirmed model', async () => {
    await expect(
      readConfirmedSessionContextStatus('missing', {
        getEntry: () => undefined,
        readContext: vi.fn(),
        invalidateContext: vi.fn(),
      }),
    ).rejects.toThrow(/missing/);
    const entry = makeEntry();
    entry.currentModelId = undefined;
    await expect(
      readConfirmedSessionContextStatus('s1', {
        getEntry: () => entry,
        readContext: vi.fn(),
        invalidateContext: vi.fn(),
      }),
    ).rejects.toThrow(/Cannot confirm/);
  });
});

describe('modelIdFromConfigOptionResponse', () => {
  it('returns only a non-empty model current value', () => {
    expect(
      modelIdFromConfigOptionResponse({
        configOptions: [
          { id: 'reasoning_effort', currentValue: 'high' },
          { id: 'model', currentValue: 'model-b' },
        ],
      }),
    ).toBe('model-b');
    expect(
      modelIdFromConfigOptionResponse({
        configOptions: [{ id: 'model', currentValue: '' }],
      }),
    ).toBeUndefined();
    expect(modelIdFromConfigOptionResponse({})).toBeUndefined();
  });
});
