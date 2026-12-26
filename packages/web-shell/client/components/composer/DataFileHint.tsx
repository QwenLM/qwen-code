import { useI18n } from '../../i18n';
import { MAX_FILE_ATTACHMENT_DATA_BYTES } from '../../utils/imageIngestion';
import { DialogDescription } from '../ui/dialog';
import { dataInputMessages } from './data-input-messages';

const MAX_DROP_DIALOG_ROWS = 100;
const DATA_FILE = /\.(?:xlsx?|xlsm|xlsb|csv|tsv)$/i;

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DataFileHint({
  attach,
  uploadLimit,
  largest = 0,
}: {
  attach: boolean;
  uploadLimit?: number;
  largest?: number;
}) {
  const { language } = useI18n();
  const m = dataInputMessages[language];
  return (
    <span className="block space-y-1 px-2 py-1 text-xs leading-relaxed whitespace-normal text-muted-foreground">
      {attach && <span className="block">{m.attach}</span>}
      {uploadLimit !== undefined && (
        <span className="block">
          {m.upload(
            uploadLimit % 1048576 === 0
              ? `${uploadLimit / 1048576} MiB`
              : `${uploadLimit} B`,
          )}
        </span>
      )}
      {attach && <span className="block">{m.excel}</span>}
      {largest > MAX_FILE_ATTACHMENT_DATA_BYTES && (
        <span className="block font-medium text-foreground">
          {uploadLimit !== undefined && largest <= uploadLimit
            ? m.large
            : m.split}
        </span>
      )}
    </span>
  );
}

export function DropFileDetails({
  files,
  uploadLimit,
}: {
  files: File[];
  uploadLimit: number;
}) {
  const { t } = useI18n();
  const largest = files.reduce(
    (max, file) => (DATA_FILE.test(file.name) ? Math.max(max, file.size) : max),
    -1,
  );
  return (
    <>
      <DialogDescription>
        {largest >= 0 ? (
          <DataFileHint largest={largest} attach uploadLimit={uploadLimit} />
        ) : (
          t('composer.dropChoice.description')
        )}
      </DialogDescription>
      <div className="max-h-32 overflow-auto rounded-lg border bg-background/70 px-3 py-2 text-xs">
        {files.slice(0, MAX_DROP_DIALOG_ROWS).map((file, index) => (
          <div
            key={`${file.name}:${file.size}:${index}`}
            className="flex items-center justify-between gap-3"
          >
            <span className="min-w-0 truncate">{file.name}</span>
            <span className="shrink-0 text-muted-foreground">
              {formatAttachmentSize(file.size)}
            </span>
          </div>
        ))}
        {files.length > MAX_DROP_DIALOG_ROWS && (
          <div className="pt-1 text-muted-foreground">
            {t('composer.dropChoice.moreFiles', {
              count: files.length - MAX_DROP_DIALOG_ROWS,
            })}
          </div>
        )}
      </div>
    </>
  );
}
