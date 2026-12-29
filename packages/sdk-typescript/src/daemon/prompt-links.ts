/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonPromptLinkActorKind = 'oauth' | 'local' | 'bearer';

export interface DaemonPromptLinkActor {
  readonly kind: DaemonPromptLinkActorKind;
  readonly subject?: string;
  readonly providerId?: string;
  readonly displayName?: string;
}

export type DaemonPromptLinkStatus =
  | 'active'
  | 'exhausted'
  | 'revoked'
  | 'expired';

export type DaemonPromptLinkUsageStage =
  | 'unused'
  | 'opened'
  | 'applied'
  | 'dismissed'
  | 'sent';

export type DaemonPromptLinkEventKind =
  | 'opened'
  | 'applied'
  | 'dismissed'
  | 'sent';

export interface DaemonPromptLinkEvent {
  readonly kind: DaemonPromptLinkEventKind;
  readonly at: number;
  readonly actor: DaemonPromptLinkActor;
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly workspaceCwd?: string;
  readonly promptId?: string;
  readonly edited?: boolean;
}

export interface DaemonPromptLinkRecord {
  readonly id: string;
  readonly text: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly maxUses?: number;
  readonly revokedAt?: number;
  readonly createdBy: DaemonPromptLinkActor;
  readonly status: DaemonPromptLinkStatus;
  readonly usageStage: DaemonPromptLinkUsageStage;
  readonly openCount: number;
  readonly applyCount: number;
  readonly dismissCount: number;
  readonly sentCount: number;
  readonly lastEventAt?: number;
  readonly events: readonly DaemonPromptLinkEvent[];
}

export interface DaemonPromptLinkRecipientView {
  readonly id: string;
  readonly text: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly maxUses?: number;
  readonly sentCount: number;
  readonly createdBy: DaemonPromptLinkActor;
}

export interface DaemonPromptLinksListResponse {
  readonly links: readonly DaemonPromptLinkRecord[];
  readonly currentActor: DaemonPromptLinkActor;
}

export interface DaemonCreatePromptLinkRequest {
  readonly text: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly expiresInMs?: number | null;
  readonly maxUses?: number | null;
}

export interface DaemonPromptLinkEventRequest {
  readonly kind: 'opened' | 'applied' | 'dismissed';
  readonly sessionId?: string;
  readonly workspaceId?: string;
}

export interface DaemonPromptLinksClient {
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

export type PromptLinkJsonRequester = <T>(
  path: string,
  label: string,
  opts?: {
    method?: string;
    body?: unknown;
    mode?: 'rest';
    signal?: AbortSignal;
  },
) => Promise<T>;

export function createDaemonPromptLinksClient(
  request: PromptLinkJsonRequester,
): DaemonPromptLinksClient {
  return {
    list: (signal) =>
      request<DaemonPromptLinksListResponse>(
        '/prompt-links',
        'GET /prompt-links',
        { mode: 'rest', signal },
      ),
    create: (body, signal) =>
      request<{ link: DaemonPromptLinkRecord }>(
        '/prompt-links',
        'POST /prompt-links',
        { method: 'POST', body, mode: 'rest', signal },
      ),
    get: (id, signal) =>
      request<{ link: DaemonPromptLinkRecipientView }>(
        `/prompt-links/${encodeURIComponent(id)}`,
        'GET /prompt-links/:id',
        { mode: 'rest', signal },
      ),
    recordEvent: (id, body, signal) =>
      request<{ recorded: true }>(
        `/prompt-links/${encodeURIComponent(id)}/events`,
        'POST /prompt-links/:id/events',
        { method: 'POST', body, mode: 'rest', signal },
      ),
    revoke: (id, signal) =>
      request<{ link: DaemonPromptLinkRecord }>(
        `/prompt-links/${encodeURIComponent(id)}/revoke`,
        'POST /prompt-links/:id/revoke',
        { method: 'POST', body: {}, mode: 'rest', signal },
      ),
    remove: (id, signal) =>
      request<{ deleted: true }>(
        `/prompt-links/${encodeURIComponent(id)}`,
        'DELETE /prompt-links/:id',
        { method: 'DELETE', mode: 'rest', signal },
      ),
  };
}
