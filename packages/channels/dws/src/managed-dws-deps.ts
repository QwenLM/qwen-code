/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import { DwsClient, type DwsClientLike } from './dws-client.js';
import {
  DWS_MAX_IM_DELIVERY_CONTENT_CHARS,
  createDwsSendFailure,
  deriveDwsChunkIdempotencyKey,
  hasDwsControlCharacters,
  isDefinitiveDwsSendFailure,
  splitDwsImText,
} from './dws-protocol.js';
import type {
  DwsReplyContext,
  DwsSettings,
  ManagedDwsAdapterDeps,
  ManagedDwsClient,
} from './managed-dws-adapter.js';

/**
 * Production outbound sender for the managed DWS adapter: validates target and
 * non-blank text before chunk 0, splits over-long replies without breaking
 * UTF-16 surrogate pairs, and passes per-chunk idempotency keys to
 * `DwsClient.sendImMessage`.
 *
 * Failure classification is strictly conservative:
 * - Only pre-send client validation failures before chunk 0 set
 *   `definitive: true`.
 * - Any `DwsCommandError` (including `not_sent` spawn/auth/env faults) or
 *   runtime failure stays `definitive: false` (`unknown`).
 * - Any failure on `chunkIndex > 0` is downgraded to `definitive: false`
 *   (`unknown`) because earlier chunks were already delivered.
 */
export function createManagedDwsSender(
  client: Pick<DwsClientLike, 'sendImMessage'>,
): (
  target: DwsReplyContext,
  text: string,
  idempotencyKey: string,
  signal?: AbortSignal,
) => Promise<void> {
  return async (
    target: DwsReplyContext,
    text: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const senderId = target.senderId?.trim() ?? '';
    if (!senderId || hasDwsControlCharacters(senderId)) {
      throw createDwsSendFailure('DWS target senderId is invalid.', true);
    }
    if (!text.trim()) {
      throw createDwsSendFailure('DWS outbound text must not be blank.', true);
    }
    const baseKey = idempotencyKey.trim();
    if (!baseKey || hasDwsControlCharacters(baseKey)) {
      throw createDwsSendFailure('DWS idempotencyKey is invalid.', true);
    }

    const chunks = splitDwsImText(text, DWS_MAX_IM_DELIVERY_CONTENT_CHARS);
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      if (signal?.aborted) {
        throw createDwsSendFailure(
          chunkIndex > 0
            ? 'DWS send aborted after partial delivery.'
            : 'DWS send aborted before dispatch.',
          false,
        );
      }
      const chunk = chunks[chunkIndex]!;
      const chunkKey =
        chunks.length === 1
          ? baseKey
          : deriveDwsChunkIdempotencyKey(baseKey, chunkIndex);
      try {
        await client.sendImMessage(
          { kind: 'direct', openDingTalkId: senderId },
          chunk,
          chunkKey,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (chunkIndex > 0) {
          throw createDwsSendFailure(message, false);
        }
        if (isDefinitiveDwsSendFailure(error)) {
          throw error;
        }
        throw createDwsSendFailure(message, false);
      }
    }
  };
}

export function createManagedDwsDeps(
  initialSettings?: Pick<DwsSettings, 'executable' | 'profile'>,
): ManagedDwsAdapterDeps {
  let activeClient: DwsClientLike | undefined = initialSettings
    ? new DwsClient({
        executable: initialSettings.executable,
        profile: initialSettings.profile,
      })
    : undefined;
  let activeSender:
    | ((
        target: DwsReplyContext,
        text: string,
        idempotencyKey: string,
        signal?: AbortSignal,
      ) => Promise<void>)
    | undefined = activeClient
    ? createManagedDwsSender(activeClient)
    : undefined;

  return {
    createClient: (settings: DwsSettings): ManagedDwsClient => {
      if (!activeClient) {
        activeClient = new DwsClient({
          executable: settings.executable,
          profile: settings.profile,
        });
        activeSender = createManagedDwsSender(activeClient);
      }
      return activeClient;
    },
    sendMessage: async (target, text, idempotencyKey, signal) => {
      if (!activeSender) {
        throw createDwsSendFailure('DWS sender is not initialized.', false);
      }
      await activeSender(target, text, idempotencyKey, signal);
    },
    lock: (directory, onCompromised) =>
      acquireManagedChannelLock(directory, onCompromised),
  };
}
