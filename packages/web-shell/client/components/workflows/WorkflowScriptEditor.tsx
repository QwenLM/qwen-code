/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  WORKFLOW_NAME_PATTERN,
  WORKFLOW_NAME_MAX_LENGTH,
} from '@qwen-code/qwen-code-core/agents/workflow-constants.js';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { DaemonSessionSavedWorkflowDetail } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { buildUnifiedDiff } from '../../utils/unifiedDiff';
import { DiffView } from '../messages/tools/DiffView';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

export interface WorkflowScriptDraft {
  script: string;
  name: string;
  baseScript: string;
  basePath?: string;
}

// Survives leaving the Workflows view so an unsaved copy draft is not lost.
let persistedWorkflowDrafts: Record<string, WorkflowScriptDraft> = {};
const workflowDraftListeners = new Set<() => void>();

function emitWorkflowDrafts() {
  for (const listener of workflowDraftListeners) listener();
}

function subscribeWorkflowDrafts(listener: () => void) {
  workflowDraftListeners.add(listener);
  return () => {
    workflowDraftListeners.delete(listener);
  };
}

function getPersistedWorkflowDrafts() {
  return persistedWorkflowDrafts;
}

export function clearWorkflowDrafts(prefix = '') {
  if (prefix) {
    const entries = Object.entries(persistedWorkflowDrafts);
    const remaining = Object.fromEntries(
      entries.filter(([key]) => !key.startsWith(prefix)),
    );
    if (Object.keys(remaining).length === entries.length) return;
    persistedWorkflowDrafts = remaining;
  } else {
    if (Object.keys(persistedWorkflowDrafts).length === 0) return;
    persistedWorkflowDrafts = {};
  }
  emitWorkflowDrafts();
}

export function useWorkflowDrafts() {
  const drafts = useSyncExternalStore(
    subscribeWorkflowDrafts,
    getPersistedWorkflowDrafts,
  );
  return (key: string) => ({
    draft: drafts[key],
    onDraftChange(next: WorkflowScriptDraft | undefined) {
      if (next) {
        if (persistedWorkflowDrafts[key] === next) return;
        persistedWorkflowDrafts = { ...persistedWorkflowDrafts, [key]: next };
        emitWorkflowDrafts();
        return;
      }
      if (persistedWorkflowDrafts[key] === undefined) return;
      // A save may finish after the editor closed and another draft opened.
      if (drafts[key] !== persistedWorkflowDrafts[key]) return;
      const { [key]: _removed, ...remaining } = persistedWorkflowDrafts;
      persistedWorkflowDrafts = remaining;
      emitWorkflowDrafts();
    },
  });
}

const messages = {
  en: {
    edit: 'Edit a copy',
    discard: 'Close and discard draft',
    draft: 'Script draft',
    changed: 'Changed range (− original / + draft)',
    name: 'Project copy name',
    taken: 'Name taken. Choose another.',
    rule: `Start with a lowercase letter. Use a–z, digits and hyphens, up to ${WORKFLOW_NAME_MAX_LENGTH} characters.`,
    omitted: 'Diff omitted for large scripts.',
    newOnly: 'Creates a new file only.',
    unsupported: 'Saving copies is unavailable in this session.',
    stale:
      'Original changed or could not be verified. Create a copy from this draft anyway?',
    failed:
      'Save not confirmed. Refresh and check the name and permissions before retrying.',
    created: 'Created',
    saving: 'Saving…',
    anyway: 'Create copy anyway',
    save: 'Save a copy',
  },
  'zh-CN': {
    edit: '编辑副本',
    discard: '关闭并丢弃草稿',
    draft: '脚本草稿',
    changed: '变化区间（− 原稿 / + 草稿）',
    name: '项目副本名称',
    taken: '名称已存在，请换一个。',
    rule: `以小写字母开头，仅限小写字母、数字和短横线，最多 ${WORKFLOW_NAME_MAX_LENGTH} 字符。`,
    omitted: '脚本过大，已省略差异。',
    newOnly: '只新建，不覆盖。',
    unsupported: '此会话不支持保存副本。',
    stale: '原件已变化或无法核对。仍要从当前草稿新建副本吗？',
    failed: '未确认保存，请刷新检查名称和权限后再试。',
    created: '已新建',
    saving: '保存中…',
    anyway: '仍然新建副本',
    save: '另存副本',
  },
  'zh-TW': {
    edit: '編輯副本',
    discard: '關閉並捨棄草稿',
    draft: '指令碼草稿',
    changed: '變更範圍（− 原稿 / + 草稿）',
    name: '專案副本名稱',
    taken: '名稱已存在，請換一個。',
    rule: `以小寫字母開頭，僅限小寫字母、數字和連字號，最多 ${WORKFLOW_NAME_MAX_LENGTH} 個字元。`,
    omitted: '腳本過大，已省略差異。',
    newOnly: '只新增，不覆蓋。',
    unsupported: '此工作階段不支援儲存副本。',
    stale: '原件已變更或無法核對。仍要從目前草稿新增副本嗎？',
    failed: '未確認儲存，請重新整理並檢查名稱與權限後再試。',
    created: '已新增',
    saving: '儲存中…',
    anyway: '仍然新增副本',
    save: '另存副本',
  },
  ja: {
    edit: 'コピーを編集',
    discard: '下書きを破棄',
    draft: 'スクリプトの下書き',
    changed: '変更範囲（− 元 / + 下書き）',
    name: 'プロジェクトコピー名',
    taken: '名前が既に使われています。別の名前を選んでください。',
    rule: `小文字で始め、小文字・数字・ハイフンが使えます（最大 ${WORKFLOW_NAME_MAX_LENGTH} 文字）。`,
    omitted: 'スクリプトが大きいため差分を省略しました。',
    newOnly: '新規ファイルのみ作成します。',
    unsupported: 'このセッションではコピーを保存できません。',
    stale:
      '元のスクリプトが変更されたか確認できません。この下書きからコピーを作成しますか？',
    failed:
      '保存を確認できませんでした。更新して名前と権限を確認してください。',
    created: '作成しました',
    saving: '保存中…',
    anyway: 'そのままコピーを作成',
    save: 'コピーを保存',
  },
  ru: {
    edit: 'Изменить копию',
    discard: 'Закрыть и удалить черновик',
    draft: 'Черновик скрипта',
    changed: 'Изменённый фрагмент (− исходный / + черновик)',
    name: 'Имя копии в проекте',
    taken: 'Имя занято. Выберите другое.',
    rule: `Начните со строчной буквы. Используйте a–z, цифры и дефис, до ${WORKFLOW_NAME_MAX_LENGTH} символа.`,
    omitted: 'Скрипт слишком большой для показа изменений.',
    newOnly: 'Создаётся только новый файл.',
    unsupported: 'Сохранение копий недоступно в этой сессии.',
    stale:
      'Исходный файл изменился или не удалось его проверить. Создать копию из черновика?',
    failed:
      'Сохранение не подтверждено. Обновите и проверьте имя и права перед повтором.',
    created: 'Создано',
    saving: 'Сохранение…',
    anyway: 'Всё равно создать копию',
    save: 'Сохранить копию',
  },
  ar: {
    edit: 'تحرير نسخة',
    discard: 'إغلاق وتجاهل المسودة',
    draft: 'مسودة النص البرمجي',
    changed: 'النطاق المُعدَّل (− الأصل / + المسودة)',
    name: 'اسم نسخة المشروع',
    taken: 'الاسم مستخدم. اختر اسمًا آخر.',
    rule: `ابدأ بحرف لاتيني صغير. استخدم a–z والأرقام والشرطات، حتى ${WORKFLOW_NAME_MAX_LENGTH} حرفًا.`,
    omitted: 'النص البرمجي كبير جدًا لعرض الفروقات.',
    newOnly: 'ينشئ ملفًا جديدًا فقط.',
    unsupported: 'حفظ النسخ غير متاح في هذه الجلسة.',
    stale:
      'تغيّر النص الأصلي أو تعذّر التحقق منه. إنشاء نسخة من هذه المسودة على أي حال؟',
    failed:
      'لم يتأكد الحفظ. حدّث الصفحة وتحقّق من الاسم والأذونات قبل إعادة المحاولة.',
    created: 'تم الإنشاء',
    saving: 'جارٍ الحفظ…',
    anyway: 'إنشاء نسخة على أي حال',
    save: 'حفظ نسخة',
  },
};

export function WorkflowScriptEditor({
  sessionId,
  initialScript,
  original,
  draft,
  onDraftChange,
  onBusyChange,
}: {
  sessionId: string;
  initialScript: string;
  original?: DaemonSessionSavedWorkflowDetail;
  draft?: WorkflowScriptDraft;
  onDraftChange?: (draft: WorkflowScriptDraft | undefined) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { language, t } = useI18n();
  const text = messages[language];
  const actions = useActions();
  const connection = useConnection();
  const commands = connection.supportedCommands;
  const supported =
    connection.sessionId === sessionId &&
    commands?.sessionId === sessionId &&
    commands.workflowToolFeatures?.saveCopy === true;
  const connected = connection.status === 'connected';
  const initial = {
    script: initialScript,
    name: '',
    baseScript: initialScript,
    basePath: original?.scriptPath,
  };
  const [editing, setEditing] = useState<WorkflowScriptDraft | undefined>(
    draft ?? (original ? undefined : initial),
  );
  const open = !!editing;
  const { script, name, baseScript, basePath } = editing ?? initial;
  const diff = useMemo(() => {
    if (script === baseScript) return null;
    if (
      script.length + baseScript.length > 100_000 ||
      script.split('\n').length + baseScript.split('\n').length > 1_000
    )
      return undefined;
    return buildUnifiedDiff(baseScript, script);
  }, [baseScript, script]);
  const [state, setState] = useState<
    'idle' | 'pending' | 'stale' | 'failed' | 'saved' | 'taken' | 'unavailable'
  >('idle');
  const previousDraft = useRef(draft);
  useEffect(() => {
    if (original && previousDraft.current && !draft) {
      setEditing(undefined);
      setState('idle');
    }
    previousDraft.current = draft;
  }, [draft, original]);
  const hintId = useId();
  const pending = state === 'pending';
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  useEffect(() => {
    onBusyChangeRef.current?.(pending);
    return () => {
      if (pending) onBusyChangeRef.current?.(false);
    };
  }, [pending]);
  const taken =
    state === 'taken' ||
    (state !== 'saved' &&
      (name === original?.name ||
        commands?.savedWorkflows?.some((item) => item.name === name)));
  const valid = WORKFLOW_NAME_PATTERN.test(name) && !taken && !!script.trim();
  const savedStatus = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state === 'saved') savedStatus.current?.focus();
  }, [state]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function updateDraft(value: WorkflowScriptDraft | undefined) {
    setEditing(value);
    setState('idle');
    onDraftChange?.(value);
  }

  async function save() {
    if (!connected || !supported || pending || !valid) return;
    setState('pending');
    onBusyChangeRef.current?.(true);
    try {
      if (original && state !== 'stale') {
        const current = await actions
          .readSavedWorkflow(original.name)
          .catch(() => null);
        if (!mounted.current) return;
        if (
          current?.sessionId !== sessionId ||
          current.name !== original.name ||
          current.source !== original.source ||
          current.scriptPath !== basePath ||
          current.script !== baseScript
        ) {
          setState('stale');
          return;
        }
      }
      const result = await actions.saveWorkflowCopy(name, script, sessionId);
      if (result.changed) {
        // Only a remounted editor should close when this draft is cleared.
        previousDraft.current = undefined;
        onDraftChange?.(undefined);
        setState('saved');
      } else {
        setState(
          result.exists ? 'taken' : result.notSent ? 'unavailable' : 'failed',
        );
      }
    } catch {
      setState('failed');
    }
  }

  return (
    <div className="grid min-w-0 grid-cols-1 gap-2 text-sm">
      {original && (supported || open) && (
        <Button
          className="justify-self-start"
          size="sm"
          variant="outline"
          disabled={pending}
          aria-expanded={open}
          onClick={() => updateDraft(open ? undefined : initial)}
        >
          {open ? text.discard : text.edit}
        </Button>
      )}
      {editing && (
        <>
          <label>
            {text.draft}
            <Textarea
              dir="ltr"
              className="min-h-36 max-h-[38dvh] font-mono"
              disabled={pending}
              spellCheck={false}
              value={script}
              onChange={(event) =>
                updateDraft({ ...editing, script: event.target.value })
              }
            />
          </label>
          {diff === undefined && <div>{text.omitted}</div>}
          {diff && (
            <div>
              {text.changed}
              <DiffView diff={diff} />
            </div>
          )}
          <label>
            {text.name}
            <Input
              dir="ltr"
              aria-invalid={Boolean(taken)}
              aria-describedby={hintId}
              value={name}
              disabled={pending}
              onChange={(event) =>
                updateDraft({ ...editing, name: event.target.value })
              }
            />
          </label>
          <div
            id={hintId}
            aria-live="polite"
            className="text-xs text-muted-foreground"
          >
            {taken ? text.taken : text.rule} {text.newOnly}
          </div>
          {state !== 'saved' &&
            (!connected ? (
              <div role="status">{t('status.disconnected')}</div>
            ) : (
              (!supported || state === 'unavailable') && (
                <div role="status">{text.unsupported}</div>
              )
            ))}
          {state === 'stale' && <div role="alert">{text.stale}</div>}
          {state === 'failed' && <div role="alert">{text.failed}</div>}
          {state === 'saved' ? (
            <div
              ref={savedStatus}
              tabIndex={-1}
              role="status"
              className="break-all"
            >
              {text.created} .qwen/workflows/{name}.js
            </div>
          ) : (
            <Button
              className="justify-self-start"
              size="sm"
              disabled={!connected || !supported || pending || !valid}
              onClick={() => void save()}
            >
              {pending
                ? text.saving
                : state === 'stale'
                  ? text.anyway
                  : text.save}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
