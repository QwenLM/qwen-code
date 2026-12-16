/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import styles from './ChatEditor.module.css';
import { Switch } from './ui/switch';
import {
  reasoningPreviewSupports,
  type SelectionResult,
} from './use-composer-effort';

export function ComposerReasoningControls({
  reasoning,
  onSelect,
  busy,
}: {
  reasoning: DaemonReasoningControls;
  onSelect?: (value: ReasoningSelection, source?: 'toggle') => SelectionResult;
  busy: boolean;
}) {
  const { t } = useI18n();
  const select = (value: ReasoningSelection, source?: 'toggle') => {
    if (!busy) void onSelect?.(value, source);
  };

  return (
    <div data-web-shell-model-reasoning>
      <div className={styles.reasoningThinkingRow} data-web-shell-thinking-row>
        <span>{t('reasoning.thinking')}</span>
        <Switch
          checked={reasoning.enabled}
          aria-disabled={busy || undefined}
          disabled={
            !onSelect ||
            reasoning.canDisable === false ||
            (!reasoning.enabled && reasoning.canEnable === false)
          }
          aria-label={t('reasoning.thinking')}
          data-web-shell-thinking-toggle
          onCheckedChange={(enabled) =>
            void select(
              enabled
                ? (reasoning.enableValue ??
                    reasoning.defaultEffort ??
                    'default')
                : 'none',
              'toggle',
            )
          }
        />
      </div>
      <div
        className={styles.effortSegments}
        role="group"
        aria-label={t('reasoning.effort')}
      >
        {reasoning.efforts.map((effort) => (
          <button
            key={effort}
            type="button"
            className={`${styles.reasoningEffortRow}${
              reasoning.enabled && reasoning.effort === effort
                ? ` ${styles.reasoningEffortRowActive}`
                : ''
            }`}
            aria-pressed={reasoning.enabled && reasoning.effort === effort}
            data-web-shell-effort={effort}
            disabled={!onSelect || !reasoningPreviewSupports(reasoning, effort)}
            aria-disabled={busy || undefined}
            onClick={() => select(effort)}
          >
            {t(`reasoning.effort.${effort}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
