/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolAskUserQuestionConfirmationDetails,
  ToolConfirmationPayload,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import type { FunctionDeclaration } from '@google/genai';
import type { Config } from '../config/config.js';
import { canDeclareAsyncQuestions } from '../config/interaction-tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { resolveInteractionMode } from '../core/prompts.js';
import { InputFormat } from '../output/types.js';
import { parseAnswerQuestionIndex } from '../permissions/trusted-user-answers.js';

const debugLogger = createDebugLogger('ASK_USER_QUESTION');

export interface QuestionOption {
  label: string;
  description: string;
  recommended?: boolean;
}

export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

export interface AskUserQuestionParams {
  questions: Question[];
  metadata?: {
    source?: string;
  };
}

const askUserQuestionToolDescription = `Ask the user questions during execution to gather requirements, clarify ambiguity, confirm implementation choices, or offer direction.

Usage notes:
- Users can always select "Other" for custom text input
- Use multiSelect: true when choices are not mutually exclusive
- If recommending an option, place it first with recommended: true (do not append "(Recommended)" to label; the UI localizes it)
- Write questions, headers, option labels, and descriptions in the user's language

Plan mode note: Use this tool to clarify requirements or approaches BEFORE finalizing your plan. Do NOT ask "Is this plan ready?" or "Should I proceed?" — use ExitPlanMode for plan approval.
`;

export const askUserQuestionToolSchemaData: FunctionDeclaration = {
  name: 'ask_user_question',
  description: askUserQuestionToolDescription,
  parametersJsonSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      questions: {
        description: 'Questions to ask the user (1-4 questions)',
        minItems: 1,
        maxItems: 4,
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: {
              description:
                'The complete question to ask the user. Should be clear, specific, and end with a question mark. Example: "Which library should we use for date formatting?" If multiSelect is true, phrase it accordingly, e.g. "Which features do you want to enable?"',
              type: 'string',
            },
            header: {
              description:
                'Very short label displayed as a chip/tag (max 12 chars). Examples: "Auth method", "Library", "Approach".',
              type: 'string',
            },
            options: {
              description:
                "The available choices for this question. Must have 2-4 options. Each option should be a distinct, mutually exclusive choice (unless multiSelect is enabled). There should be no 'Other' option, that will be provided automatically.",
              minItems: 2,
              maxItems: 4,
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: {
                    description:
                      'The display text for this option that the user will see and select. Should be concise (1-5 words) and clearly describe the choice.',
                    type: 'string',
                  },
                  description: {
                    description:
                      'Explanation of what this option means or what will happen if chosen. Useful for providing context about trade-offs or implications.',
                    type: 'string',
                  },
                  recommended: {
                    description:
                      'True for the recommended option; the UI renders a localized badge.',
                    type: 'boolean',
                  },
                },
                required: ['label', 'description'],
                additionalProperties: false,
              },
            },
            multiSelect: {
              description:
                'Set to true to allow the user to select multiple options instead of just one. Use when choices are not mutually exclusive.',
              default: false,
              type: 'boolean',
            },
          },
          required: ['question', 'header', 'options'],
          additionalProperties: false,
        },
      },
      metadata: {
        description:
          'Optional metadata for tracking and analytics purposes. Not displayed to user.',
        type: 'object',
        properties: {
          source: {
            description:
              'Optional identifier for the source of this question (e.g., "remember" for /remember command). Used for analytics tracking.',
            type: 'string',
          },
        },
        additionalProperties: false,
      },
    },
    required: ['questions'],
    additionalProperties: false,
  },
};

class AskUserQuestionToolInvocation extends BaseToolInvocation<
  AskUserQuestionParams,
  ToolResult
> {
  private userAnswers: Record<string, string> = {};
  private wasAnswered = false;

  constructor(
    private readonly _config: Config,
    params: AskUserQuestionParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const questionCount = this.params.questions.length;
    return `Ask user ${questionCount} question${questionCount > 1 ? 's' : ''}`;
  }

  override canAutoApproveOnAllow(): boolean {
    return false;
  }

  /**
   * Whether a host is present that can put the questions in front of the
   * user *and* answer them. ACP hosts (VSCode extension, Zed, stream-json
   * clients) run in non-interactive mode but still collect answers through
   * the confirmation channel.
   *
   * The modality half is `resolveInteractionMode()`. The responder half is
   * what that helper cannot know: a stream-json session only has something
   * to answer a confirmation round once the SDK control system is up. In
   * stream-json *direct* mode the first stdin frame is a plain user message,
   * so `Session.handleFirstMessage()` leaves the control system off, no
   * `PermissionController` is built and `onToolCallsUpdate` is never wired
   * (`nonInteractiveCli.ts`, gated on `options.controlService`). Claiming a
   * host there parks the call in `awaiting_approval` forever: the scheduler's
   * non-interactive auto-deny carries `getInputFormat() !== STREAM_JSON` as a
   * required conjunct, so it does not fire either.
   */
  private canCollectAnswers(): boolean {
    if (resolveInteractionMode(this._config) === 'headless') {
      return false;
    }
    return (
      this._config.isInteractive() ||
      this._config.getExperimentalZedIntegration() ||
      this._config.getInputFormat() !== InputFormat.STREAM_JSON ||
      this._config.getSdkMode()
    );
  }

  /**
   * ask_user_question always requires user confirmation so the user can
   * provide answers. In non-interactive mode without ACP support, we skip
   * confirmation (and subsequently skip execution).
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (!this.canCollectAnswers()) {
      // Non-interactive + no ACP: skip entirely
      return 'allow';
    }
    return 'ask';
  }

  /**
   * The confirmation dialog IS this tool: the answers are collected through
   * `onConfirm`, so an approval that skips the dialog does not "allow" the
   * tool, it silently answers "declined" on the user's behalf. Permission
   * rules and automatic approval modes must therefore never satisfy it —
   * a bare `ask_user_question` allow rule (a skill's `allowedTools` grant,
   * `permissions.allow`, an "always allow" answer) would otherwise override
   * the 'ask' default at L4 and the scheduler would run the tool with no
   * dialog ever shown. Headless runs stay as they were: nothing can prompt
   * there, and `execute()` reports that instead.
   */
  override requiresUserInteraction(): boolean {
    return this.canCollectAnswers();
  }

  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolAskUserQuestionConfirmationDetails> {
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Please answer the following question(s):',
      questions: this.params.questions,
      metadata: this.params.metadata,
      onConfirm: async (
        outcome: ToolConfirmationOutcome,
        payload?: ToolConfirmationPayload,
      ) => {
        switch (outcome) {
          case ToolConfirmationOutcome.ProceedOnce:
          case ToolConfirmationOutcome.ProceedAlways:
            this.wasAnswered = true;
            this.userAnswers = payload?.answers ?? {};
            break;
          case ToolConfirmationOutcome.Cancel:
            this.wasAnswered = false;
            break;
          default:
            this.wasAnswered = true;
            this.userAnswers = payload?.answers ?? {};
            break;
        }
      },
    };

    return details;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // In non-interactive mode without ACP support, we cannot collect user input
      if (!this.canCollectAnswers()) {
        const errorMessage =
          'Cannot ask user questions in non-interactive mode without ACP support. Please run in interactive mode or enable ACP mode to use this tool.';
        return {
          llmContent: errorMessage,
          returnDisplay: errorMessage,
        };
      }

      if (!this.wasAnswered) {
        const cancellationMessage = 'User declined to answer the questions.';
        return {
          llmContent: cancellationMessage,
          returnDisplay: cancellationMessage,
          // Only a cancelled turn leaves the questions unanswered; a plain
          // decline is a completed decision, not interrupted work.
          ...(signal.aborted ? { interruptedBeforeCompletion: true } : {}),
        };
      }

      // Format the answers for LLM consumption
      const answers: Array<{ question: string; answer: string }> = [];
      const answersContent = Object.entries(this.userAnswers)
        .flatMap(([key, value]) => {
          const questionIndex = parseAnswerQuestionIndex(
            key,
            this.params.questions.length,
          );
          if (questionIndex === undefined) return [];
          const question = this.params.questions[questionIndex]!;
          answers.push({ question: question.question, answer: value });
          return `**${question.header || `Question ${questionIndex + 1}`}**: ${value}`;
        })
        .join('\n');

      const messageBody =
        answersContent.length > 0
          ? answersContent
          : 'No valid answers were provided.';
      const message = `User has provided the following answers:\n\n${messageBody}`;

      return {
        llmContent: message,
        returnDisplay: {
          type: 'ask_user_question_answers',
          text: message,
          answers,
        },
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[AskUserQuestionTool] Error executing ask_user_question: ${errorMessage}`,
      );

      const errorLlmContent = `Failed to process user answers: ${errorMessage}`;

      return {
        llmContent: errorLlmContent,
        returnDisplay: `Error processing answers: ${errorMessage}`,
      };
    }
  }
}

export class AskUserQuestionTool extends BaseDeclarativeTool<
  AskUserQuestionParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.ASK_USER_QUESTION;

  constructor(private readonly config: Config) {
    super(
      AskUserQuestionTool.Name,
      ToolDisplayNames.ASK_USER_QUESTION,
      askUserQuestionToolDescription,
      Kind.Think,
      askUserQuestionToolSchemaData.parametersJsonSchema as Record<
        string,
        unknown
      >,
      true, // isOutputMarkdown
      false, // canUpdateOutput
      false, // shouldDefer — kept always-visible so the model reaches for the structured clarification UX instead of asking in plain prose
    );
  }

  override get schema(): FunctionDeclaration {
    const schema = super.schema;
    if (
      canDeclareAsyncQuestions(this.config) &&
      this.config.getToolRegistry()?.getTool(ToolNames.ASK_USER_QUESTION_ASYNC)
    ) {
      schema.description = `This blocks the turn. Prefer ${ToolNames.ASK_USER_QUESTION_ASYNC} when independent work can continue.\n${this.description}`;
    }
    return schema;
  }

  override validateToolParams(params: AskUserQuestionParams): string | null {
    // Validate questions array
    if (!Array.isArray(params.questions)) {
      return 'Parameter "questions" must be an array.';
    }

    if (params.questions.length < 1 || params.questions.length > 4) {
      return 'Parameter "questions" must contain between 1 and 4 questions.';
    }

    // Validate individual questions
    for (let i = 0; i < params.questions.length; i++) {
      const question = params.questions[i];

      if (
        !question.question ||
        typeof question.question !== 'string' ||
        question.question.trim() === ''
      ) {
        return `Question ${i + 1}: "question" must be a non-empty string.`;
      }

      if (
        !question.header ||
        typeof question.header !== 'string' ||
        question.header.trim() === ''
      ) {
        return `Question ${i + 1}: "header" must be a non-empty string.`;
      }

      // The schema advertises "max 12 chars" so the model keeps headers short
      // enough for the chip/tab layout, but we deliberately do NOT hard-reject
      // longer headers here: bouncing a slightly over-length label (e.g.
      // "Target config", 13 chars) back to the model as a tool error is far
      // worse UX than simply showing it. The TUI truncates over-length headers
      // in the compact tab/chip contexts (see AskUserQuestionDialog).

      if (!Array.isArray(question.options)) {
        return `Question ${i + 1}: "options" must be an array.`;
      }

      if (question.options.length < 2 || question.options.length > 4) {
        return `Question ${i + 1}: "options" must contain between 2 and 4 options.`;
      }

      // Validate options
      for (let j = 0; j < question.options.length; j++) {
        const option = question.options[j];

        if (
          !option.label ||
          typeof option.label !== 'string' ||
          option.label.trim() === ''
        ) {
          return `Question ${i + 1}, Option ${j + 1}: "label" must be a non-empty string.`;
        }

        if (
          !option.description ||
          typeof option.description !== 'string' ||
          option.description.trim() === ''
        ) {
          return `Question ${i + 1}, Option ${j + 1}: "description" must be a non-empty string.`;
        }

        if (
          option.recommended !== undefined &&
          typeof option.recommended !== 'boolean'
        ) {
          return `Question ${i + 1}, Option ${j + 1}: "recommended" must be a boolean.`;
        }
      }

      if (
        question.multiSelect !== undefined &&
        typeof question.multiSelect !== 'boolean'
      ) {
        return `Question ${i + 1}: "multiSelect" must be a boolean.`;
      }
    }

    return null;
  }

  protected createInvocation(params: AskUserQuestionParams) {
    return new AskUserQuestionToolInvocation(this.config, params);
  }
}
