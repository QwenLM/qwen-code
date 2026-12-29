/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  FunctionDeclaration,
  GenerateContentConfig,
} from '@google/genai';
import type { Config } from '../config/config.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  getStartupContextLength,
  isSkillListingReminder,
} from './environmentContext.js';
import type { ActiveAttemptRoute } from './llm-chat-retry.js';
import type { DispatchedLlmRequest } from './llm-chat.js';
import { getSystemPromptModel } from './request-model.js';

export function captureDispatch(
  active: ActiveAttemptRoute,
): DispatchedLlmRequest {
  const {
    abortSignal: _signal,
    httpOptions: _http,
    ...dispatchedConfig
  } = active.request.config ?? {};
  const dispatchedModel = getSystemPromptModel(
    active.config ?? {},
    active.model,
  );
  return {
    model: dispatchedModel,
    generationConfig: dispatchedConfig,
    ...(active.config && {
      runtimeView: {
        contentGenerator: active.generator,
        contentGeneratorConfig: {
          ...active.config,
          model: dispatchedModel,
        },
      },
    }),
  };
}

export interface PromptSnapshot {
  readonly model: string;
  readonly systemInstruction: GenerateContentConfig['systemInstruction'];
  readonly declarations: readonly FunctionDeclaration[];
  readonly mcpNames: ReadonlyMap<string, string>;
  readonly contents: Content[];
  readonly startupPartCount: number;
  readonly workingDir: string;
  readonly userMemory: string;
  readonly autoMemory: string;
  readonly loadedSkills: ReadonlyMap<string, string>;
}

export interface CountedPrompt {
  routeKey: string;
  // 未返回用量时，新增上下文只补入压缩预算，展示仍用提供方上次返回的总量。
  budgetTokens: number;
  snapshot: PromptSnapshot & { readonly promptTokenCount: number };
}

export function capturePrompt(
  config: Config,
  { model, generationConfig }: DispatchedLlmRequest,
  contents: Content[],
  history: readonly Content[],
): PromptSnapshot {
  // 相邻的 user 消息已合并。只计入实际发送的启动片段，目录可能被过滤，
  // 技能列表也可能在发送前移除内置技能。
  let startupPartCount = 0;
  if (getStartupContextLength(history) === 1) {
    for (const { text } of history[0].parts ?? []) {
      const sent = contents[0]?.parts?.[startupPartCount]?.text;
      if (
        text === sent ||
        (isSkillListingReminder(text ?? '') &&
          isSkillListingReminder(sent ?? ''))
      ) {
        startupPartCount++;
      }
    }
  }
  const registry = config.getToolRegistry?.();
  const declarations = (generationConfig.tools ?? []).flatMap((tool) =>
    'functionDeclarations' in tool ? (tool.functionDeclarations ?? []) : [],
  );
  const mcpNames = new Map<string, string>();
  for (const { name } of declarations) {
    if (!name) continue;
    const tool = registry?.getTool?.(name);
    if (tool instanceof DiscoveredMCPTool) {
      mcpNames.set(name, `${tool.serverName}__${tool.serverToolName || name}`);
    }
  }
  const skill = registry?.getTool?.(ToolNames.SKILL);
  return {
    model,
    systemInstruction: generationConfig.systemInstruction,
    declarations,
    mcpNames,
    contents,
    startupPartCount,
    workingDir: config.getWorkingDir?.(),
    userMemory: config.getUserMemory?.() ?? '',
    autoMemory: config.getAutoMemoryPrompt?.() ?? '',
    loadedSkills: new Map(
      skill &&
      'getLoadedSkillContentNames' in skill &&
      typeof skill.getLoadedSkillContentNames === 'function'
        ? skill.getLoadedSkillContentNames()
        : [],
    ),
  };
}
