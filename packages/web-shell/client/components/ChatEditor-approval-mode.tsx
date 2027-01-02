import { ChevronDownIcon, Settings2Icon } from 'lucide-react';
import { APPROVAL_MODES } from '../constants/approvalModes';
import { EXECUTION_APPROVAL_MODES } from '../utils/planMode';
import { ModeIcon } from './ModeIcon';
import type { DropdownItem } from './ToolbarDropdownRow';
import type { ToolbarPopoverFooterAction } from './ToolbarPopover';
import styles from './ChatEditor.module.css';

export interface ComposerApprovalMenuAction {
  label: string;
  badge?: string | number;
  disabled?: boolean;
  onSelect: () => void;
}

export function buildApprovalMenuFooterAction(
  action: ComposerApprovalMenuAction | undefined,
): ToolbarPopoverFooterAction | undefined {
  if (!action) return undefined;
  return {
    label: action.label,
    badge: action.badge,
    disabled: action.disabled,
    icon: <Settings2Icon className="size-3.5 shrink-0" aria-hidden="true" />,
    onSelect: action.onSelect,
  };
}

export function getModeLabel(
  modeId: string,
  t: (key: string) => string,
): string {
  return APPROVAL_MODES.some((mode) => mode === modeId)
    ? t(`mode.label.${modeId}`)
    : modeId;
}

export function getApprovalModeItems(
  availableModes: readonly string[],
  t: (key: string) => string,
): DropdownItem[] {
  return EXECUTION_APPROVAL_MODES.filter((id) =>
    availableModes.includes(id),
  ).map((id) => ({
    id,
    label: t(`mode.listLabel.${id}`),
    description: t(`mode.desc.${id}`),
    icon: <ModeIcon mode={id} />,
    danger: id === 'yolo',
  }));
}

export function ApprovalModeContent({
  mode,
  label,
}: {
  mode: string;
  label?: string;
}) {
  return (
    <>
      <span className={styles.toolBtnModeIcon}>
        <ModeIcon mode={mode} />
      </span>
      {label && (
        <>
          <span className={styles.toolBtnText}>{label}</span>
          <span className={styles.toolBtnArrow}>
            <ChevronDownIcon />
          </span>
        </>
      )}
    </>
  );
}

export function ApprovalModeMeasurements({
  mode,
  label,
}: {
  mode: string;
  label: string;
}) {
  return (
    <>
      <span
        data-toolbar-measure="mode:collapsed"
        className={`${styles.toolBtn} ${styles.modeToolBtn} ${styles.toolBtnCompact}`}
      >
        <ApprovalModeContent mode={mode} />
      </span>
      <span
        data-toolbar-measure="mode:expanded"
        className={`${styles.toolBtn} ${styles.modeToolBtn}`}
      >
        <ApprovalModeContent mode={mode} label={label} />
      </span>
    </>
  );
}
