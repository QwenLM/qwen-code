/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, useState } from 'react';
import {
  WORKFLOW_NAME_MAX_LENGTH,
  WORKFLOW_NAME_PATTERN,
} from '@qwen-code/qwen-code-core/agents/workflow-constants.js';
import { sameSessionId } from '@qwen-code/qwen-code-core/utils/session-id.js';
import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import {
  useActions,
  type useConnection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import styles from './TasksStatusMessage.module.css';

const messages = {
  en: [
    'Save as workflow',
    'Only the script is saved, not run inputs or results. Check for hardcoded secrets before saving.',
    'New name (start with a–z)',
    'Name already exists. Choose another.',
    'Saved',
    'Cannot confirm save. Check Saved before trying again.',
  ],
  'zh-CN': [
    '另存为工作流',
    '仅保存脚本，不附带运行参数或结果。保存前请检查源码中是否写有密钥。',
    '新名称（以小写字母开头）',
    '名称已存在，请换一个。',
    '已保存',
    '无法确认保存结果，请先检查已保存列表。',
  ],
  'zh-TW': [
    '另存為工作流',
    '僅儲存腳本，不附帶執行參數或結果。儲存前請檢查原始碼中是否寫有金鑰。',
    '新名稱（以小寫字母開頭）',
    '名稱已存在，請換一個。',
    '已儲存',
    '無法確認儲存結果，請先檢查已儲存清單。',
  ],
  ja: [
    'ワークフローとして保存',
    '引数や結果を除き、スクリプトのみ保存します。秘密鍵などが含まれていないか確認してください。',
    '新しい名前（先頭は英小文字）',
    '別の名前を指定してください。',
    '保存済み',
    '保存結果を確認できません。保存済み一覧を確認してください。',
  ],
  ru: [
    'Сохранить как процесс',
    'Сохраняется только скрипт без параметров и результатов. Проверьте код на наличие секретов.',
    'Новое имя (начните с a–z)',
    'Имя занято. Выберите другое.',
    'Сохранено',
    'Сохранение не подтверждено. Проверьте список сохранённых перед повтором.',
  ],
  ar: [
    'حفظ بصفته سير عمل',
    'يُحفظ النص البرمجي فقط دون المدخلات والنتائج. تحقّق من عدم وجود أسرار في الكود.',
    'اسم جديد (ابدأ بحرف من a إلى z)',
    'الاسم مستخدم. اختر اسمًا آخر.',
    'تم الحفظ',
    'لم يتأكد الحفظ. تحقق من قائمة المحفوظات قبل إعادة المحاولة.',
  ],
};

export function canCaptureWorkflow(
  task: DaemonSessionWorkflowTaskStatus,
  sessionId: string,
  connection: ReturnType<typeof useConnection>,
) {
  return (
    task.status === 'completed' &&
    !task.workflowName &&
    task.captureAvailable &&
    sameSessionId(task.parentSessionId, sessionId) &&
    connection.status === 'connected' &&
    connection.sessionId === sessionId &&
    connection.supportedCommands?.sessionId === sessionId &&
    connection.supportedCommands.workflowsEnabled &&
    connection.supportedCommands.workflowToolFeatures?.captureRun
  );
}

export function WorkflowCapture({
  sessionId,
  runId,
  busy,
}: {
  sessionId: string;
  runId: string;
  busy: boolean;
}) {
  const { language, t } = useI18n();
  const [title, warning, label, conflict, success, uncertain] =
    messages[language];
  const actions = useActions();
  const generation = useRef(0);
  const [preview, setPreview] = useState<{ script: string; digest: string }>();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  function openChanged(open: boolean) {
    const request = ++generation.current;
    setPreview(undefined);
    setName('');
    setError('');
    setSaved(false);
    if (!open) return;
    void actions
      .captureWorkflow(sessionId, runId)
      .then(({ preview }) => {
        if (request !== generation.current) return;
        if (preview?.script && preview.digest) setPreview(preview);
        else setError(t('workflow.action.unavailable'));
      })
      .catch(() => {
        if (request === generation.current)
          setError(t('workflowRuns.detail.loadFailed'));
      });
  }

  async function save() {
    if (!preview || saving || busy) return;
    setSaving(true);
    setError('');
    try {
      const result = await actions.captureWorkflow(sessionId, runId, {
        name,
        digest: preview.digest,
      });
      if (result.changed) {
        setSaved(true);
        setPreview(undefined);
        void actions.refreshCommands().catch(() => {});
      } else
        setError(result.exists ? conflict : t('workflow.action.unavailable'));
    } catch {
      setError(uncertain);
    } finally {
      setSaving(false);
    }
  }

  return (
    <AlertDialog onOpenChange={openChanged}>
      <AlertDialogTrigger
        className={styles.actionButton}
        disabled={busy}
        data-plan-interactive
      >
        {title}
      </AlertDialogTrigger>
      <AlertDialogContent
        size="middle"
        className="grid-cols-1"
        data-plan-interactive
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <AlertDialogTitle>
          {title} · <bdi className="break-all font-mono text-sm">{runId}</bdi>
        </AlertDialogTitle>
        <AlertDialogDescription>{warning}</AlertDialogDescription>
        {preview && (
          <>
            <pre
              tabIndex={0}
              dir="ltr"
              className="max-h-[35vh] overflow-auto rounded-md bg-muted p-3 text-left text-xs select-text"
            >
              {preview.script}
            </pre>
            <label className="grid gap-2 text-sm">
              <span>
                {label} ·{' '}
                <bdi dir="ltr">a–z, 0–9, - (1–{WORKFLOW_NAME_MAX_LENGTH})</bdi>
              </span>
              <Input
                dir="ltr"
                value={name}
                disabled={saving}
                maxLength={WORKFLOW_NAME_MAX_LENGTH}
                placeholder="my-workflow"
                onChange={(event) => {
                  setName(event.target.value);
                  setError('');
                }}
              />
            </label>
          </>
        )}
        {saved && (
          <div role="status" className="break-all text-sm">
            {success} <bdi dir="ltr">.qwen/workflows/{name}.js</bdi>
          </div>
        )}
        {preview && !saved && (
          <div className="break-all text-sm">
            <bdi dir="ltr">.qwen/workflows/{name || '…'}.js</bdi>
          </div>
        )}
        {!preview && !saved && !error && (
          <div role="status">{t('common.loading')}</div>
        )}
        {error && (
          <div role="alert" className="text-sm text-destructive">
            {error}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>
            {t(saved ? 'common.close' : 'common.cancel')}
          </AlertDialogCancel>
          {preview && (
            <Button
              type="button"
              disabled={saving || busy || !WORKFLOW_NAME_PATTERN.test(name)}
              onClick={save}
            >
              {t(saving ? 'common.loading' : 'common.save')}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
