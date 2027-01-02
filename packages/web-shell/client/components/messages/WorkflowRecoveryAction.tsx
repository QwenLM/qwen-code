/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { useI18n } from '../../i18n';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '../ui/alert-dialog';
import styles from './TasksStatusMessage.module.css';

const messages = {
  en: {
    resume:
      'Continue the paused run online. This does not restart the script and does not start a new replay. The original runner must still be available.',
    retry:
      'Replay the script under the same run ID. Only consecutive agent results matching from the start can be reused. A change in inputs, prompt or execution options, or a missing or invalid result, makes that call and all later calls run again, even past successes.',
    unknown:
      'Journal availability and the number of reusable results are unknown until replay.',
    rerun:
      'Start a new run from the beginning. No previous results are reused.',
    risk: 'The original inputs are reused. The one-time limits and default model do not carry over. The script may have changed. File writes and external requests may repeat.',
    confirm: 'Confirm',
  },
  'zh-CN': {
    resume:
      '在线继续已暂停的运行，不重启脚本，也不发起新的重放。原执行器必须仍然可用。',
    retry:
      '沿用原运行 ID 重放脚本。只能复用从头连续匹配的代理结果。输入、提示词或执行选项变化，或结果缺失、无效时，从该次调用起全部重新执行，即使后续调用曾成功。',
    unknown: '重放前，执行日志是否可用、能复用多少结果均未知。',
    rerun: '新建运行，从头执行，不复用之前的结果。',
    risk: '沿用原参数，不沿用上次的单次资源上限和默认模型。脚本可能已变化。文件写入和外部请求可能重复。',
    confirm: '确认',
  },
  'zh-TW': {
    resume:
      '在線上繼續已暫停的執行，不重新啟動腳本，也不啟動新的重播。原執行器必須仍然可用。',
    retry:
      '沿用原執行 ID 重播腳本。只能重用從頭連續相符的代理結果。輸入、提示詞或執行選項改變，或結果缺失、無效時，從該次呼叫起全部重新執行，即使後續呼叫曾成功。',
    unknown: '重播前，執行日誌是否可用、能重用多少結果均未知。',
    rerun: '建立新執行，從頭開始，不重用先前的結果。',
    risk: '沿用原參數，不沿用上次的單次資源上限和預設模型。腳本可能已變更。檔案寫入和外部請求可能重複。',
    confirm: '確認',
  },
  ja: {
    resume:
      '一時停止中の実行をオンラインで続行します。スクリプトの再起動や新しいリプレイの開始はありません。元の実行環境が必要です。',
    retry:
      '同じ実行 ID でスクリプトを再生します。先頭から連続して一致するエージェントの結果のみ再利用できます。入力、プロンプト、実行設定の変更や結果の欠落・無効があれば、その呼び出し以降は成功済みでも再実行します。',
    unknown: '実行ログの可用性と再利用できる件数は再生前には不明です。',
    rerun: '新しい実行を最初から開始し、以前の結果は再利用しません。',
    risk: '元の引数を使います。前回の実行に限って指定した上限と既定のモデルは引き継がれません。スクリプトは変更されている可能性があります。ファイル書き込みや外部リクエストが重複することがあります。',
    confirm: '確認',
  },
  ru: {
    resume:
      'Продолжить приостановленный запуск без перезапуска скрипта и без начала нового воспроизведения. Исходный процесс должен быть доступен.',
    retry:
      'Повторить скрипт с тем же ID. Можно использовать только результаты агентов, совпадающие подряд с начала. При изменении входных данных, промпта или параметров выполнения, отсутствии или недействительности результата этот и все следующие вызовы повторятся, даже успешные.',
    unknown:
      'До повтора неизвестно, доступен ли журнал и сколько результатов можно использовать.',
    rerun: 'Новый запуск с начала без использования прежних результатов.',
    risk: 'Аргументы сохраняются. Разовые ограничения и выбранная для прошлого запуска модель по умолчанию не сохраняются. Скрипт мог измениться. Запись файлов и внешние запросы могут повториться.',
    confirm: 'Подтвердить',
  },
  ar: {
    resume:
      'متابعة التشغيل المتوقف مؤقتًا دون إعادة تشغيل البرنامج أو بدء إعادة جديدة. يجب أن تظل عملية التشغيل الأصلية متاحة.',
    retry:
      'إعادة تشغيل البرنامج بنفس المعرّف. يمكن استخدام نتائج الوكلاء المتطابقة بالتتابع من البداية فقط. عند تغيّر المدخلات أو الموجّه أو خيارات التنفيذ أو فقدان نتيجة أو عدم صلاحيتها، يُعاد تنفيذ هذا الاستدعاء وكل ما يليه حتى لو نجح سابقًا.',
    unknown:
      'لا يُعرف قبل الإعادة مدى توفر السجل أو عدد النتائج القابلة لإعادة الاستخدام.',
    rerun: 'تشغيل جديد من البداية دون استخدام النتائج السابقة.',
    risk: 'تُستخدم المدخلات الأصلية دون الحدود والنموذج الافتراضي المحددين للتشغيل السابق فقط. قد يكون البرنامج قد تغيّر. قد تتكرر عمليات كتابة الملفات والطلبات الخارجية.',
    confirm: 'تأكيد',
  },
};

export function WorkflowRecoveryAction({
  runId,
  action,
  busy,
  onConfirm,
}: {
  runId: string;
  action: 'resume' | 'retry' | 'rerun';
  busy: boolean;
  onConfirm: () => void;
}) {
  const { t, language } = useI18n();
  const copy = messages[language];
  const label = t(`workflow.action.${action}`);
  const armed = useRef(false);
  return (
    <AlertDialog
      onOpenChange={(open) => {
        armed.current = open;
      }}
    >
      <AlertDialogTrigger
        className={
          action === 'retry'
            ? `${styles.actionButton} ${styles.primaryActionButton}`
            : styles.actionButton
        }
        data-tone={action === 'retry' ? 'primary' : undefined}
        aria-disabled={busy}
        onClick={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        {label}
      </AlertDialogTrigger>
      <AlertDialogContent size="middle" data-plan-interactive>
        <AlertDialogTitle>
          {label} · <bdi className="break-all font-mono text-sm">{runId}</bdi>
        </AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-3 text-start">
            <p>{copy[action]}</p>
            {action === 'retry' && <p>{copy.unknown}</p>}
            {action !== 'resume' && (
              <p className="font-medium text-foreground">{copy.risk}</p>
            )}
          </div>
        </AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={() => {
              if (!armed.current) return;
              armed.current = false;
              onConfirm();
            }}
          >
            {copy.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
