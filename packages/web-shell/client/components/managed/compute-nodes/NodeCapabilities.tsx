/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ChevronDownIcon } from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../../i18n';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../ui/collapsible';
import type { PersonalWorkerNodeState } from './personal-worker-workspace-meta';

const capabilities = {
  files: 'files/1',
  directory: 'files/list-dir/1',
  preview: 'workspace/files/1',
  git: 'workspace/git/1',
  shell: 'fg-shell/1',
  terminal: 'terminal/1',
} as const;

type Labels = Record<keyof typeof capabilities, string> & {
  title: string;
  last: string;
  declared: string;
  absent: string;
  missing: string;
  note: string;
};

const labels: Record<WebShellLanguage, Labels> = {
  en: {
    title: 'Node capabilities',
    last: 'Last report',
    declared: 'Declared',
    absent: 'Not declared',
    missing: 'Not reported',
    note: 'Declarations do not guarantee availability or grant workspace or session access.',
    files: 'Files',
    directory: 'Directory listing',
    preview: 'Workspace file preview',
    git: 'Workspace Git',
    shell: 'Foreground Shell',
    terminal: 'Terminal',
  },
  'zh-CN': {
    title: '节点能力声明',
    last: '上次报告',
    declared: '已声明',
    absent: '未声明',
    missing: '未上报',
    note: '节点声明不代表当前可用，也不等于工作区或会话授权。',
    files: '文件',
    directory: '列出目录',
    preview: '工作区文件预览',
    git: '工作区 Git',
    shell: '前台 Shell',
    terminal: '终端',
  },
  'zh-TW': {
    title: '節點能力宣告',
    last: '上次報告',
    declared: '已宣告',
    absent: '未宣告',
    missing: '未上報',
    note: '節點宣告不代表目前可用，也不等於工作區或會話授權。',
    files: '檔案',
    directory: '列出目錄',
    preview: '工作區檔案預覽',
    git: '工作區 Git',
    shell: '前臺 Shell',
    terminal: '終端機',
  },
  ja: {
    title: 'ノードの機能宣言',
    last: '前回の報告',
    declared: '宣言済み',
    absent: '未宣言',
    missing: '未報告',
    note: '宣言は現在の利用可否やワークスペースまたはセッションのアクセス権を保証しません。',
    files: 'ファイル',
    directory: 'ディレクトリ一覧',
    preview: 'ワークスペースのファイルプレビュー',
    git: 'ワークスペースの Git',
    shell: 'フォアグラウンドシェル',
    terminal: 'ターミナル',
  },
  ru: {
    title: 'Возможности узла',
    last: 'Последний отчёт',
    declared: 'Заявлено',
    absent: 'Не заявлено',
    missing: 'Нет данных',
    note: 'Заявленные возможности не гарантируют доступность и не дают прав на рабочую область или сеанс.',
    files: 'Файлы',
    directory: 'Просмотр каталогов',
    preview: 'Просмотр файлов рабочей области',
    git: 'Git рабочей области',
    shell: 'Оболочка переднего плана',
    terminal: 'Терминал',
  },
  ar: {
    title: 'إمكانات العقدة',
    last: 'آخر تقرير',
    declared: 'معلنة',
    absent: 'غير معلنة',
    missing: 'لم يتم الإبلاغ',
    note: 'الإمكانات المعلنة لا تضمن التوفر ولا تمنح صلاحيات في مساحة العمل أو الجلسة.',
    files: 'الملفات',
    directory: 'عرض محتويات المجلد',
    preview: 'معاينة ملفات مساحة العمل',
    git: 'Git لمساحة العمل',
    shell: 'الصدفة الأمامية',
    terminal: 'الطرفية',
  },
};

const keys = Object.keys(capabilities) as Array<keyof typeof capabilities>;

export function NodeCapabilities({
  connected,
  name,
  reported,
  state,
}: {
  connected: boolean;
  name: string;
  reported: readonly string[];
  state: PersonalWorkerNodeState;
}) {
  const { language } = useI18n();
  if (state === 'REVOKED') return null;
  const copy = labels[language] ?? labels.en;
  const hasReport = keys.some((key) => reported.includes(capabilities[key]));

  const stale = !connected || state === 'UNKNOWN';
  const title =
    stale && hasReport ? `${copy.title} · ${copy.last}` : copy.title;

  return (
    <Collapsible className="w-full min-w-0 text-xs text-foreground [overflow-wrap:anywhere]">
      <CollapsibleTrigger
        aria-label={`${title} · ${name}`}
        className="flex min-h-8 max-w-full items-center gap-1 rounded text-start font-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:[&>svg]:rotate-180"
      >
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent className="max-w-sm space-y-2 pb-1">
        {hasReport ? (
          <dl className="space-y-1">
            {keys.map((key) => (
              <div key={key} className="flex flex-wrap justify-between gap-x-3">
                <dt>{copy[key]}</dt>
                <dd>
                  {reported.includes(capabilities[key])
                    ? copy.declared
                    : copy.absent}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p>{copy.missing}</p>
        )}
        <p className="text-muted-foreground">{copy.note}</p>
      </CollapsibleContent>
    </Collapsible>
  );
}
