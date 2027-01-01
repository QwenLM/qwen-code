/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonExtensionDetails,
  DaemonExtensionSummary,
  DaemonSessionSummary,
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
} from '@qwen-code/sdk/daemon';
import type { ReactNode } from 'react';
import type { ACPToolCall } from '../adapters/types';
import type {
  ChangeOverviewFile,
  ChangeOverviewUnit,
} from '../components/artifacts/change-overview';
import type { WebShellSessionArtifact } from '../components/artifacts/session-artifact-contract';
import type { EmbeddedManagerPage } from '../components/plugins/manager-page';
import type { WelcomeHeaderProps } from '../components/WelcomeHeader';
import type {
  MarkdownContentSource,
  ToolHeaderExtraRenderInfo,
  ToolHeaderKind,
  WebShellAssistantTurnFooterRenderInfo,
  WebShellComposerToolbarRenderInfo,
  WebShellComposerToolbarRightRenderInfo,
  WebShellComposerToolbarStartRenderInfo,
} from '../customization';
import type { WebShellTheme } from '../themeContext';

export type WebShellSlotKind = 'single' | 'list' | 'keyed' | 'chain';

export interface WebShellSlotContract<
  K extends WebShellSlotKind = WebShellSlotKind,
  P = unknown,
  Key extends string = string,
> {
  readonly kind: K;
  readonly props: P;
  readonly key?: Key;
}

/** Props passed to a `tool.view` keyed slot renderer. */
export interface WebShellToolViewSlotProps {
  readonly tool: ACPToolCall;
  readonly workspaceCwd?: string;
  readonly expanded: boolean;
  readonly toggleExpanded: () => void;
  /** Renders the built-in tool row so a plugin can wrap or fall back to it. */
  readonly renderDefault: () => ReactNode;
}

/** Props passed to a `tool.annotation` list slot renderer. */
export interface WebShellToolAnnotationSlotProps {
  readonly tool: ACPToolCall;
  readonly kind: ToolHeaderKind;
  readonly workspaceCwd?: string;
}

/** Request payload used to open or focus a plugin-owned right-panel tab. */
export interface WebShellOpenPluginTabRequest {
  /** Key registered in the `right-panel.tab` keyed slot. */
  readonly tabKey: string;
  /** Optional instance suffix allowing multiple open tabs of the same `tabKey`. */
  readonly instanceId?: string;
  /** Display title shown in the right-panel tab strip. */
  readonly title: string;
  /** Optional leading icon shown in the right-panel tab strip. */
  readonly icon?: ReactNode;
  /** Optional opaque payload forwarded to the `right-panel.tab` renderer. */
  readonly data?: unknown;
}

/** Props passed to a `right-panel.tab` keyed slot renderer. */
export interface WebShellRightPanelTabSlotProps {
  readonly tabId: string;
  readonly tabKey: string;
  readonly title: string;
  readonly data?: unknown;
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  readonly closeTab: () => void;
  readonly closePanel: () => void;
  readonly openPluginTab: (request: WebShellOpenPluginTabRequest) => void;
}

/** Descriptor accepted by `renderItem` inside `right-panel.menu.item`. */
export interface WebShellRightPanelMenuItemDescriptor {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

/** Props passed to a `right-panel.menu.item` list slot renderer. */
export interface WebShellRightPanelMenuItemSlotProps {
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  readonly openPluginTab: (request: WebShellOpenPluginTabRequest) => void;
  readonly closePanel: () => void;
  /** Renders a keyboard-accessible dropdown menu item matching built-in styling. */
  readonly renderItem: (
    item: WebShellRightPanelMenuItemDescriptor,
  ) => ReactNode;
}

/** Props passed to a `right-panel.empty.action` list slot renderer. */
export interface WebShellRightPanelEmptyActionSlotProps {
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  readonly close: () => void;
  readonly openPluginTab?: (request: WebShellOpenPluginTabRequest) => void;
}

export type WebShellFileActionSurface = 'file-browser' | 'file-preview';

/** Props passed to a shared `file.actions` list slot renderer. */
export interface WebShellFileActionSlotProps {
  readonly path: string;
  readonly workspaceCwd?: string;
  readonly sizeBytes?: number;
  readonly mimeType?: string;
  readonly surface: WebShellFileActionSurface;
}

export type WebShellArtifactActionSurface =
  | 'artifacts-list'
  | 'artifact-detail';

/** Props passed to a shared `artifact.actions` list slot renderer. */
export interface WebShellArtifactActionSlotProps {
  readonly artifact: WebShellSessionArtifact;
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  readonly surface: WebShellArtifactActionSurface;
}

/** Props passed to `sidebar.session.row.leading` / `sidebar.session.row.trailing`. */
export interface WebShellSidebarSessionRowSlotProps {
  readonly session: DaemonSessionSummary;
  readonly isActive: boolean;
  readonly isRunning: boolean;
  readonly workspaceCwd?: string;
}

/** Descriptor accepted by `renderItem` inside `sidebar.session.menu.item`. */
export interface WebShellSidebarSessionMenuItemDescriptor {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

/** Props passed to a `sidebar.session.menu.item` list slot renderer. */
export interface WebShellSidebarSessionMenuItemSlotProps {
  readonly session: DaemonSessionSummary;
  readonly workspaceCwd?: string;
  readonly isActive: boolean;
  /** Renders a keyboard-accessible dropdown menu item matching built-in styling. */
  readonly renderItem: (
    item: WebShellSidebarSessionMenuItemDescriptor,
  ) => ReactNode;
}

/** Props passed to a `settings.section` list slot renderer. */
export interface WebShellSettingsSectionSlotProps {
  readonly categoryId: string;
  readonly scope: 'workspace' | 'user';
  readonly workspaceSettingsWritable: boolean;
  readonly settings: readonly DaemonSettingDescriptor[];
  readonly setValue: (
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  readonly reload: () => Promise<unknown>;
}

/** Props passed to a `changes.lens` list slot renderer. */
export interface WebShellChangesLensSlotProps {
  readonly unit: ChangeOverviewUnit;
  readonly files: readonly ChangeOverviewFile[];
  readonly workspaceCwd?: string;
  readonly sessionId?: string;
  /** Active file-path filter set, or `null` when showing all files. */
  readonly activeFilterPaths: ReadonlySet<string> | null;
  readonly setFilterPaths: (paths: ReadonlySet<string> | null) => void;
}

export type WebShellDiffLineType = 'add' | 'del' | 'context' | 'meta';

/** Props passed to a `changes.diff.line.annotation` list slot renderer. */
export interface WebShellDiffLineAnnotationSlotProps {
  readonly path: string;
  readonly workspaceCwd?: string;
  readonly lineType: WebShellDiffLineType;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

/** Props passed to a `markdown.fence` keyed slot renderer (keyed by lowercase language). */
export interface WebShellMarkdownFenceSlotProps {
  readonly language: string;
  readonly resolvedLanguage: string;
  readonly className?: string;
  readonly code: string;
  readonly isStreaming: boolean;
  readonly isIncomplete: boolean;
  readonly source?: MarkdownContentSource;
  readonly theme: WebShellTheme;
  /** Renders the legacy `markdown.renderCodeBlock` or default `<CodeBlock>` so a plugin can wrap or replace it. */
  readonly renderDefault: () => ReactNode;
}

/** Descriptor accepted by `renderTrigger` inside `plugins.tab.trigger`. */
export interface WebShellPluginManagerTabTriggerDescriptor {
  readonly id: string;
  readonly label: string;
  readonly icon?: ReactNode;
}

/** Props passed to a `plugins.tab.trigger` list slot renderer. */
export interface WebShellPluginManagerTabTriggerSlotProps {
  readonly activeTab: string;
  readonly selectedWorkspaceCwd?: string;
  readonly setActiveTab: (tabId: string) => void;
  /** Renders a Radix `<TabsTrigger>` styled to match built-in manager tabs. */
  readonly renderTrigger: (
    descriptor: WebShellPluginManagerTabTriggerDescriptor,
  ) => ReactNode;
}

/** Props passed to a `plugins.tab.panel` keyed slot renderer (keyed by tab ID). */
export interface WebShellPluginManagerTabPanelSlotProps {
  readonly tabId: string;
  readonly selectedWorkspaceCwd?: string;
  readonly setActiveTab: (tabId: string) => void;
  readonly close: () => void;
  readonly embedded: EmbeddedManagerPage;
}

/** Props passed to a `plugins.extension.detail.section` list slot renderer. */
export interface WebShellExtensionDetailSectionSlotProps {
  readonly extension: DaemonExtensionSummary;
  readonly details?: DaemonExtensionDetails;
  readonly workspaceCwd?: string;
}

/**
 * Built-in Web Shell UI slot catalog.
 *
 * Downstream hosts and internal modules can extend this interface via
 * TypeScript module augmentation (`declare module '@qwen-code/web-shell'`).
 */
export interface WebShellSlotMap {
  'welcome.header': WebShellSlotContract<'single', WelcomeHeaderProps>;
  'welcome.footer': WebShellSlotContract<'single', WelcomeHeaderProps>;
  'tool.view': WebShellSlotContract<'keyed', WebShellToolViewSlotProps, string>;
  'tool.header.extra': WebShellSlotContract<'chain', ToolHeaderExtraRenderInfo>;
  'tool.annotation': WebShellSlotContract<
    'list',
    WebShellToolAnnotationSlotProps
  >;
  'assistant.turn.footer': WebShellSlotContract<
    'list',
    WebShellAssistantTurnFooterRenderInfo
  >;
  'composer.toolbar.start': WebShellSlotContract<
    'list',
    WebShellComposerToolbarStartRenderInfo
  >;
  'composer.toolbar.end': WebShellSlotContract<
    'list',
    WebShellComposerToolbarRenderInfo
  >;
  'composer.toolbar.right': WebShellSlotContract<
    'list',
    WebShellComposerToolbarRightRenderInfo
  >;
  'right-panel.tab': WebShellSlotContract<
    'keyed',
    WebShellRightPanelTabSlotProps,
    string
  >;
  'right-panel.menu.item': WebShellSlotContract<
    'list',
    WebShellRightPanelMenuItemSlotProps
  >;
  'right-panel.empty.action': WebShellSlotContract<
    'list',
    WebShellRightPanelEmptyActionSlotProps
  >;
  'file.actions': WebShellSlotContract<'list', WebShellFileActionSlotProps>;
  'artifact.actions': WebShellSlotContract<
    'list',
    WebShellArtifactActionSlotProps
  >;
  'sidebar.session.row.leading': WebShellSlotContract<
    'list',
    WebShellSidebarSessionRowSlotProps
  >;
  'sidebar.session.row.trailing': WebShellSlotContract<
    'list',
    WebShellSidebarSessionRowSlotProps
  >;
  'sidebar.session.menu.item': WebShellSlotContract<
    'list',
    WebShellSidebarSessionMenuItemSlotProps
  >;
  'settings.section': WebShellSlotContract<
    'list',
    WebShellSettingsSectionSlotProps
  >;
  'changes.lens': WebShellSlotContract<'list', WebShellChangesLensSlotProps>;
  'changes.diff.line.annotation': WebShellSlotContract<
    'list',
    WebShellDiffLineAnnotationSlotProps
  >;
  'markdown.fence': WebShellSlotContract<
    'keyed',
    WebShellMarkdownFenceSlotProps,
    string
  >;
  'plugins.tab.trigger': WebShellSlotContract<
    'list',
    WebShellPluginManagerTabTriggerSlotProps
  >;
  'plugins.tab.panel': WebShellSlotContract<
    'keyed',
    WebShellPluginManagerTabPanelSlotProps,
    string
  >;
  'plugins.extension.detail.section': WebShellSlotContract<
    'list',
    WebShellExtensionDetailSectionSlotProps
  >;
}

export type WebShellSlotName = Extract<keyof WebShellSlotMap, string>;

export type WebShellSlotNamesByKind<K extends WebShellSlotKind> = {
  [N in WebShellSlotName]: WebShellSlotMap[N]['kind'] extends K ? N : never;
}[WebShellSlotName];

export type WebShellSlotProps<N extends WebShellSlotName> =
  WebShellSlotMap[N]['props'];

export type WebShellSlotKey<N extends WebShellSlotName> =
  WebShellSlotMap[N] extends { readonly key?: infer K }
    ? Extract<K, string>
    : string;
