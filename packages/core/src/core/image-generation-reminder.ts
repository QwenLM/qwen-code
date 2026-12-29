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

function generationRoute(config: Config, name: string): string | undefined {
  const registry = config.getToolRegistry();
  if (!registry.getTool(name)) return undefined;
  const declaredNames = new Set(
    registry.getFunctionDeclarations().map((tool) => tool.name),
  );
  if (declaredNames.has(name)) {
    return `Call ${name} directly using its current declaration, not through tool_call.`;
  }
  if (config.getToolMode?.() === ToolMode.CodeModeOnly) {
    const binding = declaredNames.has(ToolNames.EXEC)
      ? registry
          .getCodeModeBindingPlan()
          .bindings.find((tool) => tool.name === name)
      : undefined;
    return binding
      ? `Use exec to inspect ${name} in ALL_TOOLS, then call tools.${binding.jsName} with the documented arguments.`
      : undefined;
  }
  if (
    declaredNames.has(ToolNames.TOOL_SEARCH) &&
    declaredNames.has(ToolNames.TOOL_CALL) &&
    registry.getDeferredToolSummary().some((tool) => tool.name === name)
  ) {
    return `Discover it with tool_search query "select:${name}", then invoke tool_call with name "${name}" and the discovered arguments.`;
  }
  return undefined;
}

export class ImageGenerationReminder {
  constructor(private readonly name: string = ToolNames.IMAGE_GEN) {}
  private announcedRoute: string | undefined;

  reset(config: Config): void {
    this.announcedRoute = generationRoute(config, this.name);
  }

  drain(config: Config, chat: Pick<LlmChat, 'addHistory'>): void {
    try {
      const route = generationRoute(config, this.name);
      if (route === this.announcedRoute) return;
      const update = route
        ? `${this.name} is now available. Earlier unavailable or unregistered results describe the previous state, not the current capability. ${route}`
        : `${this.name} is now unavailable. Do not call it unless a later update makes it available again.`;
      chat.addHistory({
        role: 'user',
        parts: [
          {
            text: `<system-reminder>${this.name === ToolNames.VIDEO_GEN ? 'Video' : 'Image'} generation capability changed: ${update}</system-reminder>`,
          },
        ],
      });
      this.announcedRoute = route;
    } catch (error) {
      debugLogger.warn('drainImageGenerationReminder failed', error);
    }
  }
}
