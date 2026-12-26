import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { type DataResult, resultValue } from './data-result';
import { dataResultMessages } from './data-result-messages';
import { ResultComparison } from './ResultComparison';
import { shelfMessages } from './result-shelf-messages';
import { SqlResultPreview } from './SqlResultPreview';
import { sanitizeControlChars } from './toolFormatting';

interface Props {
  sessionId: string;
  initialHistory?: boolean;
  entries: readonly {
    sessionId: string;
    id: string;
    result: DataResult;
    toolName?: string;
  }[];
  onJump: (id: string) => void;
}

export function ResultShelf(props: Props) {
  return <SessionResults key={props.sessionId} {...props} />;
}

function SessionResults({
  sessionId,
  entries,
  onJump,
  initialHistory = false,
}: Props) {
  const [history, setHistory] = useState(initialHistory);
  const { language } = useI18n();
  const m = shelfMessages[language];
  const data = dataResultMessages[language];
  const [pinned, setPinned] = useState(new Set<string>());
  const [names, setNames] = useState(new Map<string, string>());
  const [selected, setSelected] = useState<string[]>([]);
  const items = useMemo(() => {
    const active = entries.filter(
      (entry) => sessionId && entry.sessionId === sessionId,
    );
    const ids = new Set<string>();
    const duplicates = new Set<string>();
    for (const { id } of active) {
      if (ids.has(id)) duplicates.add(id);
      ids.add(id);
    }
    for (const id of duplicates) ids.delete(id);
    return active
      .filter(({ id }) => ids.has(id))
      .map(({ id, result, toolName }, i) => ({
        id,
        number: i + 1,
        stateKey: `${JSON.stringify(id)}:${resultValue(result)}`,
        result,
        toolName,
      }));
  }, [entries, sessionId]);
  const labeled = useMemo(
    () =>
      items.map((item) => ({
        ...item,
        label: `#${item.number} ${sanitizeControlChars((history ? item.toolName : names.get(item.stateKey)?.trim()) || item.result.source || item.result.resultId || '')}`,
      })),
    [history, items, names],
  );
  const keys = new Set(items.map((item) => item.stateKey));
  if (selected.some((key) => !keys.has(key)))
    setSelected(selected.filter((key) => keys.has(key)));
  if ([...pinned].some((key) => !keys.has(key)))
    setPinned(new Set([...pinned].filter((key) => keys.has(key))));
  if ([...names.keys()].some((key) => !keys.has(key)))
    setNames(new Map([...names].filter(([key]) => keys.has(key))));
  const viewItems = history
    ? labeled
    : [...labeled].sort(
        (x, y) =>
          Number(pinned.has(y.stateKey)) - Number(pinned.has(x.stateKey)),
      );
  const [a, b] = selected.map((key) =>
    viewItems.find((item) => item.stateKey === key),
  );
  return (
    <section
      aria-label={history ? m.history : m.title}
      className="min-w-0 space-y-3 text-sm tabular-nums [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          {history ? m.history : m.title} · {items.length}
        </h3>
        {!!items.length && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setHistory(!history)}
          >
            {history ? m.title : m.history}
          </Button>
        )}
      </div>
      {!items.length ? <p>{m.empty}</p> : !history && <p>{m.compare}</p>}
      <ul className="divide-y divide-border">
        {viewItems.map(({ id, stateKey, result, label }) => {
          const pin = pinned.has(stateKey);
          const checked = selected.includes(stateKey);
          return (
            <li key={id} className="space-y-1 py-2">
              {history ? (
                <strong>
                  <bdi>{label}</bdi>
                </strong>
              ) : (
                <label className="flex items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length === 2}
                    onChange={() =>
                      setSelected(
                        checked
                          ? selected.filter((key) => key !== stateKey)
                          : [...selected, stateKey],
                      )
                    }
                  />
                  <bdi>{label}</bdi>
                </label>
              )}
              {history && result.displaySql ? (
                <SqlResultPreview result={result} />
              ) : (
                <p className="text-muted-foreground">
                  {data.shown}: {result.rows.length}
                  {result.totalRows === undefined
                    ? ` · ${data.unknown}`
                    : ` / ${result.totalRows}`}
                  {result.truncated && ` · ${m.truncated}`}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {!history && (
                  <>
                    <Input
                      className="flex-1 basis-32"
                      aria-label={`${m.rename} ${label}`}
                      placeholder={m.rename}
                      maxLength={80}
                      value={names.get(stateKey) ?? ''}
                      onChange={(event) =>
                        setNames(
                          new Map(names).set(
                            stateKey,
                            sanitizeControlChars(event.target.value),
                          ),
                        )
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={`${pin ? m.unpin : m.pin} ${label}`}
                      onClick={() =>
                        setPinned(
                          new Set(
                            pin
                              ? [...pinned].filter((key) => key !== stateKey)
                              : [...pinned, stateKey],
                          ),
                        )
                      }
                    >
                      {pin ? m.unpin : m.pin}
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  aria-label={`${m.jump} ${label}`}
                  onClick={() => onJump(id)}
                >
                  {m.jump}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {!history && a && b && (
        <ResultComparison
          key={JSON.stringify([a.id, b.id])}
          left={a}
          right={b}
        />
      )}
    </section>
  );
}
