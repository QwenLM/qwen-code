/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { AlertCircleIcon } from 'lucide-react';
import type {
  DaemonSkillCreateRequest,
  DaemonSkillMutationResult,
  DaemonSkillScope,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { usePreserveImeEscape } from '../../hooks/usePreserveImeEscape';
import { extractErrorDetail } from '../../utils/errorDetail';
import { isImeComposingEscape } from '../overlays/overlay-stack';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { Textarea } from '../ui/textarea';

const VALID_SKILL_NAME_RE = /^[A-Za-z0-9._-]+$/;
const MAX_SKILL_NAME_LENGTH = 256;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const MAX_SKILL_BODY_BYTES = 1024 * 1024 - 4096;

function createErrorMessage(
  error: unknown,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  const code =
    body && typeof body === 'object'
      ? (body as { code?: unknown }).code
      : undefined;
  const detail = extractErrorDetail(error);
  if (code === 'skill_already_exists') {
    return t('skills.create.error.alreadyExists');
  }
  if (code === 'invalid_skill_name') {
    return t('skills.install.error.invalidName');
  }
  if (
    code === 'invalid_skill_description' ||
    code === 'skill_description_too_long'
  ) {
    return t('skills.create.error.invalidDescription');
  }
  if (code === 'skill_file_too_large') {
    return t('skills.create.error.bodyTooLarge');
  }
  if (
    code === 'invalid_skill_manifest' ||
    code === 'invalid_skill_file_content' ||
    code === 'skill_file_binary'
  ) {
    return t('skills.create.error.invalidManifest');
  }
  if (code === 'untrusted_workspace') {
    return t('skills.install.error.untrusted');
  }
  return detail ?? t('skills.create.failed');
}

export interface SkillCreateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (
    request: DaemonSkillCreateRequest,
  ) => Promise<DaemonSkillMutationResult>;
}

export function SkillCreateDialog({
  open,
  onOpenChange,
  onCreate,
}: SkillCreateDialogProps) {
  const { t } = useI18n();
  const [scope, setScope] = useState<DaemonSkillScope>('workspace');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitScopeRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;

  usePreserveImeEscape(open);

  useEffect(() => {
    submitScopeRef.current += 1;
    setSubmitting(false);
    if (!open) return;
    setScope('workspace');
    setName('');
    setDescription('');
    setBody('');
    setError(null);
  }, [open]);

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName) {
      setError(t('skills.install.error.nameRequired'));
      return;
    }
    if (
      trimmedName === '.' ||
      trimmedName === '..' ||
      !VALID_SKILL_NAME_RE.test(trimmedName)
    ) {
      setError(t('skills.install.error.invalidName'));
      return;
    }
    if (trimmedName.length > MAX_SKILL_NAME_LENGTH) {
      setError(t('skills.create.error.nameTooLong'));
      return;
    }
    if (!trimmedDescription) {
      setError(t('skills.create.error.descriptionRequired'));
      return;
    }
    if (trimmedDescription.length > MAX_SKILL_DESCRIPTION_LENGTH) {
      setError(t('skills.create.error.invalidDescription'));
      return;
    }
    if (new TextEncoder().encode(body).length > MAX_SKILL_BODY_BYTES) {
      setError(t('skills.create.error.bodyTooLarge'));
      return;
    }
    if (body.includes('\0')) {
      setError(t('skills.create.error.invalidManifest'));
      return;
    }

    const submitScope = submitScopeRef.current;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        name: trimmedName,
        description: trimmedDescription,
        scope,
        ...(body.trim() ? { body } : {}),
      });
      if (submitScope !== submitScopeRef.current || !openRef.current) return;
      onOpenChange(false);
    } catch (createError) {
      if (submitScope !== submitScopeRef.current || !openRef.current) return;
      setError(createErrorMessage(createError, t));
    } finally {
      if (submitScope === submitScopeRef.current) setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        onEscapeKeyDown={(event) => {
          if (isImeComposingEscape(event)) event.preventDefault();
        }}
      >
        <form onSubmit={(event) => void handleSubmit(event)} noValidate>
          <DialogHeader>
            <DialogTitle>{t('skills.create.title')}</DialogTitle>
            <DialogDescription>
              {t('skills.create.description')}
            </DialogDescription>
          </DialogHeader>

          <div className="my-4 flex flex-col gap-4">
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">{t('skills.install.scope')}</span>
              <Select
                value={scope}
                onValueChange={(value) => {
                  setScope(value as DaemonSkillScope);
                  setError(null);
                }}
                disabled={submitting}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="workspace">
                    {t('skills.install.scope.workspace')}
                  </SelectItem>
                  <SelectItem value="global">
                    {t('skills.install.scope.global')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </label>

            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">{t('skills.create.name')}</span>
              <Input
                value={name}
                maxLength={MAX_SKILL_NAME_LENGTH}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
                placeholder={t('skills.create.namePlaceholder')}
                disabled={submitting}
                autoFocus
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    (event.nativeEvent.isComposing ||
                      event.nativeEvent.keyCode === 229)
                  ) {
                    event.preventDefault();
                  }
                }}
              />
            </label>

            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                {t('skills.create.descriptionLabel')}
              </span>
              <Input
                value={description}
                maxLength={MAX_SKILL_DESCRIPTION_LENGTH}
                onChange={(event) => {
                  setDescription(event.target.value);
                  setError(null);
                }}
                placeholder={t('skills.create.descriptionPlaceholder')}
                disabled={submitting}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    (event.nativeEvent.isComposing ||
                      event.nativeEvent.keyCode === 229)
                  ) {
                    event.preventDefault();
                  }
                }}
              />
            </label>

            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                {t('skills.create.bodyLabel')}
              </span>
              <Textarea
                value={body}
                maxLength={MAX_SKILL_BODY_BYTES}
                onChange={(event) => {
                  setBody(event.target.value);
                  setError(null);
                }}
                placeholder={t('skills.create.bodyPlaceholder')}
                rows={4}
                disabled={submitting}
              />
            </label>

            {error ? (
              <Alert variant="destructive">
                <AlertCircleIcon />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? <Spinner data-icon="inline-start" /> : null}
              {submitting
                ? t('skills.create.creating')
                : t('skills.create.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
