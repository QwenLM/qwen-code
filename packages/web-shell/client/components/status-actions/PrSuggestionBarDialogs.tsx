/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Textarea } from '../ui/textarea';
import type { PrMessages } from './pr-messages';

export interface PrUpdateBranchConfirmDialogProps {
  readonly open: boolean;
  readonly prNumber: number;
  readonly disabled: boolean;
  readonly updating: boolean;
  readonly text: PrMessages;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: () => void;
}

export function PrUpdateBranchConfirmDialog({
  open,
  prNumber,
  disabled,
  updating,
  text,
  onOpenChange,
  onConfirm,
}: PrUpdateBranchConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!updating) onOpenChange(next);
      }}
    >
      <DialogContent
        className="z-[calc(var(--web-shell-popover-z-index,1000)+1)] sm:max-w-sm"
        overlayProps={{
          className: 'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
        }}
        data-web-shell-pr-suggestion-update-branch-confirm={prNumber}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle>
            {text.bar.updateBranchConfirmTitle(prNumber)}
          </DialogTitle>
          <DialogDescription>
            {text.bar.updateBranchConfirmDesc}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={updating}
            className="max-md:min-h-11"
            data-web-shell-pr-suggestion-update-branch-confirm-cancel=""
            onClick={() => onOpenChange(false)}
          >
            {text.bar.cancel}
          </Button>
          <Button
            type="button"
            disabled={disabled || updating}
            className="max-md:min-h-11"
            data-web-shell-pr-suggestion-update-branch-confirm-submit=""
            onClick={onConfirm}
          >
            {text.bar.updateBranchConfirmAction}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface PrPromptEditDialogProps {
  readonly open: boolean;
  readonly changedPrNumber?: number;
  readonly value: string;
  readonly disabled: boolean;
  readonly saving: boolean;
  readonly filling?: boolean;
  readonly canSaveTemplate: boolean;
  readonly saveError?: string;
  readonly modeSwitchConfirm?: boolean;
  readonly text: PrMessages;
  readonly onOpenChange: (open: boolean) => void;
  readonly onChange: (value: string) => void;
  readonly onFillOnce: () => void;
  readonly onSaveTemplateAndFill?: () => void;
  readonly onCancelModeSwitch?: () => void;
  readonly onConfirmModeSwitch?: () => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
}

export function PrPromptEditDialog({
  open,
  changedPrNumber,
  value,
  disabled,
  saving,
  filling = false,
  canSaveTemplate,
  saveError,
  modeSwitchConfirm = false,
  text,
  onOpenChange,
  onChange,
  onFillOnce,
  onSaveTemplateAndFill,
  onCancelModeSwitch,
  onConfirmModeSwitch,
  onCloseAutoFocus,
}: PrPromptEditDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent
          className="sm:max-w-lg"
          aria-describedby={undefined}
          onClick={(event) => event.stopPropagation()}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <DialogTitle className="pe-8">
            {changedPrNumber === undefined
              ? text.bar.previewAndEdit
              : text.bar.unsentRepair(changedPrNumber)}
          </DialogTitle>
          <Textarea
            aria-label={text.bar.previewAndEdit}
            data-web-shell-pr-suggestion-edit-input=""
            className="max-h-[40dvh] min-h-32 resize-none overflow-y-auto"
            readOnly={disabled || saving || filling}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
          {changedPrNumber === undefined && (
            <p
              data-web-shell-pr-suggestion-template-vars=""
              className="font-mono text-[11px] text-muted-foreground"
            >
              {text.bar.templateVariablesHint}
            </p>
          )}
          {saveError && (
            <p
              role="alert"
              data-web-shell-pr-suggestion-save-error=""
              className="text-xs text-destructive"
            >
              {saveError}
            </p>
          )}
          {modeSwitchConfirm ? (
            <div
              data-web-shell-pr-suggestion-mode-confirm=""
              className="space-y-2"
            >
              <p role="alert" className="text-xs text-muted-foreground">
                {text.bar.saveTemplateModeWarning}
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="pointer-coarse:min-h-[44px]"
                  disabled={disabled || saving || filling}
                  data-web-shell-pr-suggestion-mode-confirm-cancel=""
                  onClick={onCancelModeSwitch}
                >
                  {text.bar.cancel}
                </Button>
                <Button
                  type="button"
                  className="pointer-coarse:min-h-[44px]"
                  disabled={disabled || saving || filling}
                  data-web-shell-pr-suggestion-mode-confirm-save=""
                  onClick={onConfirmModeSwitch}
                >
                  {text.bar.saveTemplateModeConfirm}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {canSaveTemplate && (
                <Button
                  type="button"
                  variant="outline"
                  className="pointer-coarse:min-h-[44px]"
                  data-web-shell-pr-suggestion-save-template=""
                  disabled={disabled || saving || filling || !value.trim()}
                  onClick={onSaveTemplateAndFill}
                >
                  {saving
                    ? text.bar.savingTemplate
                    : text.bar.saveTemplateAndFill}
                </Button>
              )}
              <Button
                type="button"
                className="pointer-coarse:min-h-[44px]"
                data-web-shell-pr-suggestion-fill-once=""
                disabled={disabled || saving || filling || !value.trim()}
                onClick={onFillOnce}
              >
                {text.bar.fillInputOnce}
              </Button>
            </div>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}
