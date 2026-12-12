/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType, type AvailableModel } from '@qwen-code/qwen-code-core';
import {
  isBatchVoiceTransport,
  isSelectableVoiceModel,
  isTranscribableVoiceModel,
  resolveVoiceModelTransport,
  type VoiceTransport,
} from './voice-model.js';

function model(overrides: Partial<AvailableModel>): AvailableModel {
  return {
    id: 'qwen3-asr-flash',
    label: 'Qwen ASR',
    authType: AuthType.USE_OPENAI,
    baseUrl: 'https://dashscope.example/v1',
    ...overrides,
  } as AvailableModel;
}

describe('voice model guards', () => {
  it('isTranscribableVoiceModel accepts any OpenAI model with a baseUrl (transport-agnostic)', () => {
    expect(isTranscribableVoiceModel(model({}))).toBe(true);
    // Custom ids resolve at the config layer; transport is enforced separately.
    expect(isTranscribableVoiceModel(model({ id: 'custom:asr' }))).toBe(true);
  });

  it('isTranscribableVoiceModel rejects runtime models and empty baseUrls', () => {
    expect(isTranscribableVoiceModel(model({ isRuntimeModel: true }))).toBe(
      false,
    );
    expect(isTranscribableVoiceModel(model({ baseUrl: '' }))).toBe(false);
    expect(isTranscribableVoiceModel(model({ imageOnly: true }))).toBe(false);
  });

  it('isSelectableVoiceModel accepts ids with a real ASR transport', () => {
    expect(isSelectableVoiceModel(model({}))).toBe(true);
    expect(
      isSelectableVoiceModel(model({ id: 'qwen3-asr-flash-realtime' })),
    ).toBe(true);
    expect(
      isSelectableVoiceModel(model({ id: 'qwen-audio-3.0-asr-flash' })),
    ).toBe(true);
  });

  it('isSelectableVoiceModel rejects ids with no ASR transport', () => {
    // The core D fix: a chat/non-ASR id can no longer be persisted as voice.
    expect(isSelectableVoiceModel(model({ id: 'gpt-4o' }))).toBe(false);
    expect(isSelectableVoiceModel(model({ id: 'custom:asr' }))).toBe(false);
    expect(
      isSelectableVoiceModel(model({ id: 'qwen3-asr-flash-filetrans' })),
    ).toBe(false);
    expect(
      isSelectableVoiceModel(
        model({ id: 'qwen-audio-3.0-asr-flash-streaming' }),
      ),
    ).toBe(false);
  });

  it('keeps every subscription voice model, qwen-audio included, on chat transport', () => {
    const subscription = (id: string): AvailableModel =>
      model({
        id,
        authType: AuthType.QWEN_SUBSCRIPTION,
        baseUrl: 'https://gateway.example/v1',
        subscriptionScenes: ['voice'],
      });
    // docs/design/subscription-image-asr.md:57-63: the gateway adapts the
    // upstream formats of both advertised ASR families over chat/completions.
    expect(
      resolveVoiceModelTransport(subscription('qwen-audio-3.0-asr-flash')),
    ).toBe('qwen-asr-chat');
    expect(
      isSelectableVoiceModel(
        subscription('qwen-audio-3.0-asr-flash-2026-06-15'),
      ),
    ).toBe(true);
    expect(resolveVoiceModelTransport(subscription('qwen3-asr-flash'))).toBe(
      'qwen-asr-chat',
    );
    expect(isSelectableVoiceModel(subscription('qwen3-asr-flash'))).toBe(true);
    expect(
      resolveVoiceModelTransport(
        model({
          id: 'qwen-audio-3.0-asr-flash',
          authType: AuthType.QWEN_SUBSCRIPTION,
          baseUrl: 'https://gateway.example/v1',
          subscriptionScenes: undefined,
        }),
      ),
    ).toBe('unsupported');
  });

  const transportCases: Array<[VoiceTransport, boolean]> = [
    ['qwen-asr-chat', true],
    ['dashscope-multimodal-asr', true],
    ['qwen-asr-realtime', false],
    ['dashscope-task-realtime', false],
    ['unsupported', false],
  ];

  it.each(transportCases)(
    'isBatchVoiceTransport(%s) reports batch capability %s',
    (transport, expected) => {
      expect(isBatchVoiceTransport(transport)).toBe(expected);
    },
  );
});
