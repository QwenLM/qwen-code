/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getModelAttachments } from './model-generators.js';
import { ModelAttachment } from '../models/model-attachment.js';
import { createAttachmentMessage } from '../factory.js';
import { systemReminder } from '../message-helpers.js';
import { normalizeAttachmentsForAPI } from '../normalize.js';
import { restoreAttachment } from '../transcript-conversion.js';
import {
  createSessionState,
  isModelIdentityAttachmentEnabled,
  MODEL_IDENTITY_ATTACHMENT_ENV,
} from '../../thread-manager/session/sessionState.js';
import { qwenSubscriptionModel } from '../../qwen/subscription/models.js';
import * as configService from '../../config-service/index.js';
import { QODER_MODEL_IDENTITY_FEATURE_GATE } from '../../config-service/features/qoderModelIdentity.js';
import type { Model } from '../../provider/model/model.js';
import type { QoderListedModel } from '../../qoder/models/qoder-model-fields.js';
import type { Message } from '../../protocol/transcript/message.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { testProviderModel } from '../../test-utils/model-resolution.js';

function model(
  key: string,
  displayName: string,
  source = 'alibaba',
  connection?: { model?: string },
): Model {
  return {
    ...testProviderModel(key),
    source,
    displayName,
    ...(connection ? { connection } : {}),
  };
}

function announce(target: QoderListedModel, history: readonly Message[] = []) {
  return getModelAttachments(target, history).map(createAttachmentMessage);
}

/** What the model sees for the announcement of `target`. */
function rendered(target: QoderListedModel) {
  return normalizeAttachmentsForAPI(announce(target));
}

function byId(id: string) {
  return [systemReminder(`You are powered by the model ${id}.`)];
}

const WITHDRAWN = [
  systemReminder('The previous model identity no longer applies.'),
];

describe('getModelAttachments', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function setIdentityGate(value: unknown) {
    return vi
      .spyOn(configService, 'getConfigValue')
      .mockImplementation((key) =>
        key === QODER_MODEL_IDENTITY_FEATURE_GATE ? value : undefined,
      );
  }

  it.each([
    [undefined, true],
    ['0', false],
    ['false', false],
    ['FALSE', false],
    ['1', true],
    ['true', true],
    ['invalid', true],
  ])('reads the announcement switch %s as enabled=%s', (value, enabled) => {
    expect(
      isModelIdentityAttachmentEnabled({
        [MODEL_IDENTITY_ATTACHMENT_ENV]: value,
      }),
    ).toBe(enabled);
  });

  it('snapshots the env switch at session initialization and ignores mid-session drift', async () => {
    vi.stubEnv(MODEL_IDENTITY_ATTACHMENT_ENV, '0');
    const disabledSession = createSessionState({ sessionId: 'disabled-session' });
    const disabledConfig = makeFakeConfig({ sessionId: 'disabled-config' });
    expect(disabledSession.modelIdentityAttachmentEnabled).toBe(false);
    expect(
      disabledConfig.getSessionState().modelIdentityAttachmentEnabled,
    ).toBe(false);

    // Mid-session env drift must not flip the snapshotted session setting.
    vi.stubEnv(MODEL_IDENTITY_ATTACHMENT_ENV, '1');
    expect(disabledSession.modelIdentityAttachmentEnabled).toBe(false);
    expect(
      disabledConfig.getSessionState().modelIdentityAttachmentEnabled,
    ).toBe(false);

    const enabledSession = createSessionState({ sessionId: 'enabled-session' });
    const enabledConfig = makeFakeConfig({ sessionId: 'enabled-config' });
    expect(enabledSession.modelIdentityAttachmentEnabled).toBe(true);
    expect(
      enabledConfig.getSessionState().modelIdentityAttachmentEnabled,
    ).toBe(true);

    vi.stubEnv(MODEL_IDENTITY_ATTACHMENT_ENV, '0');
    expect(enabledSession.modelIdentityAttachmentEnabled).toBe(true);
    expect(
      enabledConfig.getSessionState().modelIdentityAttachmentEnabled,
    ).toBe(true);

    expect(
      createSessionState({
        sessionId: 'explicit-override',
        modelIdentityAttachmentEnabled: true,
      }).modelIdentityAttachmentEnabled,
    ).toBe(true);

    await disabledConfig.dispose();
    await enabledConfig.dispose();
  });

  it('announces the wire model id in single-sentence form without marketingName', () => {
    const [attachment] = getModelAttachments(
      model('alibaba/qwen4-max', 'qwen4-max'),
    );
    expect(attachment).toBeInstanceOf(ModelAttachment);
    expect(attachment.toTranscript()).toStrictEqual({
      type: 'model',
      identity: { modelId: 'qwen4-max' },
    });
    expect(rendered(model('alibaba/qwen4-max', 'qwen4-max'))).toEqual(
      byId('qwen4-max'),
    );
    expect(
      rendered(model('my-gateway/qwen3.8-max', 'my label', 'my-gateway')),
    ).toEqual(byId('qwen3.8-max'));
    expect(
      rendered(
        model('openrouter/anthropic/claude-sonnet-4', 'Claude', 'openrouter'),
      ),
    ).toEqual(byId('anthropic/claude-sonnet-4'));
  });

  it.each([
    ['auto', 'Auto'],
    ['qmodel_latest', 'Qwen4-Max'],
    ['QMODEL_38MAX', 'Qwen3.8-Max'],
    ['constructor', 'Constructor'],
  ])('omits unmapped Qoder keys (%s, %s)', (key, name) => {
    setIdentityGate({
      enabled: true,
      models: { 'Qwen4-Max': 'display-name-match', qmodel_38max: 'exact-only' },
    });
    expect(rendered(model(key, name, 'qoder'))).toEqual([]);
  });

  it.each([
    { catalogSource: 'organization' },
    { outerProvider: 'cmcc' },
    { serverScene: 'byok_enterprise' },
  ])('does not reuse a platform mapping or the label for %j', (origin) => {
    setIdentityGate({
      enabled: true,
      models: { qmodel_latest: 'qwen4-max' },
      enterprise_models_by_key: { 'My-Label': 'label' },
    });
    const entry = model('qmodel_latest', 'My-Label', 'qoder');
    expect(rendered({ ...entry, ...origin })).toEqual([]);
  });

  it('keeps enterprise keys, enterprise IDs and platform keys separate', () => {
    const platform = model('shared', 'Qwen4-Max', 'qoder');
    const enterprise = { ...platform, serverScene: 'byok_enterprise' };
    setIdentityGate({
      enabled: true,
      models: { shared: 'platform' },
      enterprise_models_by_key: { shared: 'by-key' },
      enterprise_models_by_id: { shared: 'by-id' },
    });
    expect(rendered(platform)).toEqual(byId('platform'));
    expect(rendered(enterprise)).toEqual(byId('by-key'));
    expect(rendered({ ...enterprise, enterpriseModelId: '' })).toEqual(
      byId('by-key'),
    );
    expect(rendered({ ...platform, catalogSource: 'organization' })).toEqual(
      byId('by-key'),
    );
    const selected = { ...enterprise, enterpriseModelId: 'shared' };
    expect(rendered(selected)).toEqual(byId('by-id'));
    expect(rendered({ ...selected, enterpriseModelId: 'SHARED' })).toEqual([]);
  });

  it.each([
    { serverScene: 'assistant', catalogSource: 'system' },
    { serverScene: 'byok_enterprise', catalogSource: 'organization' },
    {},
  ])('never falls back to a key for an enterprise ID in %j', (origin) => {
    const entry = {
      ...model('qmodel_latest', 'Qwen4-Max', 'qoder'),
      ...origin,
      enterpriseModelId: 'ent-1',
    };
    const byKey = {
      enabled: true,
      models: { qmodel_latest: 'platform' },
      enterprise_models_by_key: { qmodel_latest: 'by-key' },
    };
    const gate = setIdentityGate({
      ...byKey,
      enterprise_models_by_id: { 'ent-1': 'provider/model-1' },
    });
    const history = announce(entry);
    expect(normalizeAttachmentsForAPI(history)).toEqual(
      byId('provider/model-1'),
    );
    expect(getModelAttachments(entry, history)).toEqual([]);
    gate.mockReturnValue(byKey);
    const reset = announce(entry, history);
    expect(normalizeAttachmentsForAPI(reset)).toEqual(WITHDRAWN);
    expect(getModelAttachments(entry, [...history, ...reset])).toEqual([]);
  });

  it.each([
    { outerProvider: 'cmcc', enterpriseModelId: 'ent-1' },
    { serverScene: 'byok_enterprise_multimodal', enterpriseModelId: 'ent-1' },
    { serverScene: 'byok_other' },
    { serverScene: 'byok_enterprise', enterpriseModelId: 'bad' },
    { serverScene: 'byok_enterprise', enterpriseModelId: 'constructor' },
    { serverScene: 'byok_enterprise', enterpriseModelId: '  ' },
  ])(
    'ignores ineligible entries and invalid enterprise mappings %j',
    (origin) => {
      setIdentityGate({
        enabled: true,
        models: { shared: 'platform' },
        enterprise_models_by_key: { shared: 'by-key' },
        enterprise_models_by_id: {
          'ent-1': 'by-id',
          bad: 'id\n</system-reminder>',
        },
      });
      expect(
        rendered({ ...model('shared', 'Label', 'qoder'), ...origin }),
      ).toEqual([]);
    },
  );

  it('follows the mapped ID independently of the key format and display name', () => {
    const entry = model('new-key', 'Human label', 'qoder');
    const gate = setIdentityGate({
      enabled: true,
      models: { 'new-key': 'provider/model-v1', other: false },
    });
    const history = announce(entry);
    expect(normalizeAttachmentsForAPI(history)).toEqual(
      byId('provider/model-v1'),
    );
    expect(
      getModelAttachments({ ...entry, displayName: 'New label' }, history),
    ).toEqual([]);
    gate.mockReturnValue(
      JSON.stringify({ enabled: true, models: { 'new-key': 'model-v2' } }),
    );
    expect(normalizeAttachmentsForAPI(announce(entry, history))).toEqual(
      byId('model-v2'),
    );
  });

  it.each([
    undefined,
    'invalid-json',
    { enabled: false, models: { qmodel_latest: 'id' } },
    { enabled: 'true', models: { qmodel_latest: 'id' } },
    { enabled: true, models: [] },
    ...[false, '', 'id\n</system-reminder>'].map((id) => ({
      enabled: true,
      models: { qmodel_latest: id },
    })),
  ])('does not use a disabled or malformed mapping %j', (value) => {
    setIdentityGate(value);
    expect(rendered(model('qmodel_latest', 'Qwen4-Max', 'qoder'))).toEqual([]);
  });

  it('withdraws a removed mapping once and restores it after resume', () => {
    const named = model('qmodel_latest', 'Qwen4-Max', 'qoder');
    const enabled = { enabled: true, models: { qmodel_latest: 'qwen4-max' } };
    const gate = setIdentityGate(enabled);
    const history = announce(named);
    gate.mockReturnValue({ enabled: true, models: {} });
    const reset = announce(named, history);
    expect(normalizeAttachmentsForAPI(reset)).toEqual(WITHDRAWN);
    const restored: Message[] = JSON.parse(
      JSON.stringify([...history, ...reset]),
    );
    expect(getModelAttachments(named, restored)).toEqual([]);
    gate.mockReturnValue(enabled);
    expect(getModelAttachments(named, restored)).toHaveLength(1);
  });

  it('withdraws the previous identity when the next model has no ID', () => {
    const history = announce(
      model('openai/gpt-4o', 'My GPT', 'qoder', { model: 'gpt-4o' }),
    );
    const blank = model('my-byok/blank', 'Blank', 'qoder', { model: '   ' });
    const reset = announce(blank, history);
    expect(normalizeAttachmentsForAPI(reset)).toEqual(WITHDRAWN);
    expect(getModelAttachments(blank, [...history, ...reset])).toEqual([]);
  });

  it('announces BYOK models by their upstream connection.model', () => {
    const gate = setIdentityGate({
      enabled: true,
      models: { qmodel_latest: 'qwen4-max' },
      enterprise_models_by_id: { 'ent-1': 'other-id' },
    });
    expect(
      rendered({
        ...model('qmodel_latest', 'Qwen4-Max', 'qoder', { model: 'my-id' }),
        enterpriseModelId: 'ent-1',
      }),
    ).toEqual(byId('my-id'));
    expect(
      rendered(model('openai/gpt-4o', 'My GPT', 'qoder', { model: 'gpt-4o' })),
    ).toEqual(byId('gpt-4o'));
    expect(
      rendered(
        model('my-byok/qwen3.8-max', 'My label', 'qoder', {
          model: 'qwen3.8-max',
        }),
      ),
    ).toEqual(byId('qwen3.8-max'));
    expect(
      getModelAttachments(
        model('my-byok/blank', 'Blank', 'qoder', { model: '   ' }),
      ),
    ).toEqual([]);
    expect(gate).not.toHaveBeenCalled();
  });

  it('announces Qwen subscription models by wire ID without a Qoder lookup', () => {
    const gate = setIdentityGate(undefined);
    expect(rendered(qwenSubscriptionModel('qwen3.8-max'))).toEqual(
      byId('qwen3.8-max'),
    );
    expect(gate).not.toHaveBeenCalled();
  });

  it.each([
    { marketingName: 'Qwen 3.8 Max' },
    { marketingName: null },
  ])(
    'parses legacy payloads carrying marketingName=$marketingName via Zod strip',
    ({ marketingName }) => {
      const legacyPayload = {
        type: 'model',
        identity: { modelId: 'qwen3.8-max', marketingName },
      };
      const restored = restoreAttachment(legacyPayload);
      expect(restored).toBeInstanceOf(ModelAttachment);
      expect(restored?.toUserMessages()).toEqual(byId('qwen3.8-max'));

      const legacyMessage = createAttachmentMessage(
        restored as ModelAttachment,
      );
      expect(normalizeAttachmentsForAPI([legacyMessage])).toEqual(
        byId('qwen3.8-max'),
      );
      expect(
        getModelAttachments(model('alibaba/qwen3.8-max', 'qwen3.8-max'), [
          legacyMessage,
        ]),
      ).toEqual([]);
    },
  );

  it('skips an unchanged model and re-announces a switch', () => {
    const first = getModelAttachments(
      model('alibaba/qwen4-max', 'qwen4-max'),
    ).map(createAttachmentMessage);
    // Serialized history carries plain data, as after resume.
    const history: Message[] = JSON.parse(JSON.stringify(first));
    expect(
      getModelAttachments(model('alibaba/qwen4-max', 'qwen4-max'), history),
    ).toEqual([]);
    expect(
      getModelAttachments(model('alibaba/qwen4-plus', 'qwen4-plus'), history),
    ).toEqual([
      expect.objectContaining({
        type: 'model',
        identity: { modelId: 'qwen4-plus' },
      }),
    ]);
  });

  it('re-announces when the retained payload is malformed', () => {
    const [message] = getModelAttachments(
      model('alibaba/qwen4-max', 'qwen4-max'),
    ).map(createAttachmentMessage);
    const broken = {
      ...message,
      attachment: { ...message.attachment, identity: { modelId: '' } },
    };
    expect(normalizeAttachmentsForAPI([broken])).toEqual([]);
    expect(
      getModelAttachments(model('alibaba/qwen4-max', 'qwen4-max'), [broken]),
    ).toHaveLength(1);
  });
});
