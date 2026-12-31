/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { ArrowLeftIcon, MessageSquareIcon } from 'lucide-react';
import { sanitizeLogText } from '@qwen-code/channel-base/sanitize';
import type { DaemonChannelEvent } from '@qwen-code/sdk/daemon';
import { useDaemonAvailability } from '../../daemon/availability-context';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function ambiguousJournalNames(channels: object) {
  const names = new Set<string>();
  const rawNames = Object.keys(channels);
  for (const name of rawNames) {
    const label = sanitizeLogText(name, 255);
    if (label === name) continue;
    names.add(name);
    if (
      rawNames.some(
        (other) => other !== name && sanitizeLogText(other, 255) === label,
      )
    ) {
      names.add(label);
    }
  }
  return names;
}

export function unlocatableJournalNames(channels: object) {
  const names = new Set<string>();
  // A sanitized display label cannot address its original journal file.
  for (const name of Object.keys(channels)) {
    if (sanitizeLogText(name, 255) !== name) names.add(name);
  }
  return names;
}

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
  const [workspaceCwd, setWorkspaceCwd] = useState<string>();
  const [navigationRequest, setNavigationRequest] = useState<number>();
  if (host.client !== client) {
    setHost({ client, key: host.key + 1 });
    setLink(undefined);
    setLogs(undefined);
    setWorkspaceCwd(undefined);
    setNavigationRequest(undefined);
  }
  const clearChannelLogs = useCallback(() => setLogs(undefined), []);
  const clearChannelsSeed = useCallback(() => {
    setWorkspaceCwd(undefined);
    setNavigationRequest(undefined);
  }, []);
  return {
    hubKey: host.key,
    channelLink: link,
    setChannelLink: setLink,
    channelLogs: logs,
    setChannelLogs: setLogs,
    clearChannelLogs,
    channelsWorkspaceCwd: workspaceCwd,
    setChannelsWorkspaceCwd: setWorkspaceCwd,
    channelsNavigationRequest: navigationRequest,
    setChannelsNavigationRequest: setNavigationRequest,
    clearChannelsSeed,
  };
}

export const ChannelSessionNavigation = createContext<{
  legacyPrimary?: string;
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
        // Legacy single-workspace daemons can show their own Hub, but cannot prove session ownership.
        legacyPrimary:
          capabilities?.workspaces === undefined
            ? capabilities?.workspaceCwd
            : undefined,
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

function useNavigationFocus() {
  const current = useRef<{
    button: HTMLButtonElement;
    panel: Element | null;
  } | null>(null);
  return useCallback((node: HTMLButtonElement | null) => {
    if (node) {
      current.current = {
        button: node,
        panel: node.closest(
          '[data-testid="channels-hub-page"], [data-web-shell-chat-pane]',
        ),
      };
      return;
    }
    const old = current.current;
    current.current = null;
    if (!old?.button.matches(':focus')) return;
    const panel =
      old.button.closest(
        '[data-testid="channels-hub-page"], [data-web-shell-chat-pane]',
      ) ?? old.panel;
    const selector = panel?.matches('[data-testid="channels-hub-page"]')
      ? 'button[aria-pressed="true"], [role="tab"][aria-selected="true"]'
      : '[data-web-shell-message-list]';
    panel?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }, []);
}

export function ChannelSessionButton({
  workspaceCwd,
  event,
  recent,
  className,
}: {
  workspaceCwd?: string;
  event: DaemonChannelEvent;
  recent?: boolean;
  className?: string;
}) {
  const navigation = useContext(ChannelSessionNavigation);
  const { t } = useI18n();
  const focusRef = useNavigationFocus();
  const { channel, sessionId, sessionWorkspaceCwd: owner } = event;
  if (
    useDaemonAvailability() !== 'available' ||
    !navigation ||
    !workspaceCwd ||
    !navigation.workspaces.includes(workspaceCwd) ||
    !channel?.trim() ||
    !sessionId?.trim() ||
    sessionId.trim() !== sessionId ||
    !owner ||
    !navigation.workspaces.includes(owner)
  )
    return null;
  const label = recent
    ? `${t('channels.session.recent')}: ${channel}`
    : t('channelEvents.openSession');
  return (
    <Button
      ref={focusRef}
      variant="ghost"
      size={recent ? 'sm' : 'icon'}
      className={className}
      aria-label={label}
      title={label}
      onClick={() => {
        navigation.open({
          channel,
          channelCwd: workspaceCwd,
          sessionId,
          owner,
        });
      }}
    >
      <MessageSquareIcon />
      {recent && t('channels.session.recent')}
    </Button>
  );
}

export function ChannelLogsEntry({
  link,
  workspaces,
  inset,
  visible,
  onOpen,
}: {
  link?: ChannelSessionLink;
  workspaces: readonly string[];
  inset: boolean;
  visible: boolean;
  onOpen: (link: ChannelSessionLink) => void;
}) {
  if (!visible || !link) return null;
  return (
    <ChannelLogsButton
      link={link}
      workspaces={workspaces}
      inset={inset}
      onOpen={() => onOpen(link)}
    />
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
  const focusRef = useNavigationFocus();
  const connection = useConnection();
  const { capabilities } = useWorkspace();
  const registered = registeredCwds(capabilities, workspaces);
  if (
    useDaemonAvailability() !== 'available' ||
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
      ref={focusRef}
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
