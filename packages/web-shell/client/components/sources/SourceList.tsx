import type { ComponentType } from 'react';
import type { SessionLocator } from './session-source-navigation';
import { LinkIcon } from 'lucide-react';
import type { WebShellSource } from '../../customization';
import { useI18n } from '../../i18n';
import { FileTypeIcon } from '../FileTypeIcon';
import { sourceKey, sourceLocation, sourceTitle } from './sourceEntries';
import styles from '../panels/EnvironmentPanel.module.css';

export interface SessionSourceRowProps {
  entry: Extract<WebShellSource, { type: 'source' }>;
  locator: SessionLocator;
  onOpen?: () => void;
}

export function SourceList({
  SessionRow,
  entries,
  onOpen,
}: {
  entries: readonly WebShellSource[];
  SessionRow?: ComponentType<SessionSourceRowProps>;
  onOpen?: (entry: WebShellSource) => void;
}) {
  const { t } = useI18n();
  return (
    <ul className={styles.attachmentFiles}>
      {entries.map((entry) =>
        SessionRow &&
        entry.type === 'source' &&
        entry.source.locator.type === 'session' ? (
          <SessionRow
            key={sourceKey(entry)}
            entry={entry}
            locator={entry.source.locator}
            onOpen={onOpen ? () => onOpen(entry) : undefined}
          />
        ) : (
          <li key={sourceKey(entry)}>
            <button
              type="button"
              className={styles.attachmentFile}
              title={sourceLocation(entry)}
              aria-label={
                entry.type === 'source'
                  ? `${t('sources.open')} ${sourceTitle(entry)}`
                  : undefined
              }
              disabled={!onOpen}
              onClick={() => onOpen?.(entry)}
            >
              {entry.type === 'source' && entry.source.kind !== 'file' ? (
                <LinkIcon
                  size={16}
                  strokeWidth={1.7}
                  className={styles.attachmentFileIcon}
                />
              ) : (
                <FileTypeIcon
                  name={sourceLocation(entry)}
                  mimeType={
                    entry.type === 'attachment'
                      ? entry.attachment.mimeType
                      : undefined
                  }
                  size={16}
                  strokeWidth={1.7}
                  className={styles.attachmentFileIcon}
                  aria-hidden="true"
                />
              )}
              <span className={styles.attachmentFileName}>
                {sourceTitle(entry)}
              </span>
            </button>
          </li>
        ),
      )}
    </ul>
  );
}
