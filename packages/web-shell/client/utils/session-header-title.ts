/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  peekKnownSessionDisplayName,
  peekSessionCatalogDisplayName,
} from '../session-catalog/session-catalog-store';

export interface ResolveSessionDisplayNameInput {
  sessionId?: string;
  sessionContextKind?: 'workspace' | 'live' | 'standalone';
  connectionDisplayName?: string;
  sessionStatusDisplayName?: string;
  summaryDisplayName?: string;
  summarySessionId?: string;
  displayNameHint?: string;
  displayNameHintSessionId?: string;
  standaloneSidebarTitle?: string;
  catalogDisplayName?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim().length > 0 ? value : undefined;
}

export function resolveSessionDisplayName(
  input: ResolveSessionDisplayNameInput,
): string | undefined {
  const connectionName = nonEmpty(input.connectionDisplayName);
  const statusName = nonEmpty(input.sessionStatusDisplayName);
  const summaryName =
    input.sessionId && input.summarySessionId === input.sessionId
      ? nonEmpty(input.summaryDisplayName)
      : undefined;
  const matchedHint =
    input.sessionId && input.displayNameHintSessionId === input.sessionId
      ? nonEmpty(input.displayNameHint)
      : undefined;
  const catalogName = nonEmpty(input.catalogDisplayName);

  if (input.sessionContextKind === 'standalone') {
    return (
      statusName ??
      connectionName ??
      nonEmpty(input.standaloneSidebarTitle) ??
      matchedHint ??
      summaryName ??
      catalogName
    );
  }
  return (
    connectionName ?? statusName ?? summaryName ?? matchedHint ?? catalogName
  );
}

export type ChatHeaderTitleState =
  | { kind: 'title'; text: string }
  | { kind: 'loading' }
  | { kind: 'fallback'; text: string };

export interface ResolveChatHeaderTitleInput {
  sessionDisplayName?: string;
  isSwitchingOrLoading: boolean;
  hasMessages: boolean;
  newSessionLabel: string;
  untitledSessionLabel: string;
}

export function resolveChatHeaderTitle(
  input: ResolveChatHeaderTitleInput,
): ChatHeaderTitleState {
  const resolved = nonEmpty(input.sessionDisplayName);
  if (resolved) {
    return { kind: 'title', text: resolved };
  }
  if (input.isSwitchingOrLoading) {
    return { kind: 'loading' };
  }
  return {
    kind: 'fallback',
    text: input.hasMessages
      ? input.untitledSessionLabel
      : input.newSessionLabel,
  };
}

export interface ResolveAppSessionHeaderTitleInput {
  client: DaemonClient;
  connection: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: { kind: 'workspace' | 'live' | 'standalone' };
    displayName?: string;
    displayNameHint?: string;
    displayNameHintSessionId?: string;
    loadingTranscript?: boolean;
    status?: string;
    catchingUp?: boolean;
  };
  sessionStatusDisplayName?: string;
  currentSessionSummary?: { sessionId: string; displayName?: string };
  standaloneSidebarTitle?: {
    sessionId: string;
    displayName?: string;
    client: DaemonClient;
  };
  sidebarSwitchingSessionId: string | null;
  hasMessages: boolean;
  newSessionLabel: string;
  untitledSessionLabel: string;
  loadingLabel?: string;
}

export function resolveAppSessionHeaderTitle(
  input: ResolveAppSessionHeaderTitleInput,
): {
  sessionDisplayName: string | undefined;
  chatHeaderTitle: ChatHeaderTitleState;
  headerPrLabel: string;
} {
  const { connection, client } = input;
  const kind = connection.sessionContext?.kind;
  const standaloneSidebarTitle =
    kind === 'standalone' &&
    input.standaloneSidebarTitle?.client === client &&
    input.standaloneSidebarTitle.sessionId === connection.sessionId
      ? input.standaloneSidebarTitle.displayName
      : undefined;
  const catalogDisplayName =
    kind === 'standalone'
      ? peekKnownSessionDisplayName(client, connection.sessionId, undefined)
      : (peekSessionCatalogDisplayName(
          client,
          connection.sessionId,
          connection.workspaceCwd,
        ) ??
        (!connection.workspaceCwd
          ? peekKnownSessionDisplayName(client, connection.sessionId, undefined)
          : undefined));
  const sessionDisplayName = resolveSessionDisplayName({
    sessionId: connection.sessionId,
    sessionContextKind: kind,
    connectionDisplayName: connection.displayName,
    sessionStatusDisplayName: input.sessionStatusDisplayName,
    summaryDisplayName: input.currentSessionSummary?.displayName,
    summarySessionId: input.currentSessionSummary?.sessionId,
    displayNameHint: connection.displayNameHint,
    displayNameHintSessionId: connection.displayNameHintSessionId,
    standaloneSidebarTitle,
    catalogDisplayName,
  });
  const chatHeaderTitle = resolveChatHeaderTitle({
    sessionDisplayName,
    isSwitchingOrLoading: Boolean(
      connection.loadingTranscript ||
        connection.status === 'connecting' ||
        connection.catchingUp ||
        (input.sidebarSwitchingSessionId !== null &&
          input.sidebarSwitchingSessionId === connection.sessionId),
    ),
    hasMessages: input.hasMessages,
    newSessionLabel: input.newSessionLabel,
    untitledSessionLabel: input.untitledSessionLabel,
  });
  const headerPrLabel =
    chatHeaderTitle.kind === 'loading'
      ? (input.loadingLabel ?? input.newSessionLabel)
      : chatHeaderTitle.text;
  return { sessionDisplayName, chatHeaderTitle, headerPrLabel };
}
