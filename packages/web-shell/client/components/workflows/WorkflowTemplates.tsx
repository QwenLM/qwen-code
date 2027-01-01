/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  clearWorkflowDrafts,
  useWorkflowDrafts,
  WorkflowScriptEditor,
  type WorkflowScriptDraft,
} from './WorkflowScriptEditor';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { workflowTemplates } from './workflow-templates';

const messages = {
  en: {
    title: 'Templates',
    understand: 'Understand code',
    review: 'Review and verify',
    hint: 'Read-only examples for local workflows. Previewing does not run or save anything. Set target to a file or module when running.',
  },
  'zh-CN': {
    title: '模板',
    understand: '理解代码库',
    review: '代码评审与验证',
    hint: '本地工作流只读示例。预览不会运行或保存脚本。运行时将 target 设为文件或模块名。',
  },
  'zh-TW': {
    title: '範本',
    understand: '理解程式碼庫',
    review: '程式碼審查與驗證',
    hint: '本機工作流程唯讀範例。預覽不會執行或儲存指令碼。執行時將 target 設為檔案或模組名稱。',
  },
  ja: {
    title: 'テンプレート',
    understand: 'コードを理解',
    review: 'レビューと検証',
    hint: 'ローカル用の読み取り専用の例です。プレビューでは実行も保存もしません。実行時に target にファイル名かモジュール名を指定してください。',
  },
  ru: {
    title: 'Шаблоны',
    understand: 'Разбор кода',
    review: 'Ревью и проверка',
    hint: 'Локальные примеры только для чтения. Просмотр не запускает и не сохраняет скрипт. При запуске укажите файл или модуль в target.',
  },
  ar: {
    title: 'القوالب',
    understand: 'فهم الكود',
    review: 'المراجعة والتحقق',
    hint: 'أمثلة محلية للقراءة فقط. لا تؤدي المعاينة إلى التشغيل أو الحفظ. عند التشغيل حدد اسم الملف أو الوحدة في target.',
  },
};

const editLabels = {
  en: ['Edit a copy', 'Discard draft'],
  'zh-CN': ['编辑副本', '丢弃草稿'],
  'zh-TW': ['編輯副本', '捨棄草稿'],
  ja: ['コピーを編集', '下書きを破棄'],
  ru: ['Изменить копию', 'Удалить черновик'],
  ar: ['تحرير نسخة', 'تجاهل المسودة'],
} as const;

let lastTemplateSession: string | undefined;

export function WorkflowTemplates() {
  const { language } = useI18n();
  const { sessionId, supportedCommands } = useConnection();
  const editableSession =
    sessionId &&
    supportedCommands?.sessionId === sessionId &&
    supportedCommands.workflowToolFeatures?.saveCopy === true
      ? sessionId
      : undefined;
  const text = messages[language];
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (lastTemplateSession !== editableSession) {
      lastTemplateSession = editableSession;
      clearWorkflowDrafts('template:');
    }
  }, [editableSession]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {text.title}
        </Button>
      </DialogTrigger>
      <TemplateDialog
        key={editableSession}
        editableSession={editableSession}
        busy={busy}
        onBusyChange={setBusy}
      />
    </Dialog>
  );
}

function TemplateDialog({
  editableSession,
  busy,
  onBusyChange,
}: {
  editableSession?: string;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const { language } = useI18n();
  const text = messages[language];
  type Template = keyof typeof workflowTemplates;
  const [selected, setSelected] = useState<Template>('understand');
  const draftProps = useWorkflowDrafts();
  return (
    <DialogContent className="grid-cols-1 sm:max-w-2xl" showCloseButton={!busy}>
      <DialogTitle className="pe-8">{text.title}</DialogTitle>
      <DialogDescription>{text.hint}</DialogDescription>
      <div className="flex flex-wrap gap-2">
        {(['understand', 'review'] as const).map((id) => (
          <Button
            key={id}
            type="button"
            size="sm"
            variant={id === selected ? 'default' : 'outline'}
            aria-pressed={id === selected}
            disabled={busy}
            onClick={() => {
              if (!busy) setSelected(id);
            }}
          >
            {text[id]}
          </Button>
        ))}
      </div>
      <TemplateSource
        key={selected}
        {...draftProps(`template:${editableSession ?? ''}:${selected}`)}
        sessionId={editableSession}
        source={workflowTemplates[selected]}
        label={text[selected]}
        busy={busy}
        onBusyChange={onBusyChange}
      />
    </DialogContent>
  );
}

function TemplateSource({
  source,
  label,
  sessionId,
  draft,
  onDraftChange,
  busy,
  onBusyChange,
}: {
  source: string;
  label: string;
  sessionId?: string;
  draft?: WorkflowScriptDraft;
  onDraftChange: (draft: WorkflowScriptDraft | undefined) => void;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const { language } = useI18n();
  const [edit, discard] = editLabels[language];
  const [editing, setEditing] = useState(!!draft);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editing) editor.current?.querySelector('textarea')?.focus();
  }, [editing]);
  return (
    <>
      {editing && sessionId ? (
        <div ref={editor} className="min-w-0">
          <WorkflowScriptEditor
            sessionId={sessionId}
            initialScript={source}
            draft={draft}
            onDraftChange={onDraftChange}
            onBusyChange={onBusyChange}
          />
        </div>
      ) : (
        <pre
          dir="ltr"
          tabIndex={0}
          aria-label={label}
          className="max-h-[48dvh] overflow-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere select-text"
        >
          <code>{source}</code>
        </pre>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {sessionId && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            aria-expanded={editing}
            onClick={() => {
              if (busy) return;
              if (editing) onDraftChange(undefined);
              setEditing(!editing);
            }}
          >
            {editing ? discard : edit}
          </Button>
        )}
        {!editing && <CopyTemplate source={source} />}
      </div>
    </>
  );
}

function CopyTemplate({ source }: { source: string }) {
  const { t } = useI18n();
  const [showResult, flash] = useCopiedFlash();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <>
      <span role="status">
        {showResult &&
          !pending &&
          t(failed ? 'copy.failedFallback' : 'code.copied')}
      </span>
      <Button
        type="button"
        size="sm"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setFailed(false);
          try {
            await writeClipboardText(source);
          } catch {
            if (mounted.current) setFailed(true);
          } finally {
            if (mounted.current) {
              flash();
              setPending(false);
            }
          }
        }}
      >
        {t('code.copy')}
      </Button>
    </>
  );
}
