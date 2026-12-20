/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useMemo } from 'react';
import { useI18n } from '../i18n';
import { Badge } from '../components/ui/badge';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldTitle,
} from '../components/ui/field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
import { Switch } from '../components/ui/switch';
import {
  READ_ALOUD_RATES,
  refreshReadAloudVoices,
  setReadAloudLocalOnly,
  setReadAloudRate,
  setReadAloudVoiceURI,
  useReadAloud,
} from './read-aloud-controller';

const AUTO_VOICE_VALUE = '__auto__';

export function ReadAloudSettingsRow() {
  const { t } = useI18n();
  const localOnlyId = useId();
  const localOnlyHintId = useId();
  const { supported, preferences, persistent, voices } = useReadAloud();

  useEffect(() => {
    refreshReadAloudVoices();
  }, []);

  const localVoices = useMemo(
    () => voices.filter((voice) => voice.localService),
    [voices],
  );
  const availableVoices = useMemo(
    () => (preferences.localOnly ? localVoices : voices),
    [localVoices, preferences.localOnly, voices],
  );

  const selectedVoiceValue = useMemo(() => {
    if (!preferences.voiceURI) return AUTO_VOICE_VALUE;
    return availableVoices.some(
      (voice) => voice.voiceURI === preferences.voiceURI,
    )
      ? preferences.voiceURI
      : AUTO_VOICE_VALUE;
  }, [availableVoices, preferences.voiceURI]);

  const statusText = !supported
    ? t('readAloud.settings.statusUnavailable')
    : localVoices.length === 0
      ? t('readAloud.settings.statusNoLocal')
      : localVoices.length === 1
        ? t('readAloud.settings.statusLocalOne')
        : t('readAloud.settings.statusLocalCount', {
            count: localVoices.length,
          });

  const description = [
    t('readAloud.settings.description'),
    persistent
      ? t('readAloud.settings.saved')
      : t('readAloud.settings.temporary'),
    statusText,
  ].join(' ');

  return (
    <Field
      orientation="responsive"
      className="min-h-20 gap-6 px-5 py-4 max-md:min-h-0 max-md:gap-3 max-md:px-4 max-md:py-3.5"
    >
      <FieldContent className="min-w-0">
        <FieldTitle>
          <span>{t('readAloud.settings.title')}</span>
          <Badge variant="outline">{t('settings.scope.browser')}</Badge>
        </FieldTitle>
        <FieldDescription className="max-w-3xl">{description}</FieldDescription>
      </FieldContent>
      <div className="flex min-w-0 flex-col items-end gap-2.5 max-md:items-start">
        <div className="flex flex-col items-end gap-1 max-md:items-start">
          <div className="flex items-center gap-2.5">
            <label
              htmlFor={localOnlyId}
              className="text-xs text-muted-foreground"
            >
              {t('readAloud.settings.localOnly')}
            </label>
            <Switch
              id={localOnlyId}
              aria-label={t('readAloud.settings.localOnly')}
              aria-describedby={localOnlyHintId}
              checked={preferences.localOnly}
              disabled={!supported}
              onCheckedChange={setReadAloudLocalOnly}
            />
          </div>
          <p
            id={localOnlyHintId}
            className="max-w-xs text-end text-[11px] leading-snug text-muted-foreground max-md:text-start"
          >
            {t('readAloud.settings.localOnlyHint')}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 max-md:justify-start">
          <Select
            value={selectedVoiceValue}
            disabled={!supported}
            onValueChange={(next) =>
              setReadAloudVoiceURI(next === AUTO_VOICE_VALUE ? '' : next)
            }
          >
            <SelectTrigger
              aria-label={t('readAloud.settings.voice')}
              className="h-8 w-60 text-xs max-md:w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={AUTO_VOICE_VALUE}>
                {t('readAloud.settings.voiceAuto')}
              </SelectItem>
              {availableVoices.map((voice) => {
                const suffix = voice.lang ? ` (${voice.lang})` : '';
                const remoteSuffix = !voice.localService
                  ? ` · ${t('readAloud.settings.voiceRemoteTag')}`
                  : '';
                return (
                  <SelectItem key={voice.voiceURI} value={voice.voiceURI}>
                    {`${voice.name}${suffix}${remoteSuffix}`}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
          <Select
            value={String(preferences.rate)}
            disabled={!supported}
            onValueChange={(next) => setReadAloudRate(Number(next))}
          >
            <SelectTrigger
              aria-label={t('readAloud.settings.rate')}
              className="h-8 w-20 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {READ_ALOUD_RATES.map((rate) => (
                <SelectItem key={rate} value={String(rate)}>
                  {`${rate}×`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </Field>
  );
}
