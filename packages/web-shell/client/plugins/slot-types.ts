/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { ACPToolCall } from '../adapters/types';
import type { WebShellSessionArtifact } from '../components/artifacts/session-artifact-contract';
import type { WelcomeHeaderProps } from '../components/WelcomeHeader';
import type {
  ToolHeaderExtraRenderInfo,
  ToolHeaderKind,
  WebShellAssistantTurnFooterRenderInfo,
  WebShellComposerToolbarRenderInfo,
  WebShellComposerToolbarRightRenderInfo,
  WebShellComposerToolbarStartRenderInfo,
} from '../customization';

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
