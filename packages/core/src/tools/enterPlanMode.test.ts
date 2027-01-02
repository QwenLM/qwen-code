/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EnterPlanModeTool } from './enterPlanMode.js';
import { ApprovalMode, type Config } from '../config/config.js';
import { ToolNames } from './tool-names.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { getPlanModeSystemReminder } from '../core/prompts.js';

describe('EnterPlanModeTool', () => {
  let tool: EnterPlanModeTool;
  let mockConfig: Config;
  let approvalMode: ApprovalMode;
  let savedPrePlanMode: ApprovalMode | undefined;

  beforeEach(() => {
    approvalMode = ApprovalMode.DEFAULT;
    savedPrePlanMode = undefined;
    mockConfig = {
      getApprovalMode: vi.fn(() => approvalMode),
      getPrePlanMode: vi.fn(() => savedPrePlanMode ?? ApprovalMode.DEFAULT),
      setApprovalMode: vi.fn((mode: ApprovalMode) => {
        if (mode === ApprovalMode.PLAN && approvalMode !== ApprovalMode.PLAN) {
          savedPrePlanMode = approvalMode;
        }
        approvalMode = mode;
      }),
      isInteractive: vi.fn(() => true),
      getExperimentalZedIntegration: vi.fn(() => false),
      getInputFormat: vi.fn(() => undefined),
      getSdkMode: vi.fn(() => false),
      isSessionWorkflowTodoContextActive: vi.fn(() => false),
      isTodoWriteEnabled: vi.fn(() => false),
      getToolRegistry: vi.fn(() => ({
        getAllToolNames: () => [ToolNames.TODO_WRITE],
      })),
    } as unknown as Config;

    tool = new EnterPlanModeTool(mockConfig);
  });

  describe('constructor and metadata', () => {
    it('should have correct tool name', () => {
      expect(tool.name).toBe('enter_plan_mode');
      expect(EnterPlanModeTool.Name).toBe('enter_plan_mode');
    });

    it('should have correct display name', () => {
      expect(tool.displayName).toBe('EnterPlanMode');
    });

    it('should have correct kind', () => {
      expect(tool.kind).toBe('think');
    });

    it('distinguishes shared design decisions from isolated questions', () => {
      const { description } = tool.schema;
      expect(description).toContain(
        'In default, auto-edit and auto, enter proactively',
      );
      expect(description).toContain(
        'If repeated questions reveal such a decision',
      );
      expect(description).toContain('a request for a written plan alone');
      expect(description).toContain(
        'Ask directly about a single missing detail',
      );
      expect(description).toContain('skip or leave plan mode');
      expect(description).toContain(
        'In YOLO, only enter if the user explicitly requests or confirms the switch this turn',
      );
    });

    it('should not defer (always visible)', () => {
      expect(tool.shouldDefer).toBe(false);
    });

    it('should exempt the complete reminder from output truncation', () => {
      expect(tool.maxOutputChars).toBe(Number.POSITIVE_INFINITY);
    });

    it('should expose only the userRequested flag in its schema', () => {
      expect(tool.schema.parametersJsonSchema).toEqual({
        type: 'object',
        properties: {
          userRequested: {
            type: 'boolean',
            description: expect.stringContaining('ONLY when the user'),
          },
        },
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      });
    });
  });

  describe('getDefaultPermission', () => {
    it('should always return allow', async () => {
      const invocation = tool.build({});
      const permission = await invocation.getDefaultPermission();
      expect(permission).toBe('allow');
    });
  });

  describe('execute', () => {
    it('should switch from DEFAULT to PLAN and save prePlanMode', async () => {
      approvalMode = ApprovalMode.DEFAULT;
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(savedPrePlanMode).toBe(ApprovalMode.DEFAULT);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should switch from AUTO_EDIT to PLAN', async () => {
      approvalMode = ApprovalMode.AUTO_EDIT;
      const invocation = tool.build({});
      await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(savedPrePlanMode).toBe(ApprovalMode.AUTO_EDIT);
    });

    it('should switch from AUTO to PLAN', async () => {
      approvalMode = ApprovalMode.AUTO;
      const invocation = tool.build({});
      await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(savedPrePlanMode).toBe(ApprovalMode.AUTO);
    });

    it('should not switch from YOLO to PLAN when the entry is unsolicited', async () => {
      // Regression: #5970. A YOLO user opted into low-friction execution;
      // silently switching to read-only Plan mode surprised them and then
      // blocked reads/writes they expected to proceed. A model-initiated
      // enter_plan_mode from YOLO must keep the current mode instead.
      approvalMode = ApprovalMode.YOLO;
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.YOLO);
      expect(savedPrePlanMode).toBeUndefined();
      expect(result.llmContent).toContain('YOLO');
      expect(result.llmContent).not.toContain('Plan mode is now active');
      // The model must be told how to honour an explicit user request.
      expect(result.llmContent).toContain('userRequested: true');
    });

    it('should not switch from YOLO to PLAN when userRequested is explicitly false', async () => {
      approvalMode = ApprovalMode.YOLO;
      const invocation = tool.build({ userRequested: false });
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.YOLO);
      expect(result.llmContent).toContain('YOLO');
      expect(result.llmContent).not.toContain('Plan mode is now active');
      expect(result.returnDisplay).toContain('Stayed in YOLO');
    });

    it('should treat userRequested as inert outside YOLO (DEFAULT enters PLAN normally)', async () => {
      // Defensive: the flag only gates the YOLO no-op. If it ever gained
      // significance in other modes, this pins the expected behavior.
      approvalMode = ApprovalMode.DEFAULT;
      const invocation = tool.build({ userRequested: true });
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(savedPrePlanMode).toBe(ApprovalMode.DEFAULT);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should switch from YOLO to PLAN when the user explicitly requested it', async () => {
      // The tool description instructs the model to call this only after the
      // user asks, and `/plan` is interactive-only — so this tool is the only
      // door into plan mode for headless/ACP sessions. A blanket YOLO guard
      // would make an explicit user request unreachable there.
      approvalMode = ApprovalMode.YOLO;
      const invocation = tool.build({ userRequested: true });
      const result = await invocation.execute(new AbortController().signal);

      // Preserve the YOLO mode so an approved plan exit can restore it.
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(savedPrePlanMode).toBe(ApprovalMode.YOLO);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should honour a user-requested YOLO entry in an ACP session', async () => {
      // Headless + ACP: no `/plan`, no Shift+Tab. This tool is the only path.
      approvalMode = ApprovalMode.YOLO;
      (mockConfig.isInteractive as ReturnType<typeof vi.fn>).mockReturnValue(
        false,
      );
      (
        mockConfig.getExperimentalZedIntegration as ReturnType<typeof vi.fn>
      ).mockReturnValue(true);

      const invocation = tool.build({ userRequested: true });
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('stays out of plan mode when no stream-json host can approve the plan', async () => {
      vi.mocked(mockConfig.isInteractive).mockReturnValue(false);
      vi.mocked(mockConfig.getInputFormat).mockReturnValue('stream-json');
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(result.llmContent).toContain('Cannot enter plan mode');
    });

    it('should return plan-only guidance in SDK mode', async () => {
      (mockConfig.getSdkMode as ReturnType<typeof vi.fn>).mockReturnValue(true);
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toBe(getPlanModeSystemReminder(true));
      expect(result.llmContent).toContain('Present your plan directly');
      expect(result.llmContent).not.toContain(
        'by calling the exit_plan_mode tool',
      );
    });

    it('passes the session workflow and todo_write gates through to the reminder', async () => {
      (
        mockConfig.isSessionWorkflowTodoContextActive as ReturnType<
          typeof vi.fn
        >
      ).mockReturnValue(true);
      (
        mockConfig.isTodoWriteEnabled as ReturnType<typeof vi.fn>
      ).mockReturnValue(true);
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toBe(
        getPlanModeSystemReminder(false, true, true),
      );
    });

    it('omits the todo recipe when todo_write is not in the registry', async () => {
      // A core-tools allowlist or deny rule can remove the tool while the
      // opt-in flag stays on; the reminder must not name a tool the model
      // cannot invoke.
      (
        mockConfig.isSessionWorkflowTodoContextActive as ReturnType<
          typeof vi.fn
        >
      ).mockReturnValue(true);
      (
        mockConfig.isTodoWriteEnabled as ReturnType<typeof vi.fn>
      ).mockReturnValue(true);
      (mockConfig.getToolRegistry as ReturnType<typeof vi.fn>).mockReturnValue({
        getAllToolNames: () => [ToolNames.READ_FILE],
      });
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toBe(
        getPlanModeSystemReminder(false, true, false),
      );
    });

    it('should be idempotent: already in PLAN does not call setApprovalMode', async () => {
      approvalMode = ApprovalMode.PLAN;
      savedPrePlanMode = ApprovalMode.AUTO;
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(savedPrePlanMode).toBe(ApprovalMode.AUTO);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should return error when setApprovalMode throws', async () => {
      (
        mockConfig.setApprovalMode as ReturnType<typeof vi.fn>
      ).mockImplementation(() => {
        throw new Error('trust gate');
      });
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('Failed to enter plan mode');
      expect(result.llmContent).toContain('trust gate');
    });

    it('rejects inside subagent context without changing approval mode', async () => {
      approvalMode = ApprovalMode.DEFAULT;
      const invocation = tool.build({});

      const result = await runWithAgentContext('agent-1', () =>
        invocation.execute(new AbortController().signal),
      );

      expect(result.llmContent).toContain('not available inside subagents');
      expect(result.llmContent).toContain('return your plan');
      expect(result.error?.message).toBe(result.llmContent);
      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.DEFAULT);
    });

    it('rejects inside teammate context without changing approval mode', async () => {
      approvalMode = ApprovalMode.AUTO_EDIT;
      const invocation = tool.build({});

      const result = await runWithTeammateIdentity(
        {
          agentId: 'agent@test',
          agentName: 'agent',
          teamName: 'test',
          isTeamLead: false,
        },
        () => invocation.execute(new AbortController().signal),
      );

      expect(result.llmContent).toContain('not available inside subagents');
      expect(result.llmContent).toContain('return your plan');
      expect(result.error?.message).toBe(result.llmContent);
      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.AUTO_EDIT);
    });
  });
});
