/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RotateCwIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import styles from './ArtifactPanel.module.css';

type HtmlArtifactViewport = 'desktop' | 'tablet' | 'mobile' | 'custom';

type ViewportSize = {
  width: number;
  height: number;
};

const MIN_CUSTOM_WIDTH = 320;
const MAX_CUSTOM_WIDTH = 1440;
const MIN_CUSTOM_HEIGHT = 480;
const MAX_CUSTOM_HEIGHT = 1600;
const MIN_SCALE = 50;
const MAX_SCALE = 100;

const FIXED_VIEWPORTS: Record<
  Exclude<HtmlArtifactViewport, 'desktop' | 'custom'>,
  ViewportSize
> = {
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function HtmlArtifactPreviewWorkbench({
  content,
  workspacePath,
  renderPreview,
  renderSource,
  showRefreshControl = true,
  showSourceControl = true,
}: {
  content: string;
  workspacePath: string;
  renderPreview: (revision: number) => ReactNode;
  renderSource: (content: string) => ReactNode;
  showRefreshControl?: boolean;
  showSourceControl?: boolean;
}) {
  const { t, isRtl } = useI18n();
  const [viewport, setViewport] = useState<HtmlArtifactViewport>('desktop');
  const [customWidth, setCustomWidth] = useState(1024);
  const [customHeight, setCustomHeight] = useState(768);
  const [scale, setScale] = useState(100);
  const [sourceMode, setSourceMode] = useState(false);
  const [revision, setRevision] = useState(0);
  const [customWidthDraft, setCustomWidthDraft] = useState('1024');
  const [customHeightDraft, setCustomHeightDraft] = useState('768');

  const title = t('artifact.previewTitle', { path: workspacePath });
  const transformOrigin = isRtl ? 'top right' : 'top left';
  const fixedSize =
    viewport === 'custom'
      ? { width: customWidth, height: customHeight }
      : viewport === 'desktop'
        ? undefined
        : FIXED_VIEWPORTS[viewport];
  const scaleFactor = scale / 100;
  const viewportLabel =
    viewport === 'desktop'
      ? t('artifact.previewDesktop')
      : viewport === 'tablet'
        ? t('artifact.previewTablet')
        : viewport === 'mobile'
          ? t('artifact.previewMobile')
          : t('artifact.previewCustom');
  const dimensions = fixedSize
    ? `${fixedSize.width} × ${fixedSize.height}px`
    : t('artifact.previewFit');
  const commitCustomWidth = (draft: string) => {
    const trimmed = draft.trim();
    const value = trimmed === '' ? Number.NaN : Number(trimmed);
    const next = Number.isFinite(value)
      ? clamp(Math.round(value), MIN_CUSTOM_WIDTH, MAX_CUSTOM_WIDTH)
      : customWidth;
    setCustomWidth(next);
    setCustomWidthDraft(String(next));
    setViewport('custom');
  };
  const commitCustomHeight = (draft: string) => {
    const trimmed = draft.trim();
    const value = trimmed === '' ? Number.NaN : Number(trimmed);
    const next = Number.isFinite(value)
      ? clamp(Math.round(value), MIN_CUSTOM_HEIGHT, MAX_CUSTOM_HEIGHT)
      : customHeight;
    setCustomHeight(next);
    setCustomHeightDraft(String(next));
    setViewport('custom');
  };

  return (
    <section
      className={styles.htmlWorkbench}
      data-testid="html-preview-workbench"
      aria-label={title}
    >
      <div className={styles.htmlWorkbenchToolbar}>
        <div
          className={styles.htmlWorkbenchPresets}
          role="group"
          aria-label={t('artifact.previewViewport')}
        >
          {(
            [
              ['desktop', t('artifact.previewDesktop')],
              ['tablet', t('artifact.previewTablet')],
              ['mobile', t('artifact.previewMobile')],
              ['custom', t('artifact.previewCustom')],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={viewport === value ? 'secondary' : 'outline'}
              aria-pressed={viewport === value}
              data-testid={`html-preview-viewport-${value}`}
              onClick={() => setViewport(value)}
            >
              {label}
            </Button>
          ))}
        </div>
        {(showRefreshControl || showSourceControl) && (
          <div className={styles.htmlWorkbenchActions}>
            {showRefreshControl && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t('common.refresh')}
                title={t('common.refresh')}
                data-testid="html-preview-refresh"
                disabled={sourceMode}
                onClick={() => setRevision((value) => value + 1)}
              >
                <RotateCwIcon aria-hidden />
                {t('common.refresh')}
              </Button>
            )}
            {showSourceControl && (
              <Button
                type="button"
                size="sm"
                variant={sourceMode ? 'secondary' : 'ghost'}
                aria-pressed={sourceMode}
                data-testid="html-preview-source-toggle"
                onClick={() => setSourceMode((value) => !value)}
              >
                {t(
                  sourceMode
                    ? 'attachment.showPreview'
                    : 'attachment.showSource',
                )}
              </Button>
            )}
          </div>
        )}
        <label className={styles.htmlWorkbenchScale}>
          <span>{t('artifact.previewScale')}</span>
          <input
            type="range"
            min={MIN_SCALE}
            max={MAX_SCALE}
            step={5}
            value={scale}
            aria-label={t('artifact.previewScale')}
            onChange={(event) => setScale(Number(event.target.value))}
          />
          <output>{scale}%</output>
        </label>
      </div>
      {viewport === 'custom' && (
        <div className={styles.htmlWorkbenchCustomControls}>
          <label>
            <span>{t('artifact.previewWidth')}</span>
            <input
              type="text"
              inputMode="numeric"
              value={customWidthDraft}
              aria-label={t('artifact.previewWidth')}
              onChange={(event) => setCustomWidthDraft(event.target.value)}
              onBlur={(event) => commitCustomWidth(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitCustomWidth(event.currentTarget.value);
                }
              }}
            />
          </label>
          <label>
            <span>{t('artifact.previewHeight')}</span>
            <input
              type="text"
              inputMode="numeric"
              value={customHeightDraft}
              aria-label={t('artifact.previewHeight')}
              onChange={(event) => setCustomHeightDraft(event.target.value)}
              onBlur={(event) => commitCustomHeight(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitCustomHeight(event.currentTarget.value);
                }
              }}
            />
          </label>
        </div>
      )}
      <p className={styles.htmlWorkbenchStatus} role="status">
        {t('artifact.previewStatus', {
          viewport: viewportLabel,
          dimensions,
          scale,
        })}
      </p>
      <div
        className={styles.htmlWorkbenchStage}
        data-testid="html-workbench-stage"
        tabIndex={0}
        role="region"
        aria-label={t('artifact.previewViewport')}
      >
        {sourceMode ? (
          <div className={styles.htmlWorkbenchSource}>
            {renderSource(content)}
          </div>
        ) : (
          <div
            className={styles.htmlPreviewFrame}
            data-testid="html-preview-frame"
            style={
              fixedSize
                ? {
                    width: `${fixedSize.width * scaleFactor}px`,
                    height: `${fixedSize.height * scaleFactor}px`,
                  }
                : undefined
            }
          >
            <div
              className={styles.htmlPreviewScaled}
              data-testid="html-preview-scaled"
              style={
                fixedSize
                  ? {
                      width: `${fixedSize.width}px`,
                      height: `${fixedSize.height}px`,
                      transform: `scale(${scaleFactor})`,
                      transformOrigin,
                    }
                  : {
                      width: `${100 / scaleFactor}%`,
                      height: `${100 / scaleFactor}%`,
                      transform: `scale(${scaleFactor})`,
                      transformOrigin,
                    }
              }
            >
              {renderPreview(revision)}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
