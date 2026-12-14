// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n.js';
import { ShadowDomBoundary } from '../components/ShadowDomBoundary.js';
import { WebShellTranscript } from '../components/WebShellTranscript.js';
import { ThinkingTranslateButton } from '../components/messages/AssistantMessage.js';
import {
  CARE_MODE_ATTRIBUTE,
  CARE_MODE_STORAGE_KEY,
  readCareMode,
  writeCareMode,
} from './care-mode.js';
import { CareModeQuickToggle } from './CareModeQuickToggle.js';
import { CareModeSettingsRow } from './CareModeSettingsRow.js';

describe('CareModeSettingsRow and CareModeQuickToggle', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    host.remove();
    window.localStorage.removeItem(CARE_MODE_STORAGE_KEY);
    document
      .querySelectorAll('[data-web-shell-portal-root]')
      .forEach((node) => node.remove());
  });

  it('renders CareModeSettingsRow with forwardRef and toggles browser-local persistence', () => {
    const cardRef = React.createRef<HTMLDivElement>();
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeSettingsRow ref={cardRef} />
        </I18nProvider>,
      );
    });

    expect(cardRef.current).toBeInstanceOf(HTMLDivElement);
    expect(cardRef.current?.getAttribute('data-care-mode-enabled')).toBe(
      'false',
    );
    expect(host.textContent).toContain('Care mode');
    expect(host.textContent).toContain('Large text & spacing');
    expect(host.textContent).toContain('Always-visible actions');

    const switchEl = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-switch]',
    )!;
    expect(switchEl.getAttribute('aria-checked')).toBe('false');

    act(() => {
      switchEl.click();
    });

    expect(readCareMode()).toBe(true);
    expect(switchEl.getAttribute('aria-checked')).toBe('true');
    expect(cardRef.current?.getAttribute('data-care-mode-enabled')).toBe(
      'true',
    );
    expect(host.textContent).toContain('On');
  });

  it('renders localized Simplified Chinese copy for both components', () => {
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="zh-CN">
          <CareModeSettingsRow />
          <CareModeQuickToggle />
        </I18nProvider>,
      );
    });

    expect(host.textContent).toContain('关怀模式');
    expect(host.textContent).toContain('大字号与宽松行高');
    expect(host.textContent).toContain('操作按钮常显');

    const toggle = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-quick-toggle]',
    )!;
    // The accessible name comes from the rendered label (no overriding
    // aria-label), so speech-recognition activation by the visible label works.
    expect(toggle.hasAttribute('aria-label')).toBe(false);
    expect(toggle.textContent?.trim()).toBe('关怀模式');
    expect(toggle.getAttribute('title')).toBe('开启关怀模式');

    act(() => {
      toggle.click();
    });

    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.textContent?.trim()).toBe('关怀模式 · 已开启');
    expect(toggle.getAttribute('title')).toBe('关闭关怀模式');
  });

  it('keeps controlled and uncontrolled quick-toggle cells coherent', () => {
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeQuickToggle enabled={false} />
        </I18nProvider>,
      );
    });
    const frozen = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-quick-toggle]',
    )!;
    act(() => {
      frozen.click();
    });
    expect(readCareMode()).toBe(false);
    expect(frozen.getAttribute('aria-pressed')).toBe('false');

    const onChange = vi.fn();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeQuickToggle onChange={onChange} />
        </I18nProvider>,
      );
    });
    const uncontrolled = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-quick-toggle]',
    )!;
    act(() => {
      uncontrolled.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);
    expect(readCareMode()).toBe(true);
    expect(uncontrolled.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps controlled and uncontrolled settings-row cells coherent', () => {
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeSettingsRow enabled={false} />
        </I18nProvider>,
      );
    });
    const frozen = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-switch]',
    )!;
    act(() => {
      frozen.click();
    });
    expect(readCareMode()).toBe(false);
    expect(frozen.getAttribute('aria-checked')).toBe('false');

    const onChange = vi.fn();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeSettingsRow onChange={onChange} />
        </I18nProvider>,
      );
    });
    const uncontrolled = host.querySelector<HTMLButtonElement>(
      '[data-web-shell-care-mode-switch]',
    )!;
    act(() => {
      uncontrolled.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);
    expect(readCareMode()).toBe(true);
    expect(uncontrolled.getAttribute('aria-checked')).toBe('true');
  });

  it('respects showWhenOff={false}, forwardRef, and controlled onChange on CareModeQuickToggle', () => {
    const buttonRef = React.createRef<HTMLButtonElement>();
    const onChange = vi.fn();
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeQuickToggle
            ref={buttonRef}
            enabled={false}
            showWhenOff={false}
            onChange={onChange}
          />
        </I18nProvider>,
      );
    });
    expect(
      host.querySelector('[data-web-shell-care-mode-quick-toggle]'),
    ).toBeNull();
    expect(buttonRef.current).toBeNull();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <CareModeQuickToggle
            ref={buttonRef}
            enabled={true}
            showWhenOff={false}
            onChange={onChange}
          />
        </I18nProvider>,
      );
    });
    expect(buttonRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(buttonRef.current?.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      buttonRef.current!.click();
    });
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('scopes the thinking-translate hook to translate mode so approval explain buttons are untouched', () => {
    const generateContent = vi.fn();
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThinkingTranslateButton
            content="echo hi"
            generateContent={generateContent}
          />
          <ThinkingTranslateButton
            content="rm -rf /tmp/x"
            generateContent={generateContent}
            mode="explain-shell"
          />
        </I18nProvider>,
      );
    });

    const buttons = [
      ...host.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
    ];
    expect(buttons).toHaveLength(2);
    const [translate, explain] = buttons;
    expect(translate!.hasAttribute('data-web-shell-thinking-translate')).toBe(
      true,
    );
    expect(explain!.hasAttribute('data-web-shell-thinking-translate')).toBe(
      false,
    );
  });

  it('applies care mode to the plugin ShadowRoot mount and reapplies it across mount recreation', () => {
    root = createRoot(host);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShadowDomBoundary
            enabled={true}
            language="en"
            themeClassName="themeLight"
          >
            <button type="button">plugin panel</button>
          </ShadowDomBoundary>
        </I18nProvider>,
      );
    });
    const shadowHost = host.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="plugins"]',
    )!;
    const findMount = () =>
      shadowHost.shadowRoot?.querySelector<HTMLElement>(
        '[data-web-shell-shadow-root="plugins"]',
      ) ?? null;
    const firstMount = findMount();
    expect(firstMount).not.toBeNull();
    expect(firstMount!.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);

    act(() => {
      writeCareMode(true);
    });
    expect(findMount()!.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShadowDomBoundary
            enabled={true}
            language="en"
            themeClassName="themeLight"
            styles=".plugin-shadow-content { color: rebeccapurple; }"
          >
            <button type="button">plugin panel</button>
          </ShadowDomBoundary>
        </I18nProvider>,
      );
    });
    expect(findMount()).not.toBe(firstMount);
    expect(findMount()!.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');

    act(() => {
      writeCareMode(false);
    });
    expect(findMount()!.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
  });

  it('synchronizes data-web-shell-care-mode onto both WebShellTranscript root and portal-root', () => {
    root = createRoot(host);
    act(() => {
      root!.render(
        <WebShellTranscript blocks={[]} language="en" careMode={true} />,
      );
    });

    const shellRoot = host.querySelector('[data-web-shell-root]');
    const portalRoot = document.querySelector('[data-web-shell-portal-root]');
    expect(shellRoot?.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');
    expect(portalRoot?.getAttribute(CARE_MODE_ATTRIBUTE)).toBe('true');

    act(() => {
      root!.render(
        <WebShellTranscript blocks={[]} language="en" careMode={false} />,
      );
    });
    expect(shellRoot?.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
    expect(portalRoot?.hasAttribute(CARE_MODE_ATTRIBUTE)).toBe(false);
  });
});
