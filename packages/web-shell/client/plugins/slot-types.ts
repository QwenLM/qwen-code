/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { ACPToolCall } from '../adapters/types';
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

/** Props passed to a `right-panel.empty.action` list slot renderer. */
export interface WebShellRightPanelEmptyActionSlotProps {
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  readonly close: () => void;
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
  'right-panel.empty.action': WebShellSlotContract<
    'list',
    WebShellRightPanelEmptyActionSlotProps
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
