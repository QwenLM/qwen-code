/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import { BaseAttachment } from './base-attachment.js';
import { systemReminder } from '../message-helpers.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import type {
  AttachmentMessage,
  Message,
} from '../../protocol/transcript/message.js';

const modelIdentitySchema = z.object({
  /** Upstream model ID for direct connections, configured ID for hosted models. */
  modelId: z.string().min(1),
});

export const modelAttachmentSchema = z.object({
  type: z.literal('model'),
  /** Null withdraws a previous announcement without naming a routing tier. */
  identity: modelIdentitySchema.nullable(),
});

export type ModelIdentity = z.infer<typeof modelIdentitySchema>;

export type ModelAttachmentMessage = AttachmentMessage & {
  attachment: ModelAttachment;
};

export function isModelAttachmentMessage(
  message: Message,
): message is ModelAttachmentMessage {
  return message.type === 'attachment' && message.attachment.type === 'model';
}

/** Tells the model which model serves the request, initially and on change. */
export class ModelAttachment extends BaseAttachment {
  readonly type = 'model' as const;
  declare identity: ModelIdentity | null;

  constructor(data: AttachmentData<ModelAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    // A malformed historical payload must not break request projection.
    // Legacy payloads with extra fields (such as marketingName) are stripped by Zod.
    const parsed = modelAttachmentSchema.safeParse(this);
    if (!parsed.success) return [];
    const { identity } = parsed.data;
    return [
      systemReminder(
        identity
          ? `You are powered by the model ${identity.modelId}.`
          : 'The previous model identity no longer applies.',
      ),
    ];
  }
}
