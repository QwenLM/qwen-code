// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import {
  UserShellMessage,
  type UserShellMessageActions,
} from './UserShellMessage';

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
  warnClipboardWriteFailure: vi.fn(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.clearAllMocks();
});

function render(
  node: ReactNode,
  options: {
    language?: WebShellLanguage;
    mode?: TranscriptRenderMode;
  } = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={options.language ?? 'en'}>
        <TranscriptRenderModeProvider value={options.mode ?? 'interactive'}>
          {node}
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function buttonByText(
  container: HTMLElement,
  label: string,
): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
  expect(match, `button "${label}"`).toBeDefined();
  return match as HTMLButtonElement;
}

describe('UserShellMessage', () => {
  it('shows legacy history blocks as completed without inventing a status row', () => {
    const container = render(
      <UserShellMessage command="ls -la" output="README.md\n" />,
    );
    expect(container.textContent).toContain('✓');
    expect(container.textContent).toContain('ls -la');
    expect(container.textContent).toContain('README.md');
    expect(
      container.querySelector('[data-shell-card-status="completed"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('✗');
  });

  it.each([
    [7, false, false, 'failed', 'exit 7', '✗'],
    [0, false, true, 'timed_out', 'Timed out', '!'],
    [-1, true, false, 'aborted', 'Aborted', '!'],
  ] as const)(
    'renders structured terminal state exitCode=%s timedOut=%s aborted=%s',
    (exitCode, aborted, timedOut, status, badge, glyph) => {
      const container = render(
        <UserShellMessage
          command="sleep 100"
          output=""
          status={status}
          exitCode={exitCode}
          aborted={aborted}
          timedOut={timedOut}
        />,
      );
      expect(
        container.querySelector(`[data-shell-card-status="${status}"]`),
      ).not.toBeNull();
      expect(container.textContent).toContain(glyph);
      expect(container.textContent).toContain(badge);
      expect(container.textContent).not.toContain('✓');
    },
  );

  it('shows the running spinner, stop control, and live output', () => {
    const onCancelCommand = vi.fn();
    const streaming = Array.from(
      { length: 20 },
      (_, index) => `stream-${index + 1}`,
    ).join('\n');
    const container = render(
      <UserShellMessage
        command="npm test"
        output={streaming}
        status="running"
        actions={{ onCancelCommand }}
      />,
    );
    const spinner = container.querySelector('[role="status"]');
    expect(spinner?.getAttribute('aria-label')).toBe('Running');
    expect(container.textContent).toContain('Running');
    expect(container.querySelector('pre')?.textContent).toContain('stream-20');
    expect(container.textContent).not.toContain('Show all');
    expect(container.querySelector('pre')?.textContent).toContain('stream-1');
    act(() => buttonByText(container, 'Stop').click());
    expect(onCancelCommand).toHaveBeenCalledTimes(1);
  });

  it('renders a compact cwd but keeps the full path in the title', () => {
    const cwd = '/home/user/git/worktrees/web-shell-user-shell-card';
    const container = render(
      <UserShellMessage command="pwd" output={cwd} cwd={cwd} />,
    );
    const cwdElement = container.querySelector(`[title="${cwd}"]`);
    expect(cwdElement?.textContent).toBe(
      '…/worktrees/web-shell-user-shell-card',
    );
  });

  it('collapses long output, expands on demand, and fully expands in document mode', () => {
    const output = Array.from(
      { length: 20 },
      (_, index) => `line-${index + 1}`,
    ).join('\n');
    const container = render(
      <UserShellMessage command="seq 1 20" output={output} />,
    );
    const preview = container.querySelector('pre')?.textContent ?? '';
    expect(preview).toContain('line-12');
    expect(preview).not.toContain('line-13');
    const expand = buttonByText(container, 'Show all');
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    act(() => expand.click());
    expect(container.querySelector('pre')?.textContent).toContain('line-20');
    const collapse = buttonByText(container, 'Show less');
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    act(() => collapse.click());
    expect(container.querySelector('pre')?.textContent).not.toContain(
      'line-13',
    );

    const document = render(
      <UserShellMessage command="seq 1 20" output={output} />,
      { mode: 'document' },
    );
    expect(document.querySelector('pre')?.textContent).toContain('line-20');
    expect(document.textContent).not.toContain('Show all');
    expect(document.textContent).not.toContain('Copy command');
  });

  it('does not show folding below the line threshold', () => {
    const output = Array.from(
      { length: 12 },
      (_, index) => `line-${index + 1}`,
    ).join('\n');
    const container = render(
      <UserShellMessage command="seq 1 12" output={output} />,
    );
    expect(container.querySelector('pre')?.textContent).toContain('line-12');
    expect(container.textContent).not.toContain('Show all');
  });

  it('wires copy, rerun, edit, and terminal actions', async () => {
    const actions: UserShellMessageActions = {
      onRerunCommand: vi.fn(),
      onEditCommand: vi.fn(),
      onOpenTerminal: vi.fn(),
    };
    const container = render(
      <UserShellMessage
        command="git status"
        output="clean"
        status="failed"
        exitCode={1}
        actions={actions}
      />,
    );
    act(() => buttonByText(container, 'Copy command').click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeClipboardText).toHaveBeenLastCalledWith('git status');
    act(() => buttonByText(container, 'Copy output').click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeClipboardText).toHaveBeenLastCalledWith('clean');
    act(() => buttonByText(container, 'Run again').click());
    expect(actions.onRerunCommand).toHaveBeenCalledWith('git status');
    act(() => buttonByText(container, 'Edit command').click());
    expect(actions.onEditCommand).toHaveBeenCalledWith('git status');
    act(() => buttonByText(container, 'Open in terminal').click());
    expect(actions.onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('surfaces clipboard failures and hides copy-output when there is no output', async () => {
    vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error('denied'));
    const container = render(
      <UserShellMessage command="touch foo" output="" />,
    );
    expect(container.textContent).not.toContain('Copy output');
    act(() => buttonByText(container, 'Copy command').click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(warnClipboardWriteFailure).toHaveBeenCalled();
    expect(container.textContent).toContain('Failed to copy to the clipboard');
  });

  it('shows truncated notice and localized Chinese action labels', () => {
    const container = render(
      <UserShellMessage
        command="make"
        output="out"
        status="failed"
        exitCode={2}
        truncated
        durationMs={1250}
        cwd="/work/repo"
        actions={{
          onRerunCommand: vi.fn(),
          onEditCommand: vi.fn(),
        }}
      />,
      { language: 'zh-CN' },
    );
    expect(container.textContent).toContain('退出码 2');
    expect(container.textContent).toContain('重新运行');
    expect(container.textContent).toContain('编辑命令');
    expect(container.textContent).toContain('复制输出');
    expect(container.textContent).toContain('输出预览已截断');
    expect(container.textContent).toContain('1.3s');
  });
});

describe('UserShellMessage catalog parity', () => {
  const expected: Record<
    WebShellLanguage,
    {
      aborted: string;
      timedOut: string;
      failed: string;
      exitCode: string;
      rerun: string;
      edit: string;
      stop: string;
      openTerminal: string;
      expand: string;
      collapse: string;
      copyOutput: string;
    }
  > = {
    en: {
      aborted: 'Aborted',
      timedOut: 'Timed out',
      failed: 'Failed',
      exitCode: 'exit 7',
      rerun: 'Run again',
      edit: 'Edit command',
      stop: 'Stop',
      openTerminal: 'Open in terminal',
      expand: 'Show all',
      collapse: 'Show less',
      copyOutput: 'Copy output',
    },
    'zh-CN': {
      aborted: '已中止',
      timedOut: '已超时',
      failed: '失败',
      exitCode: '退出码 7',
      rerun: '重新运行',
      edit: '编辑命令',
      stop: '停止',
      openTerminal: '在终端中打开',
      expand: '展开全部',
      collapse: '收起',
      copyOutput: '复制输出',
    },
    'zh-TW': {
      aborted: '已中止',
      timedOut: '已逾時',
      failed: '失敗',
      exitCode: '退出碼 7',
      rerun: '重新執行',
      edit: '編輯命令',
      stop: '停止',
      openTerminal: '在終端中開啟',
      expand: '展開全部',
      collapse: '收合',
      copyOutput: '複製輸出',
    },
    ar: {
      aborted: 'تم الإيقاف',
      timedOut: 'انتهت المهلة',
      failed: 'فشل',
      exitCode: 'رمز الخروج 7',
      rerun: 'تشغيل مرة أخرى',
      edit: 'تحرير الأمر',
      stop: 'إيقاف',
      openTerminal: 'فتح في الطرفية',
      expand: 'عرض الكل',
      collapse: 'عرض أقل',
      copyOutput: 'نسخ المخرجات',
    },
    ru: {
      aborted: 'Прервано',
      timedOut: 'Время ожидания истекло',
      failed: 'Ошибка',
      exitCode: 'код выхода 7',
      rerun: 'Запустить снова',
      edit: 'Изменить команду',
      stop: 'Остановить',
      openTerminal: 'Открыть в терминале',
      expand: 'Показать всё',
      collapse: 'Свернуть',
      copyOutput: 'Копировать вывод',
    },
  };

  for (const language of Object.keys(expected) as WebShellLanguage[]) {
    it(`localizes every shell card label in ${language}`, () => {
      const t = getTranslator(language);
      const copy = expected[language];
      expect(t('shell.card.aborted')).toBe(copy.aborted);
      expect(t('shell.card.timedOut')).toBe(copy.timedOut);
      expect(t('shell.card.failed')).toBe(copy.failed);
      expect(t('shell.card.exitCode', { code: 7 })).toBe(copy.exitCode);
      expect(t('shell.card.rerun')).toBe(copy.rerun);
      expect(t('shell.card.edit')).toBe(copy.edit);
      expect(t('shell.card.stop')).toBe(copy.stop);
      expect(t('shell.card.openTerminal')).toBe(copy.openTerminal);
      expect(t('shell.card.expand')).toBe(copy.expand);
      expect(t('shell.card.collapse')).toBe(copy.collapse);
      expect(t('shell.card.copyOutput')).toBe(copy.copyOutput);
    });
  }
});
