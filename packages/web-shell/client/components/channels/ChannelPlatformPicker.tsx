/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { PlusIcon, XIcon } from 'lucide-react';
import type { DaemonChannelTypeDescriptor } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  CHANNEL_METHOD_PLATFORMS,
  PLATFORM_MARKS,
  isRepositoryOnlyChannelType,
} from './channel-platform';
import { pickerMessages } from './channel-platform-picker-messages';
import styles from './ChannelsManagerPage.module.css';

interface Platform {
  type: string;
  displayName: string;
  methods: DaemonChannelTypeDescriptor[];
}

function methodLabel({ type, outboundOnly }: DaemonChannelTypeDescriptor) {
  if (!CHANNEL_METHOD_PLATFORMS[type]) return undefined;
  if (
    outboundOnly ??
    ['dingtalk-webhook', 'feishu-webhook', 'wecom-webhook'].includes(type)
  ) {
    return 'channels.method.webhook';
  }
  if (type === 'wecom') return 'channels.method.intelligentBot';
  if (type === 'dingtalk' || type === 'feishu')
    return 'channels.method.applicationBot';
  return undefined;
}

export function ChannelPlatformPicker({
  platforms,
  disabled,
  getPlatformName,
  onSelect,
  query,
  onQueryChange,
}: {
  platforms: Platform[];
  disabled: boolean;
  getPlatformName: (platform: Platform) => string;
  onSelect: (platform: Platform, trigger: HTMLButtonElement) => void;
  query: string;
  onQueryChange: (query: string) => void;
}) {
  const { language, t } = useI18n();
  const copy = pickerMessages[language];
  const input = useRef<HTMLInputElement>(null);
  const [displayQuery, setDisplayQuery] = useState(query);
  const [committedQuery, setCommittedQuery] = useState(query);
  const committedRef = useRef(query);
  const composingRef = useRef(false);
  useEffect(() => {
    setDisplayQuery(query);
    setCommittedQuery(query);
    committedRef.current = query;
  }, [query]);
  const term = committedQuery.trim().toLowerCase();
  const matches = platforms.filter((platform) =>
    [
      getPlatformName(platform),
      platform.displayName,
      platform.type,
      ...platform.methods.flatMap((method) => {
        const label = methodLabel(method);
        return [method.type, method.displayName, label ? t(label) : ''];
      }),
    ].some((name) => name.toLowerCase().includes(term)),
  );
  const groups: Record<
    'communication' | 'repositories' | 'integrations',
    Platform[]
  > = { communication: [], repositories: [], integrations: [] };
  for (const platform of matches) {
    if (isRepositoryOnlyChannelType(platform.type))
      groups.repositories.push(platform);
    else if (platform.type === 'generic-webhook')
      groups.integrations.push(platform);
    else groups.communication.push(platform);
  }
  return (
    <>
      <div className="flex items-center gap-2">
        <Input
          type="search"
          ref={input}
          aria-label={copy.search}
          placeholder={copy.search}
          value={displayQuery}
          onChange={(event) => {
            const value = event.target.value;
            setDisplayQuery(value);
            if (!composingRef.current && value !== committedRef.current) {
              committedRef.current = value;
              setCommittedQuery(value);
              onQueryChange(value);
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const value = event.currentTarget.value;
            setDisplayQuery(value);
            if (value === committedRef.current) return;
            committedRef.current = value;
            setCommittedQuery(value);
            onQueryChange(value);
          }}
          className="[&::-webkit-search-cancel-button]:hidden"
        />
        {displayQuery && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={copy.clear}
            onClick={() => {
              composingRef.current = false;
              committedRef.current = '';
              setDisplayQuery('');
              setCommittedQuery('');
              onQueryChange('');
              input.current?.focus();
            }}
          >
            <XIcon />
          </Button>
        )}
      </div>
      {matches.length === 0 && (
        <p role="status" className={styles.sectionDescription}>
          {copy.empty}
        </p>
      )}
      {(['communication', 'repositories', 'integrations'] as const).map(
        (category) =>
          groups[category].length > 0 && (
            <div key={category} className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">{copy[category]}</h3>
              <div className={styles.platformGrid}>
                {groups[category].map((platform) => (
                  <button
                    key={platform.type}
                    type="button"
                    className={styles.platformCard}
                    data-testid={`channel-platform-${platform.type}`}
                    disabled={disabled}
                    aria-label={t('channels.platform.configureNamed', {
                      platform: getPlatformName(platform),
                    })}
                    onClick={(event) => onSelect(platform, event.currentTarget)}
                  >
                    <span className={styles.platformMark} aria-hidden="true">
                      {PLATFORM_MARKS[platform.type] ??
                        platform.displayName[0]?.toUpperCase() ??
                        '?'}
                    </span>
                    <span className={styles.platformCopy}>
                      <span className={styles.platformName}>
                        {getPlatformName(platform)}
                      </span>
                      <span className={styles.platformHint}>
                        {t('channels.platform.add')}
                      </span>
                    </span>
                    <span className={styles.platformAction} aria-hidden="true">
                      <PlusIcon />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ),
      )}
    </>
  );
}

export function ChannelMethodDetails({
  descriptor,
}: {
  descriptor: DaemonChannelTypeDescriptor;
}) {
  const { language, t } = useI18n();
  const copy = pickerMessages[language];
  const { type } = descriptor;
  const method = methodLabel(descriptor);
  if (!method) return <span>{descriptor.displayName}</span>;
  const requirement =
    method === 'channels.method.webhook'
      ? type === 'wecom-webhook'
        ? copy.push
        : copy.webhook
      : type === 'wecom'
        ? copy.wecom
        : type === 'feishu'
          ? copy.feishu
          : copy.dingtalk;
  return (
    <>
      <span>{t(method)}</span>
      <span className="text-xs font-normal text-muted-foreground">
        {t(`${method}.description`)}
      </span>
      <span className="text-xs font-normal">{requirement}</span>
    </>
  );
}
