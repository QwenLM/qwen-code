import { lazy, type ComponentProps } from 'react';
import { normalizeLanguage } from '../i18n';
import type { ManagedAgentWebShellProps } from '../ManagedAgentWebShell';
import { PageBoundary } from './PageBoundary';

export const AgentsManagerPage = lazy(async () => ({
  default: (await import('./agents/AgentsManagerPage')).AgentsManagerPage,
}));

export const ChannelEventsPage = lazy(async () => ({
  default: (await import('./channels/ChannelEventsPage')).ChannelEventsPage,
}));

export const ChannelsHubPage = lazy(async () => ({
  default: (await import('./channels/ChannelsHubPage')).ChannelsHubPage,
}));

export const ChannelsManagerPage = lazy(async () => ({
  default: (await import('./channels/ChannelsManagerPage')).ChannelsManagerPage,
}));

const Connections = lazy(async () => ({
  default: (await import('./dialogs/DaemonStatusDialog'))
    .DaemonConnectionsSettings,
}));

export function DaemonConnectionsSettings(
  props: ComponentProps<typeof Connections>,
) {
  return (
    <PageBoundary>
      <Connections {...props} />
    </PageBoundary>
  );
}

export const DaemonStatusDialog = lazy(async () => ({
  default: (await import('./dialogs/DaemonStatusDialog')).DaemonStatusDialog,
}));

export const ExtensionsManagerPage = lazy(async () => ({
  default: (await import('./extensions/ExtensionsManagerPage'))
    .ExtensionsManagerPage,
}));

export const LiveMonitorGrid = lazy(async () => ({
  default: (await import('./monitor/LiveMonitorGrid')).LiveMonitorGrid,
}));

export const ManagedMcpManagerPage = lazy(async () => ({
  default: (await import('./managed/ManagedMcpManagerPage'))
    .ManagedMcpManagerPage,
}));

const ManagedSessions = lazy(async () => ({
  default: (await import('./managed/ManagedSessionsPage')).ManagedSessionsPage,
}));

export function ManagedSessionsPage(
  props: ComponentProps<typeof ManagedSessions>,
) {
  return (
    <PageBoundary>
      <ManagedSessions {...props} />
    </PageBoundary>
  );
}

export const McpManagerPage = lazy(async () => ({
  default: (await import('./mcp/McpManagerPage')).McpManagerPage,
}));

export const PluginManagerPage = lazy(async () => ({
  default: (await import('./plugins/PluginManagerPage')).PluginManagerPage,
}));

export const SessionOverviewPanel = lazy(async () => ({
  default: (await import('./SessionOverviewPanel')).SessionOverviewPanel,
}));

export const SkillsManagerPage = lazy(async () => ({
  default: (await import('./skills/SkillsManagerPage')).SkillsManagerPage,
}));

const Split = lazy(async () => ({
  default: (await import('./SplitView')).SplitView,
}));

export function SplitView(props: ComponentProps<typeof Split>) {
  return (
    <PageBoundary onBack={props.onExit}>
      <Split {...props} />
    </PageBoundary>
  );
}

export const WorkspacesOverviewPanel = lazy(async () => ({
  default: (await import('./workspaces/WorkspacesOverviewPanel'))
    .WorkspacesOverviewPanel,
}));

// The standalone gateway and npm entry otherwise pull ManagedSessionsPage
// back into local chat. The dedicated managed host keeps its direct entry.
const ManagedShell = lazy(async () => ({
  default: (await import('../ManagedAgentWebShell')).ManagedAgentWebShell,
}));

export function ManagedAgentWebShell(props: ManagedAgentWebShellProps) {
  return (
    <PageBoundary language={normalizeLanguage(props.language)}>
      <ManagedShell {...props} />
    </PageBoundary>
  );
}
