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
    dir?: 'rtl' | 'ltr';
  } = {},
): HTMLElement {
  const host = document.createElement('div');
  if (options.dir) host.setAttribute('dir', options.dir);
  const container = document.createElement('div');
  host.appendChild(container);
  document.body.appendChild(host);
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
  mounted.push({ root, container: host });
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
    expect(container.textContent).toContain('Completed');
    expect(container.textContent).toContain('ls -la');
    expect(container.textContent).toContain('README.md');
    expect(
      container.querySelector('[data-shell-card-status="completed"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('✗');
    const completedLabel = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === 'Completed' && span.children.length === 0,
    );
    expect(completedLabel?.className).toContain('srOnly');
  });

  it.each([
    {
      label: 'explicit failed status',
      status: 'failed' as const,
      exitCode: 7,
      aborted: false,
      timedOut: false,
      expectedStatus: 'failed',
      badge: 'exit 7',
      glyph: '✗',
    },
    {
      label: 'explicit timed out status',
      status: 'timed_out' as const,
      exitCode: 0,
      aborted: false,
      timedOut: true,
      expectedStatus: 'timed_out',
      badge: 'Timed out',
      glyph: '!',
    },
    {
      label: 'explicit aborted status',
      status: 'aborted' as const,
      exitCode: -1,
      aborted: true,
      timedOut: false,
      expectedStatus: 'aborted',
      badge: 'Aborted',
      glyph: '!',
    },
    {
      label: 'derived timed_out from timedOut flag only',
      exitCode: null,
      aborted: false,
      timedOut: true,
      expectedStatus: 'timed_out',
      badge: 'Timed out',
      glyph: '!',
    },
    {
      label: 'derived aborted from aborted flag only',
      exitCode: null,
      aborted: true,
      timedOut: false,
      expectedStatus: 'aborted',
      badge: 'Aborted',
      glyph: '!',
    },
    {
      label: 'derived failed from nonzero exit code only',
      exitCode: 7,
      aborted: false,
      timedOut: false,
      expectedStatus: 'failed',
      badge: 'exit 7',
      glyph: '✗',
    },
    {
      label: 'derived completed from zero exit code only',
      exitCode: 0,
      aborted: false,
      timedOut: false,
      expectedStatus: 'completed',
      badge: 'Completed',
      glyph: '✓',
    },
    {
      label: 'derived failed from null exit code only',
      exitCode: null,
      aborted: false,
      timedOut: false,
      expectedStatus: 'failed',
      badge: 'Failed',
      glyph: '✗',
    },
  ])(
    'renders structured terminal state: $label',
    ({ status, exitCode, aborted, timedOut, expectedStatus, badge, glyph }) => {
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
        container.querySelector(`[data-shell-card-status="${expectedStatus}"]`),
      ).not.toBeNull();
      expect(container.textContent).toContain(glyph);
      expect(container.textContent).toContain(badge);
      if (expectedStatus === 'completed') {
        expect(container.textContent).not.toContain('✗');
      } else {
        expect(container.textContent).not.toContain('✓');
      }
    },
  );

  it('renders queued waiting/empty placeholders and error/signal details', () => {
    const running = render(
      <UserShellMessage command="npm test" output="" status="running" />,
    );
    const waiting = running.querySelector('[data-shell-placeholder]');
    expect(waiting?.textContent).toBe('Waiting for output…');
    expect(waiting?.getAttribute('dir')).toBeNull();
    expect(waiting?.classList.contains('output')).toBe(false);

    const failed = render(
      <UserShellMessage
        command="bad"
        output=""
        status="failed"
        exitCode={null}
        error="spawn failed"
      />,
    );
    expect(failed.querySelector('[data-shell-placeholder]')?.textContent).toBe(
      'No output',
    );
    expect(failed.textContent).toContain('spawn failed');

    const signalled = render(
      <UserShellMessage
        command="kill"
        output="out"
        status="failed"
        exitCode={null}
        signal={9}
      />,
    );
    expect(signalled.textContent).toContain('Signal 9');

    const localizedSignal = render(
      <UserShellMessage
        command="kill"
        output="out"
        status="failed"
        exitCode={null}
        signal={9}
      />,
      { language: 'zh-CN' },
    );
    expect(localizedSignal.textContent).toContain('信号 9');
    expect(localizedSignal.textContent).not.toContain('signal 9');
  });

  it('does not force dir=ltr on localized placeholders in RTL', () => {
    const container = render(
      <UserShellMessage command="sleep 1" output="" status="running" />,
      { language: 'ar', dir: 'rtl' },
    );
    const placeholder = container.querySelector('[data-shell-placeholder]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.getAttribute('dir')).toBeNull();
    expect(placeholder?.closest('[dir="ltr"]')).toBeNull();
    expect(placeholder?.closest('[dir]')?.getAttribute('dir')).toBe('rtl');
    expect(placeholder?.textContent).toContain('في انتظار المخرجات');
  });

  it('shows the running spinner, live output, and Stop only for the owning client', () => {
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
        originatorClientId="client-a"
        actions={{ clientId: 'client-a', onCancelCommand }}
      />,
    );
    const spinner = container.querySelector('[role="status"]');
    expect(spinner?.getAttribute('aria-label')).toBe('Running');
    expect(spinner?.hasAttribute('data-running-ring')).toBe(true);
    expect(spinner?.getAttribute('data-slot')).toBe('spinner');
    expect(spinner?.classList.contains('motion-reduce:animate-none')).toBe(
      true,
    );
    expect(container.textContent).toContain('Running');
    const lines =
      container.querySelector('pre')?.textContent?.split('\n') ?? [];
    expect(lines[0]).toBe('stream-1');
    expect(lines.at(-1)).toBe('stream-20');
    expect(container.textContent).not.toContain('Show all');
    act(() => buttonByText(container, 'Stop').click());
    expect(onCancelCommand).toHaveBeenCalledTimes(1);
    expect(onCancelCommand).toHaveBeenCalledWith('npm test');

    const identified = render(
      <UserShellMessage
        command="npm test"
        output=""
        status="running"
        originatorClientId="client-a"
        executionId="shell-exec-1"
        actions={{ clientId: 'client-a', onCancelCommand }}
      />,
    );
    act(() => buttonByText(identified, 'Stop').click());
    expect(onCancelCommand).toHaveBeenLastCalledWith(
      'npm test',
      'shell-exec-1',
    );

    const foreign = render(
      <UserShellMessage
        command="sleep 100"
        output=""
        status="running"
        originatorClientId="client-b"
        actions={{ clientId: 'client-a', onCancelCommand }}
      />,
    );
    expect(
      Array.from(foreign.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Stop',
      ),
    ).toBe(false);

    const legacyUnknownOrigin = render(
      <UserShellMessage
        command="sleep 100"
        output=""
        status="running"
        actions={{ clientId: 'client-a', onCancelCommand }}
      />,
    );
    expect(
      Array.from(legacyUnknownOrigin.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Stop',
      ),
    ).toBe(false);

    const finished = render(
      <UserShellMessage
        command="sleep 100"
        output="done"
        status="completed"
        exitCode={0}
        originatorClientId="client-a"
        actions={{ clientId: 'client-a', onCancelCommand }}
      />,
    );
    expect(
      Array.from(finished.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Stop',
      ),
    ).toBe(false);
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

  it('collapses long output, copies the full text, expands on demand, and fully expands in document mode', async () => {
    const output = Array.from(
      { length: 20 },
      (_, index) => `line-${index + 1}`,
    ).join('\n');
    const container = render(
      <UserShellMessage command="seq 1 20" output={output} />,
    );
    const previewLines =
      container.querySelector('pre')?.textContent?.split('\n') ?? [];
    expect(previewLines).toHaveLength(12);
    expect(previewLines[0]).toBe('line-1');
    expect(previewLines.at(-1)).toBe('line-12');
    act(() => buttonByText(container, 'Copy output').click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeClipboardText).toHaveBeenLastCalledWith(output);
    const expand = buttonByText(container, 'Show all');
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    act(() => expand.click());
    expect(container.querySelector('pre')?.textContent).toBe(output);
    const collapse = buttonByText(container, 'Show less');
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    act(() => collapse.click());
    expect(
      container.querySelector('pre')?.textContent?.split('\n'),
    ).toHaveLength(12);

    const document = render(
      <UserShellMessage command="seq 1 20" output={output} />,
      { mode: 'document' },
    );
    expect(document.querySelector('pre')?.textContent).toBe(output);
    expect(document.textContent).not.toContain('Show all');
    expect(document.textContent).not.toContain('Copy command');
  });

  it('offers folding for a single long line with a bounded preview', () => {
    const output = 'x'.repeat(20_000);
    const container = render(
      <UserShellMessage command="cat file" output={output} />,
    );
    const preview = container.querySelector('pre')?.textContent ?? '';
    expect(preview.length).toBe(2000);
    const expand = buttonByText(container, 'Show all');
    act(() => expand.click());
    expect(container.querySelector('pre')?.textContent).toBe(output);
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

  it.each([
    {
      label: 'failed',
      status: 'failed' as const,
      exitCode: 1,
      aborted: false,
      timedOut: false,
      expected: true,
    },
    {
      label: 'timed out',
      status: 'timed_out' as const,
      exitCode: 0,
      aborted: false,
      timedOut: true,
      expected: true,
    },
    {
      label: 'completed',
      status: 'completed' as const,
      exitCode: 0,
      aborted: false,
      timedOut: false,
      expected: false,
    },
    {
      label: 'aborted',
      status: 'aborted' as const,
      exitCode: 0,
      aborted: false,
      timedOut: false,
      expected: false,
    },
    {
      label: 'running',
      status: 'running' as const,
      exitCode: null,
      aborted: false,
      timedOut: false,
      expected: false,
    },
  ])(
    'offers Open in terminal only for failed or timed-out cards ($label)',
    ({ status, exitCode, aborted, timedOut, expected }) => {
      const onOpenTerminal = vi.fn();
      const container = render(
        <UserShellMessage
          command="make test"
          output="out"
          status={status}
          exitCode={exitCode}
          aborted={aborted}
          timedOut={timedOut}
          actions={{ onOpenTerminal }}
        />,
      );
      const button = Array.from(container.querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.trim() === 'Open in terminal',
      );
      expect(Boolean(button)).toBe(expected);
      if (button) {
        act(() => button.click());
        expect(onOpenTerminal).toHaveBeenCalledTimes(1);
      } else {
        expect(onOpenTerminal).not.toHaveBeenCalled();
      }
    },
  );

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
