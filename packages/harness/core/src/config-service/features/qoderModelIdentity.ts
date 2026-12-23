/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QoderListedModel } from '../../qoder/models/qoder-model-fields.js';
import { isRecord } from '../../utils/markdownUtils.js';
import { getConfigValue } from '../index.js';
import { parseObjectGateValue } from './gateParseUtils.js';

export const QODER_MODEL_IDENTITY_FEATURE_GATE = 'qoder_model_identity';

/** Only explicit mappings identify a hosted model in the request context. */
export function getQoderContextModelId(
  model: QoderListedModel,
): string | undefined {
  const { serverScene, catalogSource, enterpriseModelId, key } = model;
  const enterpriseScene = serverScene === 'byok_enterprise';
  if (
    model.outerProvider ||
    (!enterpriseScene && serverScene?.startsWith('byok_'))
  ) {
    return undefined;
  }

  // Even the assistant scene may carry an enterprise ID. Never fall back
  // to a shared key when that specific ID is missing from the snapshot.
  if (enterpriseModelId != null && enterpriseModelId !== '') {
    return lookup('enterprise_models_by_id', enterpriseModelId);
  }
  if (enterpriseScene || catalogSource === 'organization') {
    return lookup('enterprise_models_by_key', key);
  }
  // The qcode catalog has no catalogSource.
  return (catalogSource ?? 'system') === 'system'
    ? lookup('models', key)
    : undefined;
}

function lookup(
  table: 'models' | 'enterprise_models_by_id' | 'enterprise_models_by_key',
  key: string,
): string | undefined {
  if (typeof key !== 'string' || !key.trim()) return undefined;
  const gate = parseObjectGateValue(
    getConfigValue(QODER_MODEL_IDENTITY_FEATURE_GATE),
  );
  if (gate?.['enabled'] !== true) return undefined;
  const models = gate[table];
  if (!isRecord(models) || !Object.hasOwn(models, key)) return undefined;
  const id = models[key];
  // The ID is interpolated into a system reminder. Accept IDs, never prose.
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._:/-]*$/i.test(id)
    ? id
    : undefined;
}
