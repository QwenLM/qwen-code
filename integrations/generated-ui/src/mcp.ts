/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFile } from 'node:fs/promises';
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { checkDocument } from './check.js';
import { APP_URI, createShowResult, showInputSchema } from './contracts.js';
import type { BUNDLED_APP_URI } from './contracts.js';

const invalidDocument =
  'INVALID_DOCUMENT: Supply a complete generated view within the documented field and 24,000-byte result limits.';

export function createGeneratedUiServer(
  appUri: typeof APP_URI | typeof BUNDLED_APP_URI = APP_URI,
): McpServer {
  const stateDescription =
    appUri === APP_URI
      ? 'With this manually installed provider, ui.state.get/set keeps data only for the current activation.'
      : 'With a state-capable host and daemon, ui.state.get/set restores a small JSON value that the host confirmed saved.';
  const effectDescription =
    appUri === APP_URI
      ? 'In a click handler, ui.send(text) sends a message to this conversation after the user reviews it. With this manually installed provider, Web Shell performs neither ui.copy nor ui.download.'
      : "In a click handler, ui.send(text) sends the text to this conversation as the user's message, and ui.copy(text) and ui.download(filename, mimeType, text) ask the host to copy or download the current result.";
  const revisionDescription =
    appUri === APP_URI
      ? 'Every call creates a separate card; with this manually installed provider, Web Shell ignores revises.'
      : 'Every call creates a new card. To change or extend a card shown earlier, call again with the complete document and pass the cardId from its result as revises; the host then shows the earlier card as replaced by this one.';
  const server = new McpServer(
    { name: 'generated-ui', version: '1.0.0' },
    { maxToolInputElements: 100_000 },
  );
  server.registerTool(
    'generated_ui_show',
    {
      description: `Show a local view for parameter simulations, option comparisons, editable lists or technical diagrams. Proactively illustrate architecture comparisons, request paths and event sequences when seeing the relationships helps, even without a request for an interactive view. For technical comparisons use gu-compare for parallel flows and gu-tabs for distinct topics in one card. Keep simple explanations in text. Write files only when the user asks for a file, page or project code. Supply title, readable summary, HTML body, CSS and JavaScript using the documented ui.on/input/text/html/value API. ${stateDescription} ${effectDescription} JavaScript runs in an isolated bounded interpreter, without browser DOM, network, imports, timers, Intl, files or MCP tools. Before display, the initial calculation is checked once in the same interpreter against the initial input values in the markup; a VIEW_ERROR result names the problem so you can correct the document. ${revisionDescription} You cannot remove a card once it is shown. If you showed one by mistake, say so in your reply; do not call again, for example with placeholder content, to cancel it. Field limits: title 120, summary 2000, HTML 12000, CSS 6000, JavaScript 12000 characters; complete result must fit 24000 characters and UTF-8 bytes. Use the generated-ui skill for the API and examples.`,
      inputSchema: z.strictObject(showInputSchema.shape, {
        error: (issue) =>
          issue.code === 'unrecognized_keys'
            ? 'INVALID_DOCUMENT: Unknown fields are not supported.'
            : undefined,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: appUri, visibility: ['model'] } },
    },
    async (input) => {
      let result;
      try {
        result = createShowResult(input);
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: invalidDocument }],
        };
      }
      const problem = await checkDocument(input);
      if (problem) {
        const revisionRetry = input.revises
          ? ` Keep revises set to "${input.revises}".`
          : '';
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `VIEW_ERROR: ${problem} Nothing was displayed. Correct the document and call generated_ui_show again with all five required fields.${revisionRetry} If the view is not needed, do not call generated_ui_show again; reply in text instead.`,
            },
          ],
        };
      }
      return result;
    },
  );
  const ui = {
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    },
  };
  registerAppResource(
    server,
    'Generated UI',
    appUri,
    { _meta: { ui } },
    async () => ({
      contents: [
        {
          uri: appUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readFile(new URL('./app.html', import.meta.url), 'utf8'),
          _meta: { ui },
        },
      ],
    }),
  );
  return server;
}
