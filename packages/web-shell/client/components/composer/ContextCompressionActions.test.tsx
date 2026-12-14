// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import {
  ContextCompressionActions,
  MAX_COMPRESS_INSTRUCTIONS_CHARS,
} from './ContextCompressionActions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
});

async function mount({
  canCompress = true,
  compressing = false,
  canFastCompress = false,
  supportsCustomInstructions = false,
  onOpenDetails,
  onShowSnapshot,
  compress = vi.fn().mockResolvedValue(undefined),
  preserveFocus = vi.fn(),
  onRequestPin = vi.fn(),
}: {
  canCompress?: boolean;
  compressing?: boolean;
  canFastCompress?: boolean;
  supportsCustomInstructions?: boolean;
  onOpenDetails?: () => void;
  onShowSnapshot?: () => void;
  compress?: ContextCompressionControls['compress'];
  preserveFocus?: () => void;
  onRequestPin?: () => void;
} = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const controls: ContextCompressionControls = {
    canCompress,
    compressing,
    canFastCompress,
    supportsCustomInstructions,
    compress,
  };
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ContextCompressionActions
          controls={controls}
          onOpenDetails={onOpenDetails}
          onShowSnapshot={onShowSnapshot}
          preserveFocus={preserveFocus}
          onRequestPin={onRequestPin}
        />
      </I18nProvider>,
    );
  });
  return {
    host,
    controls,
    compress,
    preserveFocus,
    onRequestPin,
    button(name: string) {
      return Array.from(host.querySelectorAll('button')).find(
        (b) => b.textContent === name,
      )!;
    },
    get toggle() {
      return host.querySelector<HTMLButtonElement>('button[aria-controls]')!;
    },
    get textarea() {
      return host.querySelector<HTMLTextAreaElement>(
        'textarea[data-web-shell-context-instructions]',
      );
    },
    async setInstructions(value: string) {
      const textarea = this.textarea!;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        setter.call(textarea, value);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    },
  };
}

function key(
  node: Element,
  value: string,
  {
    shiftKey = false,
    isComposing = false,
  }: { shiftKey?: boolean; isComposing?: boolean } = {},
) {
  const event = new KeyboardEvent('keydown', {
    key: value,
    shiftKey,
    bubbles: true,
    cancelable: true,
    isComposing,
  });
  act(() => node.dispatchEvent(event));
  return event;
}

describe('ContextCompressionActions', () => {
  it('renders nothing when no action is available', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ContextCompressionActions />
        </I18nProvider>,
      );
    });
    expect(host.innerHTML).toBe('');
  });

  it('runs the default summarize compression and exposes details and snapshot actions', async () => {
    const onOpenDetails = vi.fn();
    const onShowSnapshot = vi.fn();
    const h = await mount({ onOpenDetails, onShowSnapshot });
    await act(async () => h.button('Compress context').click());
    expect(h.preserveFocus).toHaveBeenCalledOnce();
    expect(h.compress).toHaveBeenCalledExactlyOnceWith();
    await act(async () => h.button('View details').click());
    expect(onOpenDetails).toHaveBeenCalledOnce();
    await act(async () => h.button('View snapshot').click());
    expect(onShowSnapshot).toHaveBeenCalledOnce();
  });

  it('offers fast compression with its hint only when the daemon supports it', async () => {
    const h = await mount({ canFastCompress: false });
    expect(h.host.textContent).not.toContain('Fast compress');
    expect(h.host.textContent).not.toContain('No model call');

    const fast = await mount({ canFastCompress: true });
    expect(fast.host.textContent).toContain(
      'No model call — quickly clears old tool output',
    );
    const fastButton = fast.button('Fast compress');
    await act(async () => fastButton.click());
    expect(fast.preserveFocus).toHaveBeenCalledOnce();
    expect(fast.compress).toHaveBeenCalledExactlyOnceWith({ mode: 'fast' });
  });

  it('disables fast compression while compression is unavailable', async () => {
    const h = await mount({ canCompress: false, canFastCompress: true });
    const fastButton = h.button('Fast compress') as HTMLButtonElement;
    expect(fastButton.disabled).toBe(true);
    await act(async () => fastButton.click());
    expect(h.compress).not.toHaveBeenCalled();
  });

  it('expands the focus instructions form, pins the card and focuses the textarea', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    expect(h.textarea).toBeNull();
    const toggle = h.toggle;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('+ Add focus instructions (optional)');
    await act(async () => toggle.click());
    expect(h.onRequestPin).toHaveBeenCalledOnce();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Hide focus instructions');
    expect(h.textarea).not.toBeNull();
    expect(document.activeElement).toBe(h.textarea);
    expect(h.host.textContent).toContain(
      'Enter to compress · Shift+Enter for a new line',
    );
  });

  it('shows the counter near the limit and caps input at 2000 characters', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.setInstructions('a'.repeat(1500));
    expect(h.host.textContent).not.toContain('1500 / 2000');
    await h.setInstructions('a'.repeat(1600));
    expect(h.host.textContent).toContain('1600 / 2000');
    await h.setInstructions('a'.repeat(MAX_COMPRESS_INSTRUCTIONS_CHARS + 40));
    expect(h.textarea!.value).toHaveLength(MAX_COMPRESS_INSTRUCTIONS_CHARS);
    expect(h.host.textContent).toContain('2000 / 2000');
    expect(h.host.textContent).toContain('Reached the 2000-character limit.');
    expect(h.host.querySelector('[data-at-limit="true"]')?.textContent).toBe(
      '2000 / 2000',
    );
  });

  it('submits custom instructions with Enter, ignores IME composition, and collapses on success', async () => {
    const deferred = Promise.withResolvers<void>();
    const compress = vi.fn().mockReturnValue(deferred.promise);
    const h = await mount({ supportsCustomInstructions: true, compress });
    await act(async () => h.toggle.click());
    await h.setInstructions('  Keep the latest diff  ');
    const submit = h.button('Compress with instructions') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);

    key(h.textarea!, 'Enter', { shiftKey: true });
    expect(compress).not.toHaveBeenCalled();

    const imeEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEvent, 'isComposing', { value: true });
    act(() => h.textarea!.dispatchEvent(imeEvent));
    expect(compress).not.toHaveBeenCalled();

    act(() =>
      h.textarea!.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      ),
    );
    key(h.textarea!, 'Enter');
    expect(compress).not.toHaveBeenCalled();
    act(() =>
      h.textarea!.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true }),
      ),
    );

    const enter = key(h.textarea!, 'Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(compress).toHaveBeenCalledExactlyOnceWith({
      mode: 'summarize',
      instructions: 'Keep the latest diff',
    });
    expect(h.preserveFocus).toHaveBeenCalledOnce();

    await act(async () => {
      deferred.resolve();
      await deferred.promise;
    });
    expect(h.textarea).toBeNull();
    expect(h.toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(h.toggle);
  });

  it('disables submitting empty instructions and keeps the form open on dismiss', async () => {
    const h = await mount({ supportsCustomInstructions: true });
    await act(async () => h.toggle.click());
    await h.setInstructions('   ');
    const submit = h.button('Compress with instructions') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await act(async () => submit.click());
    expect(h.compress).not.toHaveBeenCalled();
    await act(async () => h.toggle.click());
    expect(h.textarea).toBeNull();
  });

  it('hides the custom instructions affordance for managed/custom backends', async () => {
    const h = await mount({ supportsCustomInstructions: false });
    expect(h.host.querySelector('button[aria-controls]')).toBeNull();
  });
});
