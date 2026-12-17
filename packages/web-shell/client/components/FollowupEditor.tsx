/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PencilIcon } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../i18n';
import type { WebShellLanguage } from '../i18n-language';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './ui/dialog';
import { Textarea } from './ui/textarea';

const titles: Record<WebShellLanguage, string> = {
  en: 'Preview and edit suggestion',
  'zh-CN': '预览并编辑建议',
  'zh-TW': '預覽並編輯建議',
  ru: 'Просмотр и редактирование подсказки',
  ar: 'معاينة الاقتراح وتعديله',
};

export function FollowupEditor({
  label,
  prompt,
  disabled,
  source,
  onSend,
  onOpen,
}: {
  onOpen?: () => void;
  label: string;
  prompt: string;
  disabled: boolean;
  source: string | readonly unknown[];
  onSend: (text: string) => boolean;
}) {
  const { language, t } = useI18n();
  const title = titles[language];
  const [edit, setEdit] = useState<{ source: typeof source; text: string }>();
  if (edit && edit.source !== source) setEdit(undefined);

  return (
    <Dialog
      open={!!edit}
      onOpenChange={(open) => {
        if (open) onOpen?.();
        setEdit(open ? { source, text: prompt } : undefined);
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          data-web-shell-followup-edit
          className="rounded-full text-muted-foreground hover:text-foreground pointer-coarse:size-[44px]"
          title={title}
          aria-label={`${title}: ${label}`}
          onClick={(event) => event.stopPropagation()}
        >
          <PencilIcon aria-hidden="true" />
        </Button>
      </DialogTrigger>
      {edit && (
        <DialogContent
          className="sm:max-w-lg"
          aria-describedby={undefined}
          onClick={(event) => event.stopPropagation()}
        >
          <DialogTitle className="pe-8">{title}</DialogTitle>
          <Textarea
            aria-label={title}
            className="max-h-[40dvh] min-h-32 resize-none overflow-y-auto"
            readOnly={disabled}
            value={edit.text}
            onChange={(event) => setEdit({ source, text: event.target.value })}
          />
          <Button
            type="button"
            className="justify-self-end pointer-coarse:min-h-[44px]"
            disabled={disabled || !edit.text.trim()}
            onClick={() => {
              if (edit.text.trim() && onSend(edit.text)) setEdit(undefined);
            }}
          >
            {t('userMessage.editSubmit')}
          </Button>
        </DialogContent>
      )}
    </Dialog>
  );
}
