/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { useEffect, useRef, useState } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { t } from '../../i18n/index.js';
import {
  isLocalPathOpenAvailable,
  openPathLocally,
} from '@qwen-code/serve/local-path-open.js';
import {
  sanitizeFilenameForDisplay,
  truncateToWidth,
} from '../utils/textUtils.js';
import {
  verifiedArtifactFile,
  workspaceArtifacts,
  type WorkspaceArtifact,
} from '../utils/workspace-artifacts.js';
import { useModelSearch } from './use-model-search.js';
import type { Key } from './useKeypress.js';

export interface ArtifactDialogProps {
  config: Config;
  height: number;
  onClose: () => void;
}

function label(item: WorkspaceArtifact) {
  const name = sanitizeFilenameForDisplay(path.basename(item.workspacePath));
  const bytes = item.sizeBytes;
  const size =
    bytes === undefined
      ? ''
      : bytes >= 1048576
        ? ` · ${(bytes / 1048576).toFixed(1)} MB`
        : ` · ${Math.ceil(bytes / 1024)} KB`;
  return (
    name +
    size +
    ' · ' +
    sanitizeFilenameForDisplay(item.updatedAt.slice(0, 10))
  );
}

export function useArtifactPicker(
  { config, height, onClose }: ArtifactDialogProps,
  width: number,
) {
  const sessionId = config.getSessionId();
  const [files, setFiles] = useState<WorkspaceArtifact[]>([]);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<string>();
  const pending = useRef(false);
  const controller = useRef<AbortController | undefined>(undefined);
  const search = useModelSearch();

  useEffect(() => {
    const load = new AbortController();
    controller.current = load;
    async function read() {
      try {
        for await (const page of workspaceArtifacts(config, load.signal)) {
          if (load.signal.aborted) return;
          setFiles(page.files);
          if (page.skipped) setWarning(t('Some sessions could not be read.'));
        }
      } catch {
        if (!load.signal.aborted)
          setWarning(t('Artifacts are unavailable in this workspace.'));
      } finally {
        if (!load.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => load.abort();
  }, [config, sessionId]);

  const matches = files.filter((item) =>
    search.matches(item.workspacePath, item.title, item.kind),
  );
  const selected = matches[index];
  const png = selected && /\.png$/i.test(selected.workspacePath);

  async function activate(item: WorkspaceArtifact, showPreview: boolean) {
    const signal = controller.current?.signal;
    if (!signal || pending.current) return;
    pending.current = true;
    try {
      const file = await verifiedArtifactFile(config, item, signal);
      if (signal.aborted || config.getSessionId() !== sessionId) return;
      if (!file) {
        setError(
          t(
            'File changed or unavailable. Check the original path and file type.',
          ),
        );
      } else if (showPreview) {
        setPreview(file);
      } else if (!isLocalPathOpenAvailable()) {
        setError(t('Opening files requires a local desktop.'));
      } else {
        await openPathLocally(file);
        if (!signal.aborted) onClose();
      }
    } catch {
      if (!signal.aborted)
        setError(
          t(
            'Could not open this file. Check the path and default application.',
          ),
        );
    } finally {
      pending.current = false;
    }
  }

  function handleKey(key: Key) {
    if (key.name === 'escape') {
      if (preview) setPreview(undefined);
      else if (search.exitSearch()) setIndex(0);
      else onClose();
      setError('');
      return;
    }
    if (pending.current || preview) return;
    setError('');
    if (search.ignoreListKey(key)) {
      search.handleKey(key);
      setIndex(0);
    } else if (key.name === 'up' || key.name === 'down') {
      setIndex((i) =>
        Math.max(
          0,
          Math.min(matches.length - 1, i + (key.name === 'up' ? -1 : 1)),
        ),
      );
    } else if (selected && key.name === 'return') {
      void activate(selected, false);
    } else if (selected && png && key.sequence === ' ') {
      void activate(selected, true);
    } else {
      search.handleKey(key);
    }
  }

  const limit = Math.max(1, Math.min(12, height - 10));
  const start = Math.max(0, index - limit + 1);
  const rows = matches.slice(start, start + limit).map((item, i) => {
    const current = item.sessionId === sessionId;
    const header =
      i === 0 || current !== (matches[start + i - 1]?.sessionId === sessionId);
    return {
      key: item.sessionId + ':' + item.id,
      heading: header
        ? current
          ? t('Current session')
          : t('Previous sessions')
        : undefined,
      text: truncateToWidth(
        (start + i === index ? '› ' : '  ') + label(item),
        width,
      ),
      selected: start + i === index,
    };
  });
  const details = selected
    ? sanitizeFilenameForDisplay(selected.workspacePath)
    : loading
      ? t('Loading artifacts…')
      : warning ||
        (files.length
          ? t('No matching artifacts')
          : t('No artifacts in this workspace'));
  const footer =
    png && !search.searching
      ? t('↑↓ Select · Enter Open · Space Preview · Esc Close')
      : t('↑↓ Select · Enter Open · Esc Back');
  return {
    handleKey,
    preview,
    rows,
    error,
    details,
    footer,
    title: t('Artifacts') + '  ·  ' + search.hint(matches.length),
    warning: rows.length ? (loading ? t('Loading artifacts…') : warning) : '',
  };
}
