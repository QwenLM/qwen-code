/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { ToolMode } from '../tools/code-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { LlmChat } from './llm-chat.js';

const debugLogger = createDebugLogger('CLIENT');

function imageGenerationRoute(config: Config): string | undefined {
  const registry = config.getToolRegistry();
  if (!registry.getTool(ToolNames.IMAGE_GEN)) return undefined;
  const declaredNames = new Set(
    registry.getFunctionDeclarations().map((tool) => tool.name),
  );
  if (declaredNames.has(ToolNames.IMAGE_GEN)) {
    return 'Call image_gen directly using its current declaration, not through tool_call.';
  }
  if (config.getToolMode?.() === ToolMode.CodeModeOnly) {
    const binding = declaredNames.has(ToolNames.EXEC)
      ? registry
          .getCodeModeBindingPlan()
          .bindings.find((tool) => tool.name === ToolNames.IMAGE_GEN)
      : undefined;
    return binding
      ? `Use exec to inspect image_gen in ALL_TOOLS, then call tools.${binding.jsName} with the documented arguments.`
      : undefined;
  }
  if (
    declaredNames.has(ToolNames.TOOL_SEARCH) &&
    declaredNames.has(ToolNames.TOOL_CALL) &&
    registry
      .getDeferredToolSummary()
      .some((tool) => tool.name === ToolNames.IMAGE_GEN)
  ) {
    return 'Discover it with tool_search query "select:image_gen", then invoke tool_call with name "image_gen" and the discovered arguments.';
  }
  return undefined;
}

export class ImageGenerationReminder {
  private announcedRoute: string | undefined;

  reset(config: Config): void {
    this.announcedRoute = imageGenerationRoute(config);
  }

  drain(config: Config, chat: Pick<LlmChat, 'addHistory'>): void {
    try {
      const route = imageGenerationRoute(config);
      if (route === this.announcedRoute) return;
      const update = route
        ? `image_gen is now available. Earlier unavailable or unregistered results describe the previous state, not the current capability. ${route}`
        : 'image_gen is now unavailable. Do not call it unless a later update makes it available again.';
      chat.addHistory({
        role: 'user',
        parts: [
          {
            text: `<system-reminder>Image generation capability changed: ${update}</system-reminder>`,
          },
        ],
      });
      this.announcedRoute = route;
    } catch (error) {
      debugLogger.warn('drainImageGenerationReminder failed', error);
    }
  }
}
