/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import { ArrowLeftIcon, MessageSquareIcon } from 'lucide-react';
import type { DaemonChannelEvent } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export interface ChannelSessionLink {
  channel: string;
  channelCwd: string;
  sessionId: string;
  owner: string;
}

export const ChannelSessionNavigation = createContext<{
  workspaces: readonly string[];
  open: (link: ChannelSessionLink) => void;
} | null>(null);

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
      disabled={loading}
      aria-label={label}
      title={label}
      onClick={() =>
        navigation.open({ channel, channelCwd: workspaceCwd, sessionId, owner })
      }
    >
      <MessageSquareIcon />
      {'events' in props && t('channels.session.recent')}
    </Button>
  );
}

export function ChannelLogsButton({
  link,
  inset,
  onOpen,
}: {
  link: ChannelSessionLink;
  inset: boolean;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const label = `${t('channels.session.logs')}: ${link.channel} · ${link.channelCwd}`;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="max-w-full shrink-0 self-start"
      style={
        inset
          ? { marginInlineStart: 56, maxWidth: 'calc(100% - 56px)' }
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
