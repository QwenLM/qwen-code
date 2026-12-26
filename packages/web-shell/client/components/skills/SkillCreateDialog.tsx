/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { AlertCircleIcon } from 'lucide-react';
import type {
  DaemonSkillCreateRequest,
  DaemonSkillMutationResult,
  DaemonSkillScope,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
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

  useEffect(() => {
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
    if (!trimmedDescription) {
      setError(t('skills.create.error.descriptionRequired'));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        name: trimmedName,
        description: trimmedDescription,
        scope,
        ...(body.trim() ? { body } : {}),
      });
      onOpenChange(false);
    } catch (createError) {
      setError(createErrorMessage(createError, t));
    } finally {
      setSubmitting(false);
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
      <DialogContent className="sm:max-w-md">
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
                onValueChange={(value) => setScope(value as DaemonSkillScope)}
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
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
                placeholder={t('skills.create.namePlaceholder')}
                disabled={submitting}
                autoFocus
              />
            </label>

            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                {t('skills.create.descriptionLabel')}
              </span>
              <Input
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value);
                  setError(null);
                }}
                placeholder={t('skills.create.descriptionPlaceholder')}
                disabled={submitting}
              />
            </label>

            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                {t('skills.create.bodyLabel')}
              </span>
              <Textarea
                value={body}
                onChange={(event) => setBody(event.target.value)}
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
