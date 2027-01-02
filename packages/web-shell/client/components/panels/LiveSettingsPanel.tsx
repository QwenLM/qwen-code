/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ChevronLeftIcon } from 'lucide-react';
import type { Ref, RefObject } from 'react';
import styles from '../../App.module.css';
import { useI18n } from '../../i18n';
import { LiveVoiceSettingsCard } from '../../live/LiveVoiceSettingsCard';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';

export interface LiveSettingsPanelProps {
  navigationRailVisible: boolean;
  onReturnToChat: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
  liveVoicePageSlotRef: Ref<HTMLDivElement>;
  liveSetup: UseLiveVoiceSetupResult;
  settingsLoading: boolean;
  settingsErrorMessage?: string;
}

export function LiveSettingsPanel({
  navigationRailVisible,
  onReturnToChat,
  headingRef,
  liveVoicePageSlotRef,
  liveSetup,
  settingsLoading,
  settingsErrorMessage,
}: LiveSettingsPanelProps) {
  const { t } = useI18n();
  return (
    <div className="-mx-5 -mt-4" data-testid="live-settings-page">
      <div className={styles.fullPageHeader}>
        {!navigationRailVisible && (
          <button
            type="button"
            className={styles.fullPageBack}
            onClick={onReturnToChat}
            aria-label={t('common.back')}
          >
            <ChevronLeftIcon size={18} className="rtl:-scale-x-100" />
          </button>
        )}
        <h1
          ref={headingRef}
          tabIndex={-1}
          className={`${styles.fullPageTitle} outline-none`}
        >
          {t('sidebar.liveSettings')}
        </h1>
        <div
          ref={liveVoicePageSlotRef}
          className={styles.liveVoicePageSlot}
          data-live-voice-page-slot
        />
      </div>
      {liveSetup.supported ? (
        <LiveVoiceSettingsCard setup={liveSetup} />
      ) : (
        <p className="p-5 text-sm text-muted-foreground" role="status">
          {settingsLoading
            ? t('common.loading')
            : settingsErrorMessage || t('sidebar.liveSettingsUnavailable')}
        </p>
      )}
    </div>
  );
}
