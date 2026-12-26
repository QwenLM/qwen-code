/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  mockConfig,
  mockSettings,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

setupSessionTests();

describe('Session.reloadModelProvidersFromDisk auxiliary model sync', () => {
  it('syncs fastModel and compactionModel (set and cleared) onto live Config', async () => {
    const reloadSpy = vi
      .spyOn(mockSettings, 'reloadScopesFromDiskAtomically')
      .mockReturnValue(true);

    (mockSettings as { merged: Record<string, unknown> }).merged = {
      fastModel: 'openai:qwen3-coder-flash\0https://models.example/v1',
      compactionModel: 'openai:qwen-plus',
      visionModel: 'openai:qwen-vl',
      imageModel: '',
      modelProviders: {},
    };

    await session.reloadModelProvidersFromDisk();

    expect(reloadSpy).toHaveBeenCalledOnce();
    expect(mockConfig.setFastModel).toHaveBeenCalledWith(
      'openai:qwen3-coder-flash\0https://models.example/v1',
    );
    expect(mockConfig.setCompactionModel).toHaveBeenCalledWith(
      'openai:qwen-plus',
    );
    expect(mockConfig.setVisionModel).toHaveBeenCalledWith('openai:qwen-vl');

    vi.mocked(mockConfig.setFastModel).mockClear();
    vi.mocked(mockConfig.setCompactionModel).mockClear();
    vi.mocked(mockConfig.setVisionModel).mockClear();

    (mockSettings as { merged: Record<string, unknown> }).merged = {
      fastModel: undefined,
      compactionModel: undefined,
      visionModel: undefined,
      imageModel: '',
      modelProviders: {},
    };

    await session.reloadModelProvidersFromDisk();

    expect(mockConfig.setFastModel).toHaveBeenCalledWith(undefined);
    expect(mockConfig.setCompactionModel).toHaveBeenCalledWith(undefined);
    expect(mockConfig.setVisionModel).toHaveBeenCalledWith(undefined);
  });

  it('still applies fastModel and compactionModel even if setImageModel rejects', async () => {
    vi.spyOn(mockSettings, 'reloadScopesFromDiskAtomically').mockReturnValue(
      true,
    );
    vi.mocked(mockConfig.setImageModel).mockRejectedValueOnce(
      new Error('image unavailable'),
    );
    (mockSettings as { merged: Record<string, unknown> }).merged = {
      fastModel: 'openai:qwen-turbo',
      compactionModel: 'openai:qwen-plus',
      imageModel: 'openai:broken-image',
      modelProviders: {},
    };

    await expect(session.reloadModelProvidersFromDisk()).rejects.toThrow(
      'image unavailable',
    );
    expect(mockConfig.setFastModel).toHaveBeenCalledWith('openai:qwen-turbo');
    expect(mockConfig.setCompactionModel).toHaveBeenCalledWith(
      'openai:qwen-plus',
    );
  });
});
