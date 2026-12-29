/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useState, type ReactNode } from 'react';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { ArrowLeftIcon, MessageSquareIcon } from 'lucide-react';
import type { DaemonChannelEvent } from '@qwen-code/sdk/daemon';
import { useDaemonAvailability } from '../../daemon/availability-context';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

interface ChannelSessionLink {
  channel: string;
  channelCwd: string;
  sessionId: string;
  owner: string;
}

export function useChannelSessionNavigation(client: object) {
  const [host, setHost] = useState({ client, key: 0 });
  const [link, setLink] = useState<ChannelSessionLink>();
  const [logs, setLogs] = useState<ChannelSessionLink>();
  if (host.client !== client) {
    setHost({ client, key: host.key + 1 });
    setLink(undefined);
    setLogs(undefined);
  }
  return {
    hubKey: host.key,
    channelLink: link,
    setChannelLink: setLink,
    channelLogs: logs,
    setChannelLogs: setLogs,
  };
}

export const ChannelSessionNavigation = createContext<{
  workspaces: readonly string[];
  open: (link: ChannelSessionLink) => void;
} | null>(null);

function registeredCwds(
  capabilities: ReturnType<typeof useWorkspace>['capabilities'],
  allowed: readonly string[],
) {
  return (capabilities?.workspaces ?? [])
    .filter(
      ({ cwd, trusted, kind }) =>
        trusted && kind !== 'live' && allowed.includes(cwd),
    )
    .map(({ cwd }) => cwd);
}

export function ChannelSessionProvider({
  workspaces,
  openSession,
  remember,
  children,
}: {
  workspaces: readonly string[];
  openSession: (
    id: string,
    cwd: string,
    context: { kind: 'workspace'; cwd: string },
  ) => void;
  remember: (link: ChannelSessionLink) => void;
  children: ReactNode;
}) {
  const { capabilities } = useWorkspace();
  return (
    <ChannelSessionNavigation.Provider
      value={{
        workspaces: registeredCwds(capabilities, workspaces),
        open: (link) => {
          openSession(link.sessionId, link.owner, {
            kind: 'workspace',
            cwd: link.owner,
          });
          remember(link);
        },
      }}
    >
      {children}
    </ChannelSessionNavigation.Provider>
  );
}

export function ChannelSessionButton({
  workspaceCwd,
  loading,
  ...props
}: { workspaceCwd?: string; loading?: boolean } & (
  | { channel: string; events: readonly DaemonChannelEvent[] }
  | { event: DaemonChannelEvent; className: string }
)) {
  const navigation = useContext(ChannelSessionNavigation);
  const { t } = useI18n();
  if (
    useDaemonAvailability() !== 'available' ||
    !navigation ||
    !workspaceCwd ||
    !navigation.workspaces.includes(workspaceCwd)
  )
    return null;
  let event: DaemonChannelEvent | undefined;
  if ('event' in props) event = props.event;
  else {
    let latest = -Infinity;
    for (const row of props.events) {
      if (
        row.channel !== props.channel ||
        !row.sessionId ||
        !row.sessionWorkspaceCwd ||
        !(
          (row.type === 'inbound' && row.outcome === 'accepted') ||
          (row.type === 'outbound' && row.outcome === 'posted')
        )
      )
        continue;
      const at = Date.parse(row.at);
      if (at > latest) {
        latest = at;
        event = row;
      }
    }
  }
  if (!event) return null;
  const { channel, sessionId, sessionWorkspaceCwd: owner } = event;
  if (
    !channel?.trim() ||
    channel === '__all__' ||
    !sessionId?.trim() ||
    sessionId.trim() !== sessionId ||
    !owner ||
    !navigation.workspaces.includes(owner)
  )
    return null;
  const label =
    'event' in props
      ? t('channelEvents.openSession')
      : `${t('channels.session.recent')}: ${channel}`;
  return (
    <Button
      variant="ghost"
      size={'event' in props ? 'icon' : 'sm'}
      className={'event' in props ? props.className : undefined}
      aria-disabled={loading}
      aria-label={label}
      title={label}
      onClick={() => {
        if (!loading)
          navigation.open({
            channel,
            channelCwd: workspaceCwd,
            sessionId,
            owner,
          });
      }}
    >
      <MessageSquareIcon />
      {'events' in props && t('channels.session.recent')}
    </Button>
  );
}

export function ChannelLogsButton({
  link,
  workspaces,
  inset,
  onOpen,
}: {
  link: ChannelSessionLink;
  workspaces: readonly string[];
  inset: boolean;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const connection = useConnection();
  const { capabilities } = useWorkspace();
  const registered = registeredCwds(capabilities, workspaces);
  if (
    !capabilities?.features.includes('channel_management') ||
    connection.status !== 'connected' ||
    connection.missingSession ||
    connection.loadingTranscript ||
    connection.sessionContext?.kind !== 'workspace' ||
    connection.sessionContext.cwd !== link.owner ||
    connection.workspaceCwd !== link.owner ||
    connection.sessionId !== link.sessionId ||
    !registered.includes(link.owner) ||
    !registered.includes(link.channelCwd)
  )
    return null;
  const label = `${t('channels.session.logs')}: ${link.channel} · ${link.channelCwd}`;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="max-w-full shrink-0 self-start"
      style={
        inset
          ? {
              marginInlineStart: 'var(--compact-toggle-clearance)',
              maxWidth: 'calc(100% - var(--compact-toggle-clearance))',
            }
          : undefined
      }
      title={label}
      onClick={onOpen}
    >
      <ArrowLeftIcon className="rtl:-scale-x-100" />
      <span className="truncate">{label}</span>
    </Button>
  );
}
