/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ModelAttachment,
  isModelAttachmentMessage,
  modelAttachmentSchema,
} from '../models/model-attachment.js';
import { getQoderContextModelId } from '../../config-service/features/qoderModelIdentity.js';
import type { Model } from '../../provider/model/model.js';
import {
  isCustomProviderModel,
  isQwenServerModel,
  type QoderListedModel,
} from '../../qoder/models/qoder-model-fields.js';
import { ModelWireUtils } from '../../provider/utils/modelWireUtils.js';
import type { Message } from '../../protocol/transcript/message.js';

function resolveModelId(model: QoderListedModel): string | undefined {
  if (isQwenServerModel(model)) return getQoderContextModelId(model);
  // The connection is read structurally, so a malformed id is not trusted.
  const raw: unknown = isCustomProviderModel(model)
    ? ModelWireUtils.modelId(model)
    : model.connection?.model;
  return typeof raw === 'string' ? raw.trim() || undefined : undefined;
}

export function getModelAttachments(
  model: Model,
  messages: readonly Message[] = [],
): ModelAttachment[] {
  const modelId = resolveModelId(model);
  // Resume, rewind, fork and compaction each have their own retained history.
  const previous = modelAttachmentSchema.safeParse(
    messages.findLast(isModelAttachmentMessage)?.attachment,
  ).data?.identity;
  if (previous?.modelId === modelId) return [];
  // Without a known ID, withdraw the previous announcement instead.
  return [
    new ModelAttachment({
      type: 'model',
      identity: modelId ? { modelId } : null,
    }),
  ];
}
