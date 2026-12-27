/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { parseAskUserQuestionParams } from '../core/ask-user-question-restore.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import {
  type AskUserQuestionParams,
  askUserQuestionToolSchemaData,
} from './askUserQuestion.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';

type WaitParams = Record<string, never>;

class UserInputInvocation<
  T extends AskUserQuestionParams | WaitParams,
> extends BaseToolInvocation<T, ToolResult> {
  constructor(
    private readonly config: Config,
    params: T,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'questions' in this.params
      ? 'Publish questions'
      : 'Wait for user input';
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    const waiter = this.config.getAsyncUserQuestionWaiter();
    if (!waiter) {
      // Models also call the wait tool to wait for background work, and retry
      // it when the error does not say how to do that.
      const message =
        'questions' in this.params
          ? 'Asynchronous questions are unavailable in this turn.'
          : 'No reply can arrive in this turn. Do not call this tool again. For background work, end your turn and wait only if a completion notification will reach this session or a follow-up is already scheduled. Otherwise, arrange a follow-up before ending your turn.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { type: ToolErrorType.EXECUTION_DENIED, message },
      };
    }
    if ('questions' in this.params) {
      return {
        llmContent:
          'Questions published. No answer received yet. Continue work that does not depend on the answer. Replies arrive as user messages.',
        returnDisplay: 'Questions published.',
      };
    }
    const received = await waiter(signal);
    signal.throwIfAborted();
    const text = received
      ? 'New input is queued. Check the user message for an answer.'
      : 'No answer received. State what is still needed and stop. Do not wait again or assume approval.';
    return { llmContent: text, returnDisplay: text };
  }
}

export class AskUserQuestionAsyncTool extends BaseDeclarativeTool<
  AskUserQuestionParams,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.ASK_USER_QUESTION_ASYNC,
      ToolDisplayNames.ASK_USER_QUESTION_ASYNC,
      `Ask early for clarification when independent work can continue. Use the user's language. This returns immediately. Answers arrive as user messages, optionally in <ask_user_reply> with toolUseId and zero-based questionIndex. Defer dependent work until answered. Use ask_user_question when blocked from the outset. Never use this tool for permission or plan approval.`,
      Kind.Think,
      askUserQuestionToolSchemaData.parametersJsonSchema,
    );
  }

  protected override validateToolParamValues(params: AskUserQuestionParams) {
    return parseAskUserQuestionParams(params)
      ? null
      : 'Questions, headers, option labels and descriptions must be non-empty.';
  }

  protected createInvocation(params: AskUserQuestionParams) {
    return new UserInputInvocation(this.config, params);
  }
}

export class WaitForUserInputTool extends BaseDeclarativeTool<
  WaitParams,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.WAIT_FOR_USER_INPUT,
      ToolDisplayNames.WAIT_FOR_USER_INPUT,
      'Wait once for up to 30 seconds only when a required reply to ask_user_question_async is pending and no independent work remains. Do not poll. A timeout never grants approval.',
      Kind.Think,
      { type: 'object', properties: {}, additionalProperties: false },
    );
  }

  override validateToolParams(params: WaitParams): string | null {
    return SchemaValidator.validateStrict(this.parameterSchema, params);
  }

  protected createInvocation() {
    return new UserInputInvocation<WaitParams>(this.config, {});
  }
}
