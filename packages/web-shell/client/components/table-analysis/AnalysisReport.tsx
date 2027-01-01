import { useLayoutEffect, useRef, useState } from 'react';
import { randomUUID } from '../../utils/random-uuid';
import { useTableTarget } from '../table-selection/TableSelectionAction';
import { reportLabels, snapshotBlocks } from './session-report';
import { useI18n } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import { triggerBlobDownload } from '../artifacts/artifact-download-utils';
import { wrapArtifactPreview } from '../artifacts/artifactUtils';
import { escapeAttribute as escape } from '../preview/web-preview';
import type { TableSelection } from '../table-selection/selection';
import { Button } from '../ui/button';
import type { ChartSample } from './chart-data';
import { exportScope } from './chart-image';

type ReportLabels = readonly [string, string, string, string, string, string];

const labels = {
  en: [
    'Analysis report',
    'Table sample',
    'Chart snapshot',
    'Conclusion',
    'Local preview',
    'Download HTML',
  ],
  'zh-CN': [
    '分析报告',
    '表格样本',
    '图表快照',
    '结论',
    '本地预览',
    '下载 HTML',
  ],
  'zh-TW': [
    '分析報告',
    '表格樣本',
    '圖表快照',
    '結論',
    '本機預覽',
    '下載 HTML',
  ],
  ja: [
    '分析レポート',
    '表のサンプル',
    'グラフのスナップショット',
    '結論',
    'ローカルプレビュー',
    'HTML をダウンロード',
  ],
  ru: [
    'Отчёт об анализе',
    'Выборка таблицы',
    'Снимок диаграммы',
    'Вывод',
    'Локальный просмотр',
    'Скачать HTML',
  ],
  ar: [
    'تقرير التحليل',
    'عينة الجدول',
    'لقطة الرسم البياني',
    'الاستنتاج',
    'معاينة محلية',
    'تنزيل HTML',
  ],
} as const satisfies Record<WebShellLanguage, ReportLabels>;

function cell(column: ChartSample['columns'][number], index: number) {
  return column.values[index] === null
    ? '<i>∅ NULL</i>'
    : escape(column.cells[index]!);
}

function reportDocument(
  language: WebShellLanguage,
  source: TableSelection['source'],
  sample: ChartSample,
  table: boolean,
  chart: string,
  note: string,
) {
  const [title, tableLabel, chartLabel, conclusion] = labels[language];
  const { columns, rows } = sample;
  const scope = exportScope(language, source, sample.scope);
  const grid = table
    ? `<h2>${tableLabel}</h2><div class="scroll"><table><thead><tr>${columns.map((c) => `<th>${escape(c.label)}</th>`).join('')}</tr></thead><tbody>${rows.map((_, i) => `<tr>${columns.map((c) => `<td>${cell(c, i)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
    : '';
  return `<!doctype html><html lang="${language}" dir="${language === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
 body{color-scheme:light dark;background:Canvas;color:CanvasText;font:1rem/1.5 system-ui;margin:auto;padding:1rem;max-width:64rem;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}h1{font-size:1.35rem}h2{font-size:1.1rem}p,td,th{white-space:pre-wrap}.scroll{overflow:auto}table{border-collapse:collapse;width:100%}td,th{border:1px solid #8888;padding:.4rem;min-width:5rem;text-align:start}
 </style></head><body><h1>${title}</h1>${table && !chart ? `<p>${escape(scope)}</p>` : ''}${note ? `<h2>${conclusion}</h2><p>${escape(note)}</p>` : ''}${chart ? `<h2>${chartLabel}</h2><div dir="ltr" class="scroll">${chart}</div>` : ''}${grid}</body></html>`;
}

export function useAnalysisReport({
  source,
  sample,
  snapshot,
  canReport,
  onInvalidate,
}: {
  source: TableSelection['source'];
  sample: ChartSample;
  snapshot?: () => string;
  canReport: (recheck?: boolean) => boolean;
  onInvalidate: () => void;
}) {
  const { language } = useI18n();
  const [title, tableLabel, chartLabel, conclusion, preview, download] =
    labels[language];
  const [open, setOpen] = useState(false);
  const [table, setTable] = useState(false);
  const [chart, setChart] = useState('');
  const [note, setNote] = useState('');
  const [html, setHtml] = useState('');
  const [failed, setFailed] = useState(false);
  const target = useTableTarget();
  const [capturing, setCapturing] = useState(false);
  const check = useRef<
    (table: boolean, chart: string, note: string) => boolean
  >(() => false);
  useLayoutEffect(() => {
    check.current = (selected, svg, value) =>
      open &&
      selected === table &&
      svg === chart &&
      value === note &&
      !!target?.openReport &&
      target.isCurrent() &&
      canReport(true);
    return () => {
      check.current = () => false;
    };
  });
  if (!canReport()) return null;
  return (
    <fieldset
      disabled={capturing}
      data-web-shell-analysis-report=""
      className="mt-3 grid min-w-0 grid-cols-1 gap-2 border-t pt-3"
    >
      <Button
        type="button"
        variant="outline"
        className="h-9"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {title}
      </Button>
      {open && (
        <>
          <label className="flex min-h-9 items-center gap-2">
            <input
              type="checkbox"
              checked={table}
              onChange={(e) => {
                setTable(e.target.checked);
                setHtml('');
              }}
            />
            {tableLabel} · {sample.rows.length} × {sample.columns.length}
          </label>
          {(snapshot || chart) && (
            <label className="flex min-h-9 items-center gap-2">
              <input
                type="checkbox"
                checked={!!chart}
                onChange={(e) => {
                  if (!canReport()) return onInvalidate();
                  const next = e.target.checked ? (snapshot?.() ?? '') : '';
                  setFailed(e.target.checked && !next);
                  setChart(next);
                  setHtml('');
                }}
              />
              {chartLabel}
            </label>
          )}
          {failed && (
            <span role="alert">
              {chartLabel}:{' '}
              {
                {
                  en: 'Unavailable',
                  'zh-CN': '不可用',
                  'zh-TW': '無法使用',
                  ja: '利用不可',
                  ru: 'Недоступно',
                  ar: 'غير متاح',
                }[language]
              }
            </span>
          )}
          <label className="grid gap-1">
            {conclusion}
            <textarea
              className="min-w-0 rounded-md border bg-background p-2"
              rows={3}
              maxLength={4000}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                setHtml('');
              }}
            />
          </label>
          <Button
            type="button"
            variant="secondary"
            disabled={!table && !chart && !note.trim()}
            onClick={() => {
              if (!canReport()) return onInvalidate();
              setHtml(
                reportDocument(language, source, sample, table, chart, note),
              );
            }}
          >
            {preview}
          </Button>
          {target?.openReport && (
            <Button
              type="button"
              variant="outline"
              className="h-auto min-h-9 whitespace-normal"
              disabled={capturing || (!table && !chart && !note.trim())}
              onClick={async () => {
                if (!check.current(table, chart, note)) return;
                setCapturing(true);
                setFailed(false);
                try {
                  const blocks = await snapshotBlocks(
                    sample,
                    source,
                    table ? tableLabel : '',
                    chartLabel,
                    chart,
                    exportScope(language, '', sample.scope),
                  );
                  if (!check.current(table, chart, note)) return;
                  if (note.trim())
                    blocks.push({
                      id: randomUUID(),
                      type: 'text',
                      title: conclusion,
                      text: note,
                    });
                  target.openReport?.(blocks);
                  onInvalidate();
                } catch {
                  setFailed(true);
                } finally {
                  setCapturing(false);
                }
              }}
            >
              {reportLabels[language][1]}
            </Button>
          )}
          {html && (
            <>
              <iframe
                className="h-80 w-full rounded-md border"
                title={title}
                sandbox=""
                referrerPolicy="no-referrer"
                srcDoc={wrapArtifactPreview(html, title)}
              />
              <Button
                type="button"
                onClick={() => {
                  if (!canReport()) return onInvalidate();
                  triggerBlobDownload(
                    new Blob([html], { type: 'text/html;charset=utf-8' }),
                    'analysis-report.html',
                  );
                }}
              >
                {download}
              </Button>
            </>
          )}
        </>
      )}
    </fieldset>
  );
}
