/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from './mcp-server-config.js';

export const BUNDLED_GENERATED_UI_SERVER = 'generated-ui';
export const BUNDLED_GENERATED_UI_SKILL = 'generated-ui';
export const BUNDLED_GENERATED_UI_TOOL = 'generated_ui_show';
export const BUNDLED_GENERATED_UI_URI =
  'ui://qwen-code-generated-ui/view-v1.html';

export const BUNDLED_GENERATED_UI_DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export const BUNDLED_GENERATED_UI_TOOL_DESCRIPTION =
  'Show a local view for parameter simulations, option comparisons, ' +
  'editable lists or technical diagrams. Proactively illustrate ' +
  'architecture comparisons, request paths and event sequences when ' +
  'seeing the relationships helps, even without a request for an ' +
  'interactive view. For technical comparisons use gu-compare for ' +
  'parallel flows and gu-tabs for distinct topics in one card. Keep ' +
  'simple explanations in text. Write files only when the user asks ' +
  'for a file, page or project code. ' +
  'Supply title, readable summary, HTML body, CSS and JavaScript using the ' +
  'documented ui.on/input/text/html/value API. With a state-capable host and ' +
  'daemon, ui.state.get/set restores a small JSON value that the host ' +
  'confirmed saved. In a click handler, ui.send(text) sends the text to this ' +
  "conversation as the user's message, and ui.copy(text) and ui.download(" +
  'filename, mimeType, text) ask the host to copy or download the current ' +
  'result. JavaScript runs in an isolated bounded interpreter, without browser ' +
  'DOM, network, imports, timers, Intl, files or MCP tools. Before ' +
  'display, the initial calculation is checked once in the same interpreter ' +
  'against the initial input values in the markup; a VIEW_ERROR result names ' +
  'the problem so you can correct the document. Every call creates a new card. ' +
  'To change or extend a card shown earlier, call again with the complete ' +
  'document and pass the cardId from its result as revises; the host then ' +
  'shows the earlier card as replaced by this one. You cannot remove a card ' +
  'once it is shown. If you showed one by mistake, say so in your reply; do ' +
  'not call again, for example with placeholder content, to cancel it. Field ' +
  'limits: title 120, summary 2000, HTML 12000, CSS 6000, JavaScript 12000 ' +
  'characters; complete result must fit 24000 characters and UTF-8 bytes. Use ' +
  'the generated-ui skill for the API and examples.';

export const BUNDLED_GENERATED_UI_TOOL_PARAMETERS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
    },
    summary: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
    },
    html: {
      type: 'string',
      minLength: 1,
      maxLength: 12000,
    },
    css: {
      type: 'string',
      maxLength: 6000,
    },
    javascript: {
      type: 'string',
      maxLength: 12000,
    },
    revises: {
      type: 'string',
      pattern: '^gc_[A-Za-z0-9_-]{16,64}$',
    },
  },
  required: ['title', 'summary', 'html', 'css', 'javascript'],
  $schema: 'http://json-schema.org/draft-07/schema#',
  additionalProperties: false,
} as const;

export const BUNDLED_GENERATED_UI_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const BUNDLED_GENERATED_UI_APP_VISIBILITY = ['model'] as const;

export const BUNDLED_GENERATED_UI_APP_RESOURCE_UI = {
  csp: {
    connectDomains: [] as string[],
    resourceDomains: [] as string[],
    frameDomains: [] as string[],
    baseUriDomains: [] as string[],
  },
};

export const BUNDLED_GENERATED_UI_RESOURCE = {
  serverName: BUNDLED_GENERATED_UI_SERVER,
  uri: BUNDLED_GENERATED_UI_URI,
  name: 'Generated UI',
  mimeType: 'text/html;profile=mcp-app',
  _meta: {
    ui: BUNDLED_GENERATED_UI_APP_RESOURCE_UI,
  },
};

export interface BundledGeneratedUiStatus {
  version: 1;
  enabled: boolean;
  reason?:
    | 'setting-disabled'
    | 'unsupported-client'
    | 'unsupported-runtime'
    | 'workspace-untrusted'
    | 'provider-conflict'
    | 'assets-missing'
    | 'policy-disabled';
}

export interface BundledGeneratedUiConfig {
  enabled: boolean;
  server?: MCPServerConfig;
  skillsDir?: string;
  unavailableReason?: BundledGeneratedUiStatus['reason'];
  /**
   * The user turned the feature on rather than inheriting the default; only
   * then is an unavailable runtime reported as a warning.
   */
  explicit?: boolean;
}
