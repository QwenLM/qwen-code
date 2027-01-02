import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useMemo,
  useId,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { ChevronDown } from 'lucide-react';
import { isAgentTool } from '../../constants/toolNames.js';
import type { PermissionRequest, TodoItem } from '../../adapters/types';
import type { PlanApprovalSelection } from '../../chat-core/contract';
import {
  PlanApprovalFooter,
  type PlanApprovalConfig,
} from './PlanApprovalFooter';
import { useI18n } from '../../i18n';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { GoalApprovalContent } from './GoalApprovalContent';
import { PlanExecutionView } from './PlanExecutionView';
import { isExitPlanApprovalRequest } from '../../utils/todos';
import {
  getShadowAwareActiveElement,
  isEditableTarget,
  isFocusUnclaimed,
} from '../../utils/dom';
import {
  getEmptyMcpToolTitleDescription,
  isMachineToolDescription,
  isPlanTitlePlaceholder,
  localizeToolDisplayName,
  sanitizeControlChars,
} from './toolFormatting';
import {
  ThinkingTranslateButton,
  type SessionContentGenerator,
} from './AssistantMessage';
import { Markdown } from './Markdown';
import styles from './ToolApproval.module.css';
import { buildUnifiedDiff } from '../../utils/unifiedDiff';
import { DiffView } from './tools/DiffView';
import { useWebShellCustomization } from '../../customization';
import { BrowserNotificationControl } from './BrowserNotificationControl';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { MachineText } from '../ui/machine-text';
import { useLocalOnlyApproval } from '../../utils/local-only-approvals';

interface ToolApprovalProps {
  request: PermissionRequest;
  onConfirm: (
    id: string,
    selectedOption: string,
    planSelection?: PlanApprovalSelection,
  ) => void | Promise<void>;
  variant?: 'inline' | 'floating';
  disabled?: boolean;
  showBrowserNotifications?: boolean;
  /**
   * Whether this approval should pull keyboard focus to its safe-default option
   * when it becomes the topmost (visible) one — on appearance, or when a panel/
   * dialog that was covering it closes. Defaults to true. Split-view panes pass
   * false: each pane's approval stays visible side-by-side, so auto-focusing one
   * would steal focus from the pane the user is working in. Keyboard handling
   * itself is focus-scoped (an onKeyDown on the panel), so a keyboardActive=false
   * approval is still fully operable by keyboard once the user tabs/clicks into
   * it — it just never grabs focus on its own.
   */
  keyboardActive?: boolean;
  /**
   * Escape dismisses without recording a decision (the TUI approval dialog's
   * defer semantics). Default false keeps the tool-approval behavior where
   * Escape rejects the pending request. A persistent trust decision must
   * not be recordable by a habitual Escape.
   */
  escapeDismisses?: boolean;
  /** Called when Escape dismisses; only meaningful with escapeDismisses. */
  onDismiss?: () => void;
  /**
   * Id of an extra description the caller renders beside this panel, added to
   * `aria-describedby`. The Managed approvals card states there that the tool
   * arguments are unavailable, which is exactly the case where the panel's own
   * description (tool name only) would let a screen-reader user confirm blind.
   * Pass it only while that element is mounted, so no IDREF dangles.
   */
  extraDescriptionId?: string;
  planTodos?: readonly TodoItem[];
  planExecutionMode?: string;
  planApprovalConfig?: PlanApprovalConfig;
  generateContent?: SessionContentGenerator;
  /** Workspace the tool ran in, so a cwd-relative daemon title can match. */
  workspaceCwd?: string;
}

export function parseTitle(title?: string): {
  toolName: string;
  description: string;
} {
  if (!title) return { toolName: '', description: '' };
  const colonIdx = title.indexOf(': ');
  if (colonIdx > 0) {
    const prefix = title.slice(0, colonIdx);
    // Only split CLI-style titles such as "Bash: npm test". Descriptive
    // permission titles may contain ordinary prose like "(format: auto)";
    // treating those colons as separators corrupts the header into name/desc.
    if (!/^[A-Za-z][\w.-]{0,40}$/.test(prefix)) {
      return { toolName: title, description: '' };
    }
    return {
      toolName: prefix,
      description: title.slice(colonIdx + 2),
    };
  }
  return { toolName: title, description: '' };
}

function extractContentText(
  request: PermissionRequest,
  t: ReturnType<typeof useI18n>['t'],
) {
  const parts: string[] = [];
  let hasLocalizedGuidance = false;
  for (const block of request.content) {
    if (block.type === 'text' && block.text) {
      if (block.autoModeFallback) {
        const { reason, detail, inPlan } = block.autoModeFallback;
        const key =
          inPlan && reason === 'classifier_unavailable'
            ? 'approval.autoMode.plan_classifier_unavailable'
            : `approval.autoMode.${reason}`;
        const translated = t(key, { detail: detail ? ` (${detail})` : '' });
        if (translated !== key) {
          hasLocalizedGuidance = true;
          parts.push(translated);
          continue;
        }
      }
      parts.push(block.text);
    }
  }
  return { contentText: parts.join('\n'), hasLocalizedGuidance };
}

function isExecKind(request: PermissionRequest): boolean {
  // `toolKind` carries the ACP frame's kind (`execute` for shell tools);
  // `PermissionRequest.kind` is never assigned by any producer.
  const toolKind = request.toolKind?.toLowerCase();
  const toolName = request.toolName?.toLowerCase();
  return (
    toolKind === 'bash' ||
    toolKind === 'exec' ||
    toolKind === 'execute' ||
    toolKind === 'shell' ||
    toolName === 'run_shell_command'
  );
}

function getCommandFromRawInput(request: PermissionRequest): string | null {
  if (!request.rawInput) return null;
  const raw = request.rawInput;
  if (typeof raw.command === 'string') return raw.command;
  if (typeof raw.input === 'string') return raw.input;
  return null;
}

function getDescriptionText(request: PermissionRequest): string | undefined {
  const description = request.rawInput?.description;
  if (typeof description === 'string' && description.trim()) {
    return description.trim();
  }
  if (isPlanTitlePlaceholder(request.toolName, request.title)) {
    return undefined;
  }
  const emptyMcpDescription = getEmptyMcpToolTitleDescription(
    request.toolName,
    request.title,
    request.rawInput,
  );
  if (emptyMcpDescription !== undefined) {
    return emptyMcpDescription || undefined;
  }
  return request.title;
}

function getSafeDefaultIndex(
  options: PermissionRequest['options'],
  isAgent = false,
): number {
  if (isAgent) {
    // Launching the agent is the model's proposed next action: default the
    // selection to the one-shot allow instead of the reject button, and never
    // to a permanent allow rule.
    const allowOnceIdx = options.findIndex((o) => o.kind === 'allow_once');
    if (allowOnceIdx >= 0) return allowOnceIdx;
    // No one-shot option: fall back to the reject (safe) rather than landing
    // on a permanent allow rule.
    const rejectIdx = options.findIndex(
      (o) => o.kind === 'reject_once' || o.kind === 'reject_always',
    );
    return rejectIdx >= 0 ? rejectIdx : 0;
  }
  if (
    options.length > 1 &&
    (options[0].kind === 'allow_always' || options[0].kind === 'reject_always')
  ) {
    const saferIdx = options.findIndex(
      (o) => o.kind === 'allow_once' || o.kind === 'reject_once',
    );
    return saferIdx >= 0 ? saferIdx : 1;
  }
  return 0;
}

function getOptionRank(option: PermissionRequest['options'][number]): number {
  if (option.kind === 'reject_once' || option.kind === 'reject_always') {
    return 0;
  }
  if (option.kind === 'allow_always' && option.id === 'proceed_always_user') {
    return 1;
  }
  if (
    option.kind === 'allow_always' &&
    option.id === 'proceed_always_project'
  ) {
    return 2;
  }
  if (
    option.kind === 'allow_always' &&
    (option.id === 'proceed_always_server' ||
      option.id === 'proceed_always_tool')
  ) {
    return 3;
  }
  if (option.kind === 'allow_always') return 3;
  if (option.kind === 'allow_once') return 4;
  return 5;
}

function orderPermissionOptions(
  options: PermissionRequest['options'],
): PermissionRequest['options'] {
  return options
    .map((option, index) => ({ option, index }))
    .sort((a, b) => {
      const rankDelta = getOptionRank(a.option) - getOptionRank(b.option);
      return rankDelta === 0 ? a.index - b.index : rankDelta;
    })
    .map(({ option }) => option);
}

function getOptionI18nKey(
  option: PermissionRequest['options'][number],
): string | undefined {
  if (option.id === 'hooks_approve') return 'hooksApproval.approve';
  if (option.id === 'hooks_reject') return 'hooksApproval.reject';
  if (option.id === 'proceed_once_and_switch_to_default') {
    return 'approval.option.allowOnceAndSwitchToDefault';
  }
  if (option.id === 'restore_previous') {
    return 'approval.option.restorePrevious';
  }
  if (option.kind === 'allow_once') return 'approval.option.allowOnce';
  if (option.kind === 'reject_once') return 'approval.option.rejectOnce';
  if (option.kind === 'allow_always') {
    if (option.id === 'allow_session_workspace')
      return 'approval.option.sessionWorkspace';
    if (option.id === 'allow_session_directory')
      return 'approval.option.sessionDirectory';
    if (option.id === 'proceed_always_project')
      return 'approval.option.allowAlwaysProject';
    if (option.id === 'proceed_always_user')
      return 'approval.option.allowAlwaysUser';
    if (option.id === 'proceed_always_server')
      return 'approval.option.allowAlwaysServer';
    if (option.id === 'proceed_always_tool')
      return 'approval.option.allowAlwaysTool';
    if (option.id === 'proceed_always') return 'approval.option.allowAllEdits';
  }
  return undefined;
}

// Production producers (toPermissionOptions) emit distinct ids, so this
// rarely fires; it guards the key={option.id} React duplicate-key warning
// if a producer ever repeats an id.
function deduplicateOptions(
  options: PermissionRequest['options'],
): PermissionRequest['options'] {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.id)) return false;
    seen.add(option.id);
    return true;
  });
}

function prepareDisplayOptions(
  options: PermissionRequest['options'],
): PermissionRequest['options'] {
  return deduplicateOptions(orderPermissionOptions(options));
}

function isRejectOption(option: PermissionRequest['options'][number]): boolean {
  return option.kind === 'reject_once' || option.kind === 'reject_always';
}

export function ToolApproval({
  request,
  onConfirm,
  variant = 'inline',
  disabled = false,
  showBrowserNotifications = false,
  keyboardActive = true,
  escapeDismisses = false,
  onDismiss,
  extraDescriptionId,
  planTodos = [],
  planExecutionMode,
  planApprovalConfig,
  generateContent,
  workspaceCwd: workspaceCwdProp,
}: ToolApprovalProps) {
  const { t } = useI18n();
  const localOnly = useLocalOnlyApproval(request.id);
  // After a refusal only a cancel gets through from here; Reject sends one.
  const onlyCancel = localOnly === 'refused';
  const runtimeWorkspaceCwd = useOptionalWorkspaceRuntime()?.workspaceCwd;
  const workspaceCwd = workspaceCwdProp ?? runtimeWorkspaceCwd;
  const isAgent = isAgentTool(request.toolName);
  const isGoal = request.toolName === 'propose_goal';
  const isProjectHooks = request.toolName === 'project_hooks';
  const isExitPlanApproval = isExitPlanApprovalRequest(request);
  const hasPlanExecutionMode =
    isExitPlanApproval && planExecutionMode !== undefined;
  const displayOptions = useMemo(
    () =>
      prepareDisplayOptions(
        hasPlanExecutionMode
          ? request.options.filter(
              (option) =>
                option.id === 'restore_previous' ||
                option.id === 'execute_in_sub_session' ||
                option.id === 'allow' ||
                option.kind === 'reject_once' ||
                option.kind === 'reject_always',
            )
          : request.options.filter(
              (option) => option.id !== 'execute_in_sub_session',
            ),
      ),
    [request.options, hasPlanExecutionMode],
  );
  const offersSubSession = displayOptions.some(
    (option) => option.id === 'execute_in_sub_session',
  );
  const { directOptions, menuOptions, primaryOption } = useMemo(() => {
    const allowOptions = displayOptions.filter(
      (option) =>
        option.kind === 'allow_once' || option.kind === 'allow_always',
    );
    const rejectOptions = displayOptions.filter(isRejectOption);
    const oneShotOptions = allowOptions.filter(
      (option) => option.kind === 'allow_once',
    );
    const primary =
      oneShotOptions.find((option) =>
        offersSubSession
          ? option.id !== 'execute_in_sub_session'
          : option.id !== 'restore_previous' &&
            option.id !== 'proceed_once_and_switch_to_default',
      ) ?? oneShotOptions[0];
    if (
      rejectOptions.length > 1 ||
      allowOptions.length + rejectOptions.length !== displayOptions.length ||
      allowOptions.length === 0 ||
      (allowOptions.length === 1 && primary)
    ) {
      return {
        directOptions: displayOptions,
        menuOptions: [],
        primaryOption: undefined,
      };
    }
    return {
      directOptions: primary ? [...rejectOptions, primary] : rejectOptions,
      menuOptions: primary
        ? [primary, ...allowOptions.filter((option) => option !== primary)]
        : allowOptions,
      primaryOption: primary,
    };
  }, [displayOptions, offersSubSession]);
  const hasApprovalMenu = menuOptions.length > 0;
  const planSubOption = displayOptions.find(
    (option) => option.id === 'execute_in_sub_session',
  );
  const planHereOption = displayOptions.find(
    (option) =>
      option.kind === 'allow_once' && option.id !== 'execute_in_sub_session',
  );
  const planRejectOption = displayOptions.find(isRejectOption);
  const usesPlanApprovalFooter = Boolean(
    hasPlanExecutionMode &&
      offersSubSession &&
      planApprovalConfig &&
      planHereOption &&
      planSubOption,
  );
  const showsPlanWorkflow = planTodos.length > 0 && isExitPlanApproval;
  const focusableOptionIndexes = useMemo(
    () =>
      directOptions.flatMap((option, index) =>
        onlyCancel && !isRejectOption(option) ? [] : [index],
      ),
    [directOptions, onlyCancel],
  );
  const safeDefaultIndex = onlyCancel
    ? (focusableOptionIndexes[0] ?? -1)
    : getSafeDefaultIndex(directOptions, isAgent);
  // Prefer the localized label. Known producers give every option a distinct
  // i18n key (plan mode's restore_previous has its own), so this normally
  // localizes everything. The key count is a last-resort guard: if a future
  // producer repeats a generic key, those options fall back to the server's
  // distinct labels instead of identical buttons. An empty server label still
  // degrades to the localized text, never a blank button without an accessible
  // name.
  const labelForOption = useMemo(() => {
    const keyCount = new Map<string, number>();
    for (const option of displayOptions) {
      const key = getOptionI18nKey(option);
      if (key) keyCount.set(key, (keyCount.get(key) ?? 0) + 1);
    }
    return (option: PermissionRequest['options'][number]) => {
      if (isGoal && keyCount.get(getOptionI18nKey(option) ?? '') === 1) {
        if (option.kind === 'allow_once') return t('approval.goal.confirm');
        if (option.kind === 'reject_once') return t('approval.goal.reject');
      }
      if (offersSubSession && option.kind === 'allow_once') {
        return t(
          option.id === 'execute_in_sub_session'
            ? 'approval.option.executeInSubSession'
            : 'approval.option.executeHere',
          {
            mode: t(`mode.label.${planExecutionMode}`),
          },
        );
      }
      if (
        hasPlanExecutionMode &&
        (option.id === 'restore_previous' || option.id === 'allow')
      ) {
        return t('approval.option.executePlan', {
          mode: t(`mode.label.${planExecutionMode}`),
        });
      }
      if (showsPlanWorkflow || hasPlanExecutionMode) {
        // An exit_plan_mode approval emits two `allow_once` options, so this
        // cannot relabel by kind alone: `restore_previous` restores the
        // pre-plan approval mode (YOLO if the user entered plan from YOLO)
        // while the plain confirm keeps manual approval. Sharing one label
        // would hide that difference behind two identical buttons.
        if (
          option.kind === 'allow_once' &&
          option.id !== 'restore_previous' &&
          option.id !== 'proceed_once_and_switch_to_default'
        ) {
          return t('workflow.planReview.confirm');
        }
        if (option.kind === 'reject_once' || option.kind === 'reject_always') {
          return t('workflow.planReview.continuePlanning');
        }
      }
      const key = getOptionI18nKey(option);
      if (key && keyCount.get(key) === 1) return t(key);
      return option.label || (key ? t(key) : '');
    };
  }, [
    displayOptions,
    isGoal,
    showsPlanWorkflow,
    hasPlanExecutionMode,
    offersSubSession,
    planExecutionMode,
    t,
  ]);
  const [selected, setSelected] = useState(safeDefaultIndex);
  const selectedIndex =
    onlyCancel && !focusableOptionIndexes.includes(selected)
      ? safeDefaultIndex
      : selected;
  const [submissionState, setSubmissionState] = useState<{
    requestId: string;
    status: 'pending' | 'failed';
  } | null>(null);
  const submitting =
    submissionState?.requestId === request.id &&
    submissionState.status === 'pending';
  const actionsDisabled = disabled || (isGoal && submitting);
  const submissionFailed =
    submissionState?.requestId === request.id &&
    submissionState.status === 'failed';
  const requestRef = useRef(request);
  requestRef.current = request;
  const selectedRef = useRef(selectedIndex);
  selectedRef.current = selectedIndex;
  const submittedRef = useRef(false);
  const safeDefaultIndexRef = useRef(safeDefaultIndex);
  safeDefaultIndexRef.current = safeDefaultIndex;
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const focusedButtonRef = useRef<HTMLButtonElement | null>(null);
  const headingId = useId();
  const questionId = useId();
  const descId = useId();
  const commandId = useId();
  const contentId = useId();

  // Reset only when a NEW request arrives. Reading the safe default through a
  // ref keeps this keyed strictly to request identity: if the same request's
  // options (and thus its safe default) change mid-flight, re-running the
  // effect would clear submittedRef and re-enable a second confirm for a
  // request the user already answered.
  useEffect(() => {
    submittedRef.current = false;
    setSubmissionState(null);
    selectedRef.current = safeDefaultIndexRef.current;
    setSelected(safeDefaultIndexRef.current);
  }, [request.id]);

  const parsedTitle = parseTitle(request.title);
  const rawToolName =
    request.toolName || parsedTitle.toolName || request.kind || 'Tool';
  const toolName = isGoal
    ? t('approval.goal.title')
    : isProjectHooks
      ? t('hooksApproval.title')
      : showsPlanWorkflow
        ? t('workflow.planReview.title')
        : localizeToolDisplayName(rawToolName, t);
  const descriptionText =
    showsPlanWorkflow || isGoal ? undefined : getDescriptionText(request);
  // The provenance flag describes the daemon title, not `rawInput.description`
  // prose, so it applies only when the title is the text the card shows.
  // Without provenance, reuse the transcript's machine-text heuristic.
  const descriptionIsMachine =
    descriptionText !== undefined &&
    descriptionText === request.title &&
    (request.titleIsMachine ??
      isMachineToolDescription(
        {
          callId: request.toolCallId ?? request.id,
          toolName: request.toolName ?? '',
          status: 'pending',
          title: request.title,
          args: request.rawInput,
        },
        descriptionText,
        workspaceCwd,
      ));
  const { contentText, hasLocalizedGuidance } = extractContentText(request, t);
  const goalObjective =
    typeof request.rawInput?.objective === 'string'
      ? request.rawInput.objective
      : '';
  const showsContent = Boolean(
    contentText && (request.contentIsInput || contentText !== request.title),
  );

  const confirm = useCallback(
    (optionId: string, planSelection?: PlanApprovalSelection) => {
      if (disabled || submittedRef.current) return;
      let choice = optionId;
      if (onlyCancel) {
        const option = requestRef.current.options.find(
          (entry) => entry.id === optionId,
        );
        if (!option || !isRejectOption(option)) return;
        choice = '';
      }
      submittedRef.current = true;
      const requestId = requestRef.current.id;
      if (isGoal) {
        setSubmissionState({ requestId, status: 'pending' });
      }
      const onFailure = () => {
        // A late rejection must not re-arm a newer request's submission.
        if (requestRef.current.id === requestId) {
          submittedRef.current = false;
          if (isGoal) {
            setSubmissionState({ requestId, status: 'failed' });
          }
        }
      };
      try {
        const submission = planSelection
          ? onConfirm(requestId, choice, planSelection)
          : onConfirm(requestId, choice);
        if (submission) void submission.catch(onFailure);
      } catch {
        onFailure();
      }
    },
    [onConfirm, disabled, isGoal, onlyCancel],
  );

  const focusOption = useCallback((index: number) => {
    const target = optionRefs.current[index] ?? menuTriggerRef.current;
    if (!target) return;
    // A bare .focus() is a no-op when the option already has focus, so a new
    // request that lands on the same index wouldn't re-announce for screen
    // readers. Blur first to force a re-focus indication in that edge case.
    if (document.activeElement === target) target.blur();
    target.focus();
  }, []);

  // Pull focus to the safe-default option when this approval becomes the
  // topmost one — on appearance (false→true) or when a new request arrives
  // while already active. Initializing the prev flag to false makes the first
  // mount with keyboardActive=true count as a transition, so an approval that is
  // already topmost on mount still focuses its default.
  const prevKeyboardActiveRef = useRef(false);
  const prevRequestIdRef = useRef(request.id);
  // Must be a layout effect, not a passive one: the commit that mounts this
  // overlay also hides the composer, and sibling layout effects can force a
  // synchronous style recalculation (by reading layout) before any passive
  // effect runs — Chromium drops focus from the just-hidden composer during
  // that recalculation, so a passive guard would read `body` and miss.
  // Layout effects run right after DOM mutation, before any recalculation,
  // while the hidden composer still holds focus.
  useLayoutEffect(() => {
    const wasActive = prevKeyboardActiveRef.current;
    const prevRequestId = prevRequestIdRef.current;
    prevKeyboardActiveRef.current = keyboardActive;
    prevRequestIdRef.current = request.id;
    if (!keyboardActive) return;
    const requestChanged = request.id !== prevRequestId;
    if (wasActive && !requestChanged) return;
    // The approval can appear while the user is mid-typing in the composer:
    // the same commit hides the composer and mounts this overlay. Grabbing
    // focus would redirect the in-progress keystrokes — Enter-to-send, Space,
    // digits — to the safe-default option and can confirm the request
    // unintentionally. Yield to the editable target; the dialog stays
    // reachable by Tab/click.
    if (isEditableTarget(getShadowAwareActiveElement(panelRef.current))) {
      return;
    }
    // Fresh request → safe default; same request re-activated (e.g. a covering
    // panel closed) → restore the option the user had selected rather than
    // snapping focus back to the default and silently changing their choice.
    focusOption(requestChanged ? safeDefaultIndex : selectedRef.current);
  }, [keyboardActive, request.id, focusOption, safeDefaultIndex]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const focused = focusedButtonRef.current;
    if (!onlyCancel || actionsDisabled || !panel || !focused?.disabled) return;
    if (
      panel.contains(focused) &&
      (getShadowAwareActiveElement(panel) === focused ||
        isFocusUnclaimed(panel.getRootNode()))
    ) {
      focusOption(selectedRef.current);
    }
  }, [onlyCancel, actionsDisabled, focusOption]);

  const selectAndFocus = useCallback(
    (index: number) => {
      selectedRef.current = index;
      setSelected(index);
      focusOption(index);
    },
    [focusOption],
  );

  const moveSelection = useCallback(
    (delta: number) => {
      const count = focusableOptionIndexes.length;
      if (count === 0) return;
      // Compute from the ref (kept in sync) so rapid key repeats advance
      // correctly even before React re-renders, and keep the state updater pure
      // (no focus() side effect inside it).
      const current = onlyCancel
        ? focusableOptionIndexes.indexOf(selectedRef.current)
        : selectedRef.current;
      const next = (current + delta + count) % count;
      selectAndFocus(focusableOptionIndexes[next]);
    },
    [focusableOptionIndexes, onlyCancel, selectAndFocus],
  );

  // Keyboard handling is scoped to the panel (onKeyDown), so it only fires while
  // focus is inside this approval — a keypress can never confirm a different
  // pane's request. Arrow/j/k move focus (roving tabindex); Enter/Space confirm
  // the focused option natively; digits confirm by position; Escape rejects.
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        e.defaultPrevented ||
        // React events from portaled dialogs bubble through the component
        // tree even though their DOM targets are outside the approval.
        (e.target instanceof Node && !e.currentTarget.contains(e.target)) ||
        (e.target instanceof Element &&
          ((e.key !== 'Escape' &&
            e.target.closest('[data-plan-interactive]')) ||
            e.target.closest('[data-approval-shortcuts-ignore]')))
      ) {
        return;
      }
      if (
        e.currentTarget.querySelector('[data-web-shell-notification-open]') &&
        !isEditableTarget(e.target) &&
        ((e.key >= '1' && e.key <= '9') ||
          ((e.key === 'Enter' || e.key === ' ') &&
            e.target instanceof Element &&
            e.target.closest('[data-web-shell-permission-option]')))
      ) {
        e.preventDefault();
        return;
      }

      const count = directOptions.length;
      if (e.key === 'ArrowDown' || e.key === 'j') {
        e.preventDefault();
        moveSelection(1);
      } else if (e.key === 'ArrowUp' || e.key === 'k') {
        e.preventDefault();
        moveSelection(-1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        selectAndFocus(focusableOptionIndexes[0] ?? 0);
      } else if (e.key === 'End') {
        const last = focusableOptionIndexes.at(-1);
        if (last === undefined) return;
        e.preventDefault();
        selectAndFocus(last);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (escapeDismisses) {
          onDismiss?.();
          return;
        }
        const reject = requestRef.current.options.find(isRejectOption);
        if (reject) confirm(reject.id);
      } else if (e.key >= '1' && e.key <= '9') {
        const idx = parseInt(e.key, 10) - 1;
        if (idx < count) {
          e.preventDefault();
          if (usesPlanApprovalFooter && directOptions[idx] === planHereOption) {
            optionRefs.current[idx]?.click();
          } else {
            confirm(directOptions[idx].id);
          }
        }
      }
    },
    [
      directOptions,
      focusableOptionIndexes,
      moveSelection,
      confirm,
      selectAndFocus,
      escapeDismisses,
      onDismiss,
      usesPlanApprovalFooter,
      planHereOption,
    ],
  );

  const isExec = isExecKind(request);
  const { hostOwnsEditDiffPreview } = useWebShellCustomization();
  const diffs = useMemo(
    () =>
      hostOwnsEditDiffPreview
        ? []
        : request.content
            .filter((block) => block.type === 'diff')
            .map((block) => {
              const oldText = block.oldText ?? '';
              const newText = block.newText ?? '';
              // Approval cards render into an [role=alertdialog] and stay
              // synchronous — a giant edit here freezes the panel and makes
              // the deletion/addition rows unreadable at a glance. Gate on
              // the raw payload before running the LCS; the transcript
              // completed-edit view calls buildUnifiedDiff directly and
              // keeps its previous coarse rendering.
              const OMITTED =
                ' Diff omitted because it is too large to display safely.';
              const tooManyChars = oldText.length + newText.length > 100_000;
              const oldLines = oldText ? oldText.split('\n').length : 0;
              const newLines = newText ? newText.split('\n').length : 0;
              const tooManyLines = oldLines + newLines > 1_000;
              return {
                path: block.path,
                diff:
                  tooManyChars || tooManyLines
                    ? OMITTED
                    : buildUnifiedDiff(oldText, newText),
              };
            }),
    [request.content, hostOwnsEditDiffPreview],
  );
  const filePath = diffs.length === 1 ? diffs[0].path : undefined;
  const separator = filePath?.startsWith('/') ? '/' : '\\';
  const fileName = filePath?.split(separator).at(-1) ?? '';
  // Compare the original strings, not display paths: different directories
  // can share a basename. The full path stays visible in the diff header.
  const duplicateWriteTitle = Boolean(
    fileName &&
      filePath &&
      /^(?:\/|[A-Za-z]:\\)/.test(filePath) &&
      request.toolName === 'write_file' &&
      descriptionIsMachine &&
      !request.rawInput?.description &&
      request.rawInput?.file_path === filePath &&
      (descriptionText === `Writing to ${filePath}` ||
        (workspaceCwd &&
          filePath.startsWith(`${workspaceCwd}${separator}`) &&
          descriptionText ===
            `Writing to ${filePath.slice(workspaceCwd.length + 1)}`)),
  );
  const command = getCommandFromRawInput(request);
  // `rawInput.command` is model-supplied and reaches this block verbatim, so
  // neutralise the invisible controls `sanitizeControlChars` covers — C0/ANSI,
  // C1, and the bidi embedding/isolate controls — before an approver reads it.
  // That is the whole of its coverage: zero-width and line/paragraph separator
  // code points are not in its character class and still pass through here.
  // The raw `command` is kept for execution and for the explain button below.
  const commandDisplay = sanitizeControlChars(command ?? '');
  // The description is model-supplied too (`rawInput.description`, or a title
  // built from the tool's own `getDescription()`), and renders one element
  // above the command block, in its tooltip and in the `aria-describedby`
  // target. Sanitise the text only: the element gate below must stay on the
  // raw value or the IDREF dangles.
  const descriptionDisplay = descriptionText
    ? sanitizeControlChars(descriptionText)
    : undefined;
  const showsCommandBlock =
    !isGoal && Boolean((isExec && command) || showsContent);
  // Exec warnings (e.g. command-substitution notices) arrive as real content
  // blocks, not the input fallback — render them next to the command instead
  // of letting the command block swallow them.
  const execWarningsText =
    isExec && command && showsContent && !request.contentIsInput
      ? contentText
      : null;
  // The warnings text interpolates the model's raw `directory` argument
  // (see `buildOutsideWorkspaceWarning`), so treat it like the command.
  const execWarningsDisplay = execWarningsText
    ? sanitizeControlChars(execWarningsText)
    : undefined;
  // The content text is model- or peer-supplied as well, and this block renders
  // it in the body, in the `title` tooltip and as the `aria-describedby`
  // target. Neutralise the text only: `showsContent` above stays on the raw
  // value so the IDREF is still gated by whether the element renders.
  // The inert Markdown render strips controls after parsing (character
  // references decode to them, including named references and literal
  // code points alike), so the source stays literal here: the plain-text
  // surfaces (title, sr-only) show what a raw `<pre>` would have shown.
  const contentDisplay = sanitizeControlChars(contentText);
  const questionText = isGoal
    ? t('approval.goal.hint')
    : isProjectHooks
      ? t('hooksApproval.description')
      : showsPlanWorkflow
        ? t('workflow.planReview.question')
        : isAgent
          ? t('approval.launchAgentQuestion')
          : isExec
            ? t('approval.execQuestion', { tool: toolName })
            : t('approval.changeQuestion');

  const approvalMenuLabel = t('approval.option.approvalScopes');
  function renderOption(
    option: PermissionRequest['options'][number],
    index: number,
  ) {
    const isSelected = index === selectedIndex;
    return (
      <button
        key={option.id}
        type="button"
        ref={(el) => {
          optionRefs.current[index] = el;
        }}
        className={`${styles.option} ${
          option.kind === 'allow_once'
            ? styles.optionPrimary
            : styles.optionSecondary
        }`}
        data-web-shell-permission-option
        disabled={actionsDisabled || (onlyCancel && !isRejectOption(option))}
        data-option-id={option.id}
        tabIndex={isSelected ? 0 : -1}
        role={hasApprovalMenu ? undefined : 'radio'}
        aria-checked={hasApprovalMenu ? undefined : isSelected}
        aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
        onClick={() => confirm(option.id)}
        onFocus={() => {
          selectedRef.current = index;
          setSelected(index);
        }}
      >
        <span className={styles.label} data-web-shell-option-label>
          {labelForOption(option)}
        </span>
      </button>
    );
  }

  return (
    <div
      ref={panelRef}
      className={[
        styles.approval,
        variant === 'floating' && styles.floating,
        variant === 'floating' && isExitPlanApproval && styles.floatingWorkflow,
        isGoal && styles.goalApproval,
      ]
        .filter(Boolean)
        .join(' ')}
      data-web-shell-permission-panel
      data-web-shell-goal-approval={isGoal || undefined}
      aria-busy={isGoal ? submitting : undefined}
      role="alertdialog"
      aria-labelledby={headingId}
      // Expose the question, the tool description, and the command/content to
      // assistive tech — SR users must hear WHAT will run (e.g. `rm -rf …`), not
      // just "Allow run_shell_command?", before confirming. Only reference ids
      // whose elements actually render, so there are no dangling ARIA IDREFs
      // (axe-core aria-valid-attr-value) when description/command are absent.
      aria-describedby={[
        questionId,
        descriptionText ? descId : null,
        extraDescriptionId ?? null,
        showsCommandBlock || isGoal ? commandId : null,
        execWarningsText ? contentId : null,
      ]
        .filter(Boolean)
        .join(' ')}
      onFocus={(event) => {
        focusedButtonRef.current =
          event.target instanceof HTMLButtonElement ? event.target : null;
      }}
      onBlur={(event) => {
        // Keep the reference when disabling the button itself dropped focus.
        if (
          event.relatedTarget !== null ||
          !focusedButtonRef.current?.disabled
        ) {
          focusedButtonRef.current = null;
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.header}>
        <span className={styles.name} id={headingId}>
          <span className={styles.approvalState}>
            {t('sessionsOverview.status.needsApproval')}
          </span>
          {' · '}
          {toolName}
          {duplicateWriteTitle && (
            <strong>
              {' '}
              <MachineText>{sanitizeControlChars(fileName)}</MachineText>
            </strong>
          )}
        </span>
        {showBrowserNotifications && <BrowserNotificationControl />}
      </div>

      {descriptionText && !duplicateWriteTitle && (
        <div className={styles.desc} id={descId} title={descriptionDisplay}>
          {descriptionIsMachine ? (
            <MachineText>{descriptionDisplay}</MachineText>
          ) : (
            descriptionDisplay
          )}
        </div>
      )}

      {isGoal ? (
        <GoalApprovalContent
          key={request.id}
          id={commandId}
          objective={goalObjective}
          content={contentText || (goalObjective ? '' : request.title || '')}
        />
      ) : isExec && command ? (
        <>
          <div className={styles.code}>
            <pre
              className={styles.codeBlock}
              id={commandId}
              title={commandDisplay}
            >
              {commandDisplay}
            </pre>
          </div>
          {execWarningsText && (
            <pre
              className={styles.content}
              dir={hasLocalizedGuidance ? 'auto' : 'ltr'}
              id={contentId}
              title={execWarningsDisplay}
            >
              {execWarningsDisplay}
            </pre>
          )}
        </>
      ) : showsContent ? (
        isExitPlanApproval ? (
          // The plan is model-written markdown (the exit_plan_mode schema
          // promises "Supports markdown"), so render it with the same
          // Markdown primitive the assistant transcript uses instead of a
          // raw <pre>. Model-supplied text, so it is control-char sanitized
          // like every other approval render site. The dialog is a
          // render-only surface, so the plan renders inert (links as plain
          // labels, images as alt text): a link or image in the model's
          // plan must not fire navigation or a network request.
          // `data-plan-interactive` (the same opt-out the diff rows below
          // use) keeps digits and arrows from moving the approval selection
          // when focus is on a focusable widget inside the plan (the
          // footnote trigger, a copy button), while Escape still rejects.
          // The portaled footnote popover renders outside this attribute,
          // so the card marks itself `data-approval-shortcuts-ignore`
          // instead (see FootnoteCard).
          // aria-describedby points at a visually hidden node carrying the
          // sanitized plain text, not at the markdown container: the
          // rendered markdown holds focusable controls (fenced-block Copy
          // buttons, footnote "View N references" buttons), and a
          // described-by target's text alternative includes its
          // descendants' labels — the plan would be announced with "Copy"
          // and "View 1 references" spliced into the steps.
          <>
            {/* The plan container must stay the sheet's direct flex child:
                an anonymous wrapper here would match
                .floatingWorkflow > :not(.planContent) { flex-shrink: 0 }
                and the plan could no longer shrink behind the footer. */}
            <span id={commandId} className="sr-only">
              {contentDisplay}
            </span>
            <div
              className={`${styles.content} ${styles.planContent}`}
              data-plan-interactive
              title={contentDisplay}
            >
              <Markdown content={contentDisplay} inert tableMode="basic" />
            </div>
          </>
        ) : (
          <pre className={styles.content} id={commandId} title={contentDisplay}>
            {contentDisplay}
          </pre>
        )
      ) : null}

      {diffs.length > 0 && (
        // `data-plan-interactive` is the existing Escape-exempt opt-out the
        // panel's handleKeyDown already recognises: it lets Arrow/j/k/Home/End
        // reach the focused diff row for native scroll instead of moving the
        // approval selection, while Escape still bubbles up and rejects.
        <div className={styles.content} data-plan-interactive>
          {diffs.map((block, index) => (
            <div key={index}>
              <div id={duplicateWriteTitle ? descId : undefined}>
                <MachineText>
                  {sanitizeControlChars(block.path ?? '')}
                </MachineText>
              </div>
              <DiffView
                diff={block.diff}
                fillScrollRegion={variant === 'floating'}
              />
            </div>
          ))}
        </div>
      )}

      {showsPlanWorkflow && (
        <div className={styles.workflow}>
          <PlanExecutionView todos={planTodos} tools={[]} tasks={[]} />
        </div>
      )}

      <div
        className={isGoal ? styles.goalHint : styles.question}
        id={questionId}
      >
        {questionText}
      </div>

      {localOnly && (
        <div
          className={styles.localOnly}
          role={localOnly === 'refused' ? 'alert' : undefined}
        >
          {t(
            localOnly === 'refused'
              ? 'approval.localOnly.refused'
              : 'approval.localOnly.hint',
          )}
        </div>
      )}

      {isGoal && (
        <div className={styles.goalFeedback}>
          {submissionFailed ? (
            <span role="alert">{t('approval.goal.failed')}</span>
          ) : (
            <span role="status">
              {submitting ? t('approval.goal.pending') : ''}
            </span>
          )}
        </div>
      )}

      {usesPlanApprovalFooter &&
      planApprovalConfig &&
      planHereOption &&
      planSubOption ? (
        <PlanApprovalFooter
          request={request}
          config={planApprovalConfig}
          rejectOption={planRejectOption}
          hereOption={planHereOption}
          subOption={planSubOption}
          disabled={actionsDisabled}
          onlyCancel={onlyCancel}
          rejectButtonRef={(el) => {
            if (planRejectOption) {
              const idx = directOptions.indexOf(planRejectOption);
              if (idx >= 0) optionRefs.current[idx] = el;
            }
          }}
          primaryButtonRef={(el) => {
            const idx = directOptions.indexOf(planHereOption);
            if (idx >= 0) optionRefs.current[idx] = el;
          }}
          rejectTabIndex={
            planRejectOption &&
            directOptions.indexOf(planRejectOption) === selectedIndex
              ? 0
              : -1
          }
          primaryTabIndex={
            directOptions.indexOf(planHereOption) === selectedIndex ? 0 : -1
          }
          onConfirm={(optionId, selection) => confirm(optionId, selection)}
          onFocusOption={(optionId) => {
            const idx = directOptions.findIndex(
              (option) => option.id === optionId,
            );
            if (idx >= 0) {
              selectedRef.current = idx;
              setSelected(idx);
            }
          }}
        />
      ) : (
        <div
          className={[
            styles.footer,
            isExec &&
              command &&
              generateContent &&
              styles.footerWithExplanation,
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {isExec && command && generateContent && (
            <div className={styles.explainRow}>
              <ThinkingTranslateButton
                key={request.id}
                content={command}
                generateContent={generateContent}
                className={styles.explainButton}
                mode="explain-shell"
              />
            </div>
          )}

          <div
            className={styles.options}
            role={hasApprovalMenu ? 'group' : 'radiogroup'}
          >
            {directOptions.map((option, index) =>
              option === primaryOption ? null : renderOption(option, index),
            )}
            {hasApprovalMenu && (
              <div className={primaryOption ? styles.splitAction : undefined}>
                {primaryOption &&
                  renderOption(primaryOption, directOptions.length - 1)}
                <DropdownMenu key={request.id} modal={false}>
                  <DropdownMenuTrigger
                    ref={
                      directOptions.length === 0 ? menuTriggerRef : undefined
                    }
                    className={`${styles.option} ${styles.optionPrimary} ${styles.menuTrigger}`}
                    disabled={actionsDisabled || onlyCancel}
                    aria-label={approvalMenuLabel}
                  >
                    {!primaryOption && approvalMenuLabel}
                    <ChevronDown size={16} aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    side="top"
                    className={`w-max ${styles.approvalMenu}`}
                    data-approval-shortcuts-ignore
                  >
                    {menuOptions.map((option) => (
                      <DropdownMenuItem
                        key={option.id}
                        className={`px-2 py-1.5 text-xs font-medium ${styles.approvalMenuItem}`}
                        data-web-shell-permission-option
                        data-option-id={option.id}
                        disabled={actionsDisabled}
                        onSelect={() => confirm(option.id)}
                      >
                        <span data-web-shell-option-label>
                          {labelForOption(option)}
                          {(option.id === 'allow_session_workspace' ||
                            option.id === 'allow_session_directory') && (
                            <span
                              className="block text-muted-foreground"
                              dir="ltr"
                            >
                              {sanitizeControlChars(
                                option.label.split('\n')[1] ?? '',
                              )}
                            </span>
                          )}
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
