import { useRef } from 'react';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';

type Goal = NonNullable<GoalSnapshotV2['goal']>;

export function GoalActionConfirm({
  goal,
  action,
  onConfirm,
  onClose,
  returnFocusElement,
  focusOwner,
}: {
  goal: Goal;
  action: 'clear' | 'resume';
  onConfirm: () => void;
  onClose: () => void;
  returnFocusElement?: HTMLElement | null;
  focusOwner?: string;
}) {
  const { t } = useI18n();
  const returnFocus = useRef<HTMLElement | null>(null);
  const originGoalIdRef = useRef(goal.goalId);
  const clear = action === 'clear';
  const label = t(clear ? 'goals.clear' : 'goals.renew');
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent
        data-goal-focus-owner={focusOwner}
        onOpenAutoFocus={() => {
          const origin = returnFocusElement?.isConnected
            ? returnFocusElement
            : document.activeElement;
          if (origin instanceof HTMLElement) {
            returnFocus.current =
              origin.closest('details')?.querySelector('summary') ?? origin;
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocus.current;
          if (!target?.isConnected) return;
          const focusTarget = () => {
            if (!target.isConnected) return false;
            if (
              target.hasAttribute('disabled') ||
              target.getAttribute('aria-disabled') === 'true'
            ) {
              return false;
            }
            const ownerGoalId =
              target.closest<HTMLElement>('[data-goal-id]')?.dataset.goalId;
            if (
              ownerGoalId !== undefined &&
              ownerGoalId !== originGoalIdRef.current
            ) {
              return false;
            }
            target.focus();
            return document.activeElement === target;
          };
          if (focusTarget()) return;
          if (!target.isConnected) return;
          const observer = new MutationObserver(() => {
            if (focusTarget() || !target.isConnected) observer.disconnect();
          });
          observer.observe(target, {
            attributes: true,
            attributeFilter: ['disabled', 'aria-disabled'],
          });
          window.setTimeout(() => observer.disconnect(), 5_000);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{label}</AlertDialogTitle>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            {t(clear ? 'goals.confirmClear' : 'goals.confirmRenew')}
            <span
              tabIndex={0}
              className="mt-2 block max-h-[30vh] overflow-y-auto whitespace-pre-wrap text-foreground"
            >
              {goal.objective}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('goals.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant={clear ? 'destructive' : 'default'}
            onClick={onConfirm}
          >
            {label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
