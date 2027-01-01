/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCreatePromptLinkRequest,
  DaemonPromptLinkActor,
  DaemonPromptLinkEventRequest,
  DaemonPromptLinkRecipientView,
  DaemonPromptLinkRecord,
  DaemonPromptLinksClient,
  DaemonPromptLinksListResponse,
} from '@qwen-code/sdk/daemon';

export type {
  DaemonCreatePromptLinkRequest,
  DaemonPromptLinkActor,
  DaemonPromptLinkEventRequest,
  DaemonPromptLinkRecipientView,
  DaemonPromptLinkRecord,
  DaemonPromptLinksClient,
  DaemonPromptLinksListResponse,
};

export interface PromptLinkTransport {
  list(signal?: AbortSignal): Promise<DaemonPromptLinksListResponse>;
  create(
    body: DaemonCreatePromptLinkRequest,
    signal?: AbortSignal,
  ): Promise<{ link: DaemonPromptLinkRecord }>;
  get(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ link: DaemonPromptLinkRecipientView }>;
  recordEvent(
    id: string,
    body: DaemonPromptLinkEventRequest,
    signal?: AbortSignal,
  ): Promise<{ recorded: true }>;
  revoke(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ link: DaemonPromptLinkRecord }>;
  remove(id: string, signal?: AbortSignal): Promise<{ deleted: true }>;
}

export function createDaemonPromptLinkTransport(
  client: { promptLinks?: () => DaemonPromptLinksClient } | undefined,
): PromptLinkTransport | undefined {
  if (!client || typeof client.promptLinks !== 'function') return undefined;
  return client.promptLinks();
}

export function formatPromptLinkActor(
  actor: DaemonPromptLinkActor,
  labels: { local: string; bearer: string },
): string {
  if (actor.kind === 'oauth') {
    return actor.displayName?.trim() || actor.subject || 'OAuth';
  }
  return actor.kind === 'bearer' ? labels.bearer : labels.local;
}
