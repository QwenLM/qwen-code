// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { InboxCaseLayout } from './InboxCaseLayout';

afterEach(cleanup);

it('preserves the list and restores focus only when the parent closes detail', () => {
  const onBack = vi.fn();
  const view = (detail?: ReactNode) => (
    <StrictMode>
      <I18nProvider language="zh-CN">
        <InboxCaseLayout
          list={
            <>
              <input aria-label="filter" />
              <button>Case</button>
            </>
          }
          detail={detail}
          onBack={onBack}
        />
      </I18nProvider>
    </StrictMode>
  );
  const { rerender } = render(view());
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'open' } });
  const trigger = screen.getByRole('button', { name: 'Case' });
  const pane = trigger.parentElement!;
  pane.scrollTop = 320;
  trigger.focus();
  rerender(view(<button>Approve</button>));
  const back = screen.getByRole('button', { name: '返回' });
  expect(document.activeElement).toBe(back);
  const action = screen.getByRole('button', { name: 'Approve' });
  action.focus();
  rerender(view(<button>Confirm</button>));
  expect(document.activeElement).toBe(action);
  fireEvent.click(back);
  expect(onBack).toHaveBeenCalledOnce();
  expect(back.isConnected).toBe(true);
  rerender(view(false));
  expect(back.isConnected).toBe(false);
  expect(document.activeElement).toBe(trigger);
  expect(screen.getByDisplayValue('open')).toBe(input);
  expect(pane.scrollTop).toBe(320);
});

it('focuses the list if the selected case disappeared', () => {
  const view = (selected: boolean) => (
    <InboxCaseLayout
      list={selected ? <button>Case</button> : null}
      detail={selected && 'Details'}
      onBack={vi.fn()}
    />
  );
  const { rerender } = render(view(true));
  const trigger = screen.getByText('Case');
  const pane = trigger.parentElement;
  trigger.focus();
  rerender(view(false));
  expect(document.activeElement).toBe(pane);
});
