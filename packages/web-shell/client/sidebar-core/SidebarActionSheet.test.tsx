// @vitest-environment jsdom
import { useState } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { SidebarActionSheet } from './SidebarActionSheet';

afterEach(cleanup);

it.each(['escape', 'dialog'])(
  'hands focus back only on dismissal: %s',
  async (method) => {
    const trigger = document.createElement('button');
    document.body.append(trigger);
    const focus = vi.spyOn(trigger, 'focus');
    const onSelect = vi.fn();
    function Sheet() {
      const [open, setOpen] = useState(true);
      return (
        <I18nProvider initialLanguage="en">
          <SidebarActionSheet
            open={open}
            onOpenChange={setOpen}
            label="Example"
            returnFocusEl={open ? trigger : null}
            actions={[
              {
                id: 'edit',
                label: 'Edit',
                icon: null,
                opensDialog: true,
                onSelect,
              },
            ]}
          />
        </I18nProvider>
      );
    }
    try {
      render(<Sheet />);
      const dialog = screen.getByRole('dialog');
      if (method === 'escape') {
        fireEvent.keyDown(dialog, { key: 'Escape' });
        await waitFor(() => expect(document.activeElement).toBe(trigger));
        expect(focus).toHaveBeenCalledWith({ preventScroll: true });
        expect(onSelect).not.toHaveBeenCalled();
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1));
        expect(focus).not.toHaveBeenCalled();
      }
      expect(dialog.isConnected).toBe(false);
    } finally {
      trigger.remove();
    }
  },
);

it('ignores a late subpage load after switching targets', async () => {
  let finish!: (loaded: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const onLoad = vi.fn(() => pending);
  const sheet = (targetId: string) => (
    <I18nProvider initialLanguage="en">
      <SidebarActionSheet
        open
        onOpenChange={vi.fn()}
        targetId={targetId}
        label={targetId}
        actions={[
          {
            id: 'choose',
            label: 'Choose',
            icon: null,
            opensSubpage: true,
            onSelect: vi.fn(),
          },
        ]}
        subpage={{
          title: 'Options',
          loading: false,
          onLoad,
          render: () => 'Choices',
        }}
      />
    </I18nProvider>
  );
  const { rerender } = render(sheet('first'));
  const choose = () => screen.getByRole('button', { name: 'Choose' });
  expect(choose().querySelector('svg')).not.toBeNull();
  fireEvent.click(choose());
  expect(onLoad).toHaveBeenCalledTimes(1);
  expect(choose()).toHaveProperty('disabled', true);
  expect(choose().querySelector('svg')).toBeNull();
  rerender(sheet('second'));
  await act(async () => {
    finish(true);
    await pending;
  });
  expect(screen.getByRole('dialog', { name: 'second' })).toBeTruthy();
  expect(choose()).toHaveProperty('disabled', false);
  fireEvent.click(choose());
  expect(await screen.findByText('Choices')).toBeTruthy();
});

it('opens an inline subpage from subActionGroups with descriptions and separators', async () => {
  const onHtml = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <I18nProvider initialLanguage="en">
      <SidebarActionSheet
        open
        onOpenChange={onOpenChange}
        label="Task"
        details={<div data-test-detail>Export in progress</div>}
        actions={[]}
        actionGroups={[
          [
            {
              id: 'export',
              label: 'Export',
              icon: null,
              subActionGroups: [
                [
                  {
                    id: 'export',
                    label: 'Export HTML',
                    description: 'Offline reading; scripts blocked.',
                    icon: null,
                    dataAttributes: { 'data-export-format': 'html' },
                    onSelect: onHtml,
                  },
                ],
                [
                  {
                    id: 'md',
                    label: 'Export Markdown',
                    icon: null,
                    onSelect: vi.fn(),
                  },
                ],
              ],
              onSelect: vi.fn(),
            },
          ],
        ]}
      />
    </I18nProvider>,
  );

  expect(screen.getByText('Export in progress')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  expect(screen.getByRole('dialog', { name: 'Export' })).toBeTruthy();
  // The sheet-level status notice stays visible while a subpage is open.
  expect(screen.getAllByText('Export in progress').length).toBeGreaterThan(0);
  expect(screen.getByRole('separator')).toBeTruthy();
  const htmlItem = screen.getByRole('menuitem', { name: 'Export HTML' });
  expect(htmlItem.getAttribute('data-export-format')).toBe('html');
  const describedBy = htmlItem.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  const descriptionEl = document.getElementById(describedBy!);
  expect(descriptionEl?.textContent).toBe('Offline reading; scripts blocked.');
  expect(descriptionEl?.getAttribute('aria-hidden')).toBeNull();
  fireEvent.click(htmlItem);
  expect(onHtml).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it('returns focus to the owning action after leaving a custom subpage', async () => {
  render(
    <I18nProvider initialLanguage="en">
      <SidebarActionSheet
        open
        onOpenChange={vi.fn()}
        label="Task"
        actions={[]}
        subpages={{
          group: {
            title: 'Group',
            render: () => <div>group body</div>,
          },
        }}
        actionGroups={[
          [
            { id: 'copy', label: 'Copy link', icon: null, onSelect: vi.fn() },
            {
              id: 'group',
              label: 'Group',
              icon: null,
              opensSubpage: true,
              subpageId: 'group',
              onSelect: vi.fn(),
            },
          ],
        ]}
      />
    </I18nProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Group' }));
  fireEvent.click(screen.getByRole('button', { name: /back/i }));
  await new Promise<void>((resolve) =>
    window.requestAnimationFrame(() => resolve()),
  );
  expect(document.activeElement).toBe(
    document.querySelector('[data-web-shell-action-id="group"]'),
  );
});

it('returns focus to the owning action when leaving an inline subpage', async () => {
  render(
    <I18nProvider initialLanguage="en">
      <SidebarActionSheet
        open
        onOpenChange={vi.fn()}
        label="Task"
        actions={[]}
        actionGroups={[
          [
            {
              id: 'export',
              label: 'Export',
              icon: null,
              subActionGroups: [
                [
                  {
                    id: 'html',
                    label: 'Export HTML',
                    icon: null,
                    onSelect: vi.fn(),
                  },
                ],
              ],
              onSelect: vi.fn(),
            },
          ],
        ]}
      />
    </I18nProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  const back = screen.getByRole('button', { name: /back/i });
  fireEvent.click(back);
  await new Promise<void>((resolve) =>
    window.requestAnimationFrame(() => resolve()),
  );
  expect(document.activeElement).toBe(
    document.querySelector('[data-web-shell-action-id="export"]'),
  );
});
