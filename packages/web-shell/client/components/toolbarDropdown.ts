export interface ToolbarDropdownItem {
  id: string;
  label: string;
  searchText?: string;
}

export function filterToolbarDropdownItems<T extends ToolbarDropdownItem>(
  items: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...items];
  return items.filter((item) =>
    `${item.label}\n${item.searchText ?? ''}`
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

export function getToolbarItemVisibility({
  availableWidth,
  items,
}: {
  availableWidth: number;
  items: ReadonlyArray<{
    id: string;
    expansionWidth: number;
    ready?: boolean;
  }>;
}): Record<string, boolean> {
  const visibility = Object.fromEntries(
    items.map((item) => [item.id, item.ready !== false]),
  );
  let usedWidth = items.reduce(
    (total, item) => total + (visibility[item.id] ? item.expansionWidth : 0),
    0,
  );

  for (const item of items) {
    if (usedWidth <= availableWidth) break;
    if (!visibility[item.id]) continue;
    visibility[item.id] = false;
    usedWidth -= item.expansionWidth;
  }

  return visibility;
}

export function getToolbarItemVisibilityWithHysteresis({
  availableWidth,
  items,
  currentVisibility,
  expansionMargin,
}: {
  availableWidth: number;
  items: ReadonlyArray<{
    id: string;
    expansionWidth: number;
    ready?: boolean;
  }>;
  currentVisibility: Readonly<Record<string, boolean>>;
  expansionMargin: number;
}): Record<string, boolean> {
  const collapseVisibility = getToolbarItemVisibility({
    availableWidth,
    items,
  });
  const expansionVisibility = getToolbarItemVisibility({
    availableWidth: Math.max(0, availableWidth - expansionMargin),
    items,
  });

  return Object.fromEntries(
    items.map((item) => [
      item.id,
      currentVisibility[item.id]
        ? collapseVisibility[item.id]
        : expansionVisibility[item.id],
    ]),
  );
}

export function getToolbarExpansionBudget({
  toolbarWidth,
  leadingWidth,
  rightWidth,
  currentExpansionWidth,
  gap,
}: {
  toolbarWidth: number;
  leadingWidth: number;
  rightWidth: number;
  currentExpansionWidth: number;
  gap: number;
}): number {
  const fixedLeadingWidth = Math.max(0, leadingWidth - currentExpansionWidth);
  return Math.max(0, toolbarWidth - rightWidth - fixedLeadingWidth - gap);
}

export type MobileComposerLayoutTier = 'narrow' | 'medium' | 'wide';

const MOBILE_CONTEXT_INLINE_MIN_WIDTH = 420;
const MOBILE_CONTEXT_WIDE_MIN_WIDTH = 560;

export function resolveMobileLayoutTier(
  width: number,
): MobileComposerLayoutTier {
  if (width >= MOBILE_CONTEXT_WIDE_MIN_WIDTH) return 'wide';
  if (width >= MOBILE_CONTEXT_INLINE_MIN_WIDTH) return 'medium';
  return 'narrow';
}

export function resolveMobileComposerRows({
  controlsRowEnabled,
  isMobile,
  isSimple,
  mobileVoiceActive,
  tier,
  mobileFocused,
  contextMenuOpen,
  contextChipPlacement,
  hasWorkspaceContext,
  hasGitContext,
  hasSessionControls,
  modelLabelReady,
  visibility,
}: {
  controlsRowEnabled: boolean;
  isMobile: boolean;
  isSimple: boolean;
  mobileVoiceActive: boolean;
  tier: MobileComposerLayoutTier;
  mobileFocused: boolean;
  contextMenuOpen: boolean;
  contextChipPlacement: 'toolbar' | 'below' | 'header' | 'external';
  hasWorkspaceContext: boolean;
  hasGitContext: boolean;
  hasSessionControls: boolean;
  modelLabelReady: boolean;
  visibility: Readonly<{
    plan: boolean;
    workflow: boolean;
    model: boolean;
  }>;
}): {
  mobileContextRowVisible: boolean;
  mobileBelowContextRowVisible: boolean;
  showMobileControlsRow: boolean;
  showPlanLabel: boolean;
  showWorkflowLabel: boolean;
  showModelLabel: boolean;
} {
  const activeMobileChrome = isMobile && !isSimple && !mobileVoiceActive;
  const hasInlineContext =
    contextChipPlacement === 'external'
      ? false
      : (contextChipPlacement !== 'header' && hasWorkspaceContext) ||
        hasGitContext;
  const hasBelowContext =
    contextChipPlacement === 'external'
      ? false
      : contextChipPlacement === 'header'
        ? hasGitContext
        : hasInlineContext;
  const showMobileControlsRow =
    activeMobileChrome &&
    controlsRowEnabled &&
    tier === 'narrow' &&
    hasSessionControls;
  return {
    mobileContextRowVisible:
      activeMobileChrome && tier !== 'narrow' && hasInlineContext,
    mobileBelowContextRowVisible:
      activeMobileChrome &&
      tier === 'narrow' &&
      (!mobileFocused || contextMenuOpen) &&
      hasBelowContext,
    showMobileControlsRow,
    showPlanLabel: showMobileControlsRow ? true : visibility.plan,
    showWorkflowLabel: showMobileControlsRow ? true : visibility.workflow,
    showModelLabel: showMobileControlsRow ? modelLabelReady : visibility.model,
  };
}

const SESSION_CONTROL_BUTTON_ATTRS = [
  'data-web-shell-mode-button',
  'data-web-shell-model-button',
  'data-web-shell-plan-button',
  'data-web-shell-workflow-chip',
] as const;

export function resolveSessionControlFocusSelector(
  element: Element | null,
): string | null {
  if (!(element instanceof HTMLElement)) return null;
  for (const attr of SESSION_CONTROL_BUTTON_ATTRS) {
    if (element.hasAttribute(attr)) return `[${attr}]`;
  }
  if (element.closest('[data-web-shell-workflow-switch]')) {
    return '[data-web-shell-workflow-switch] [role="switch"]';
  }
  if (element.closest('[data-web-shell-plan-control]')) {
    return '[data-web-shell-plan-control] [role="switch"]';
  }
  return null;
}

export function restoreMovedSessionControlFocus(
  root: HTMLElement | null,
  selector: string | null,
): void {
  if (!selector || !root) return;
  const target = root.querySelector<HTMLElement>(selector);
  // Only native `disabled` is skipped, where .focus() is a no-op anyway. The
  // Plan/Workflow chips use `aria-disabled` precisely so a busy chip stays
  // focusable, so declining those would drop focus to the body instead of
  // keeping the user's place across the row move.
  if (target && !(target instanceof HTMLButtonElement && target.disabled)) {
    target.focus();
  }
}

export function resolveToolbarModelLabel({
  currentModelLabel,
  lastConfirmedModelLabel,
}: {
  currentModelLabel: string;
  lastConfirmedModelLabel: string;
}): {
  modelLabel: string;
  modelLabelReady: boolean;
  nextConfirmedModelLabel: string;
} {
  const nextConfirmedModelLabel = currentModelLabel || lastConfirmedModelLabel;
  return {
    modelLabel: nextConfirmedModelLabel,
    modelLabelReady: Boolean(nextConfirmedModelLabel),
    nextConfirmedModelLabel,
  };
}

export function measureMobileLiveToolbarBudget({
  toolbarWidth,
  leadingWidth,
  currentExpansionWidth,
  gap,
  toolbarRight,
  rightGap,
  toggle,
  isMobile,
  showAddMenuAction,
  mobileVoiceActive,
  liveVoiceSupported,
  liveInlineAllowed,
}: {
  toolbarWidth: number;
  leadingWidth: number;
  currentExpansionWidth: number;
  gap: number;
  toolbarRight: HTMLElement;
  rightGap: number;
  toggle: HTMLElement | null;
  isMobile: boolean;
  showAddMenuAction: boolean;
  mobileVoiceActive: boolean;
  liveVoiceSupported: boolean;
  liveInlineAllowed: boolean;
}): {
  labelBudget: number;
  mobileLiveTriggerFits: boolean;
} {
  const toggleSpace = toggle
    ? toggle.getBoundingClientRect().width + rightGap
    : 0;
  const liveInline = isMobile
    ? toolbarRight.querySelector<HTMLElement>(
        '[data-web-shell-live-inline-trigger]',
      )
    : null;
  const liveInlineSpace = liveInline
    ? liveInline.getBoundingClientRect().width +
      (Number.parseFloat(getComputedStyle(liveInline).marginInlineStart) || 0) +
      rightGap
    : 0;
  const liveInlineActive = liveInline?.dataset.active === 'true';
  // Measure direct visible children excluding optional controls so a transient
  // flex-wrap frame cannot under-report toolbarRight's width while Live is enabled.
  let unwrappedRightWidth = 0;
  if (isMobile && liveVoiceSupported) {
    let visibleChildren = 0;
    for (const child of Array.from(toolbarRight.children)) {
      if (
        child === toggle ||
        (liveInline !== null &&
          (child === liveInline || child.contains(liveInline)))
      ) {
        continue;
      }
      const rect = child.getBoundingClientRect();
      if (rect.width <= 0) continue;
      const style = getComputedStyle(child);
      unwrappedRightWidth +=
        rect.width +
        (Number.parseFloat(style.marginLeft) || 0) +
        (Number.parseFloat(style.marginRight) || 0);
      visibleChildren += 1;
    }
    if (visibleChildren > 1) {
      unwrappedRightWidth += rightGap * (visibleChildren - 1);
    }
  }
  const effectiveRightWidth = Math.max(
    toolbarRight.getBoundingClientRect().width - toggleSpace - liveInlineSpace,
    unwrappedRightWidth,
  );
  const availableWidth = getToolbarExpansionBudget({
    toolbarWidth,
    leadingWidth,
    rightWidth: Math.ceil(effectiveRightWidth),
    currentExpansionWidth,
    gap,
  });
  const liveSlotWidth = Math.ceil(46 + rightGap);
  // On mobile when Live Voice is enabled, reserve the inline action slot before
  // optional chip labels expand so a short model name never evicts the Live
  // button while a longer model name keeps it.
  const mobileLiveTriggerFits =
    isMobile &&
    showAddMenuAction &&
    !mobileVoiceActive &&
    liveInlineAllowed &&
    availableWidth >= liveSlotWidth;
  // When the inactive trigger does not fit on narrow screens (e.g. 375px), an
  // active Live call still force-mounts the trigger; deduct its live width from
  // labelBudget so optional chip labels cannot expand into the active button.
  const reservedLiveWidth = mobileLiveTriggerFits
    ? liveSlotWidth
    : liveInlineActive
      ? Math.ceil(liveInlineSpace)
      : 0;
  return {
    labelBudget: Math.max(0, availableWidth - reservedLiveWidth),
    mobileLiveTriggerFits,
  };
}
