/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import type { ContextUsageReading } from '../artifacts/contextUsageView';
import { ContextUsageMessage } from './ContextUsageMessage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

export function createContextUsageMessageHarness() {
  const mounted: Array<{ root: Root; container: HTMLElement }> = [];

  function render(
    status: ContextUsageReading,
    compact?: boolean,
    onShowDetail?: () => void,
    language: 'en' | 'zh-CN' = 'en',
  ): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <ContextUsageMessage
            status={status}
            onShowDetail={onShowDetail}
            {...(compact === undefined ? {} : { compact })}
          />
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });
    return container;
  }

  function cleanup() {
    for (const { root, container } of mounted.splice(0)) {
      act(() => root.unmount());
      container.remove();
    }
  }

  return { mounted, render, cleanup };
}
