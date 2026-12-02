'use client';
// REQ-UI-022 (ADR-079) — the DOQL screen: read-only SQL over the tenant's data.
// - The views a query can read, each with its columns and ClickHouse types; choosing one puts its name in the editor.
// - The editor runs its SQL (the button, or Ctrl/Cmd+Enter) as the tenant's read-only ClickHouse user; the result
//   shows its rows in a virtualised grid, how long it took and how many rows it read, says when it was cut at the
//   row limit, and downloads as CSV. A query ClickHouse refuses shows ClickHouse's message.
// - Saved queries of the tenant load into the editor; operators save, rename and delete them.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { DOQL, ROLES } from '@openmap/constants';
import { doqlCsv, type DoqlResult, type DoqlValue } from '@openmap/contracts';
import { Card, SectionTitle, Tag, cx, spacing } from '@openmap/ui';
import { useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';
import { Button, TextInput } from '@/components/common/controls';
import { QueryState } from '@/components/common/QueryState';
import { Icon } from '@/components/icons';
import { useCan } from '@/lib/auth';
import { deleteDoqlQuery, doqlKey, doqlQueriesQuery, doqlSchemaQuery, runDoql, saveDoqlQuery, type DoqlSavedQuery } from '@/lib/doql-queries';
import { downloadText } from '@/lib/download';
import { useFormatters, useT } from '@/providers';

const labelClass = 'flex flex-col gap-om-4 text-om-2xs font-semibold uppercase tracking-[0.08em] text-om-muted';
/** One text line plus padding, through the spacing scale so apps/ carries no numeric literal. */
const ROW_HEIGHT = spacing['16'] + spacing['16'];
const OVERSCAN_ROWS = spacing['8'];
/** aria-rowindex is 1-based and the header is the first row. */
const HEADER_ROW = 1;

function cellText(v: DoqlValue): string {
  if (v === null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function ResultGrid({ result }: { result: DoqlResult }): ReactNode {
  const t = useT();
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: result.rows.length, getScrollElement: () => parentRef.current, estimateSize: () => ROW_HEIGHT, overscan: OVERSCAN_ROWS });
  if (result.rows.length === 0) return <p className="text-om-sm text-om-secondary">{t('doql.result.empty')}</p>;
  return (
    <div className="overflow-x-auto">
      <div role="table" aria-label={t('doql.result.title')} aria-rowcount={result.rowCount + 1} className="min-w-full text-om-xs">
        <div role="row" className="grid auto-cols-[minmax(10rem,1fr)] grid-flow-col gap-om-10 border-b border-om-border-glass px-om-12 py-om-8">
          {result.columns.map((c) => (
            <div key={c.name} role="columnheader" title={c.type} className="truncate font-semibold text-om-secondary">
              {c.name}
            </div>
          ))}
        </div>
        <div ref={parentRef} className="relative h-[min(56dvh,36rem)] overflow-y-auto">
          <div role="rowgroup" className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = result.rows[item.index] ?? [];
              return (
                <div
                  key={item.key}
                  role="row"
                  aria-rowindex={item.index + HEADER_ROW + 1}
                  className="absolute inset-x-0 top-0 grid auto-cols-[minmax(10rem,1fr)] grid-flow-col items-center gap-om-10 border-b border-om-border-glass px-om-12 font-mono hover:bg-om-cyan/5"
                  style={{ height: item.size, transform: 'translateY(' + String(item.start) + 'px)' }}
                >
                  {result.columns.map((c, j) => (
                    <div key={c.name} role="cell" className="truncate text-om-primary" title={cellText(row[j] ?? null)}>
                      {row[j] === null ? <span className="text-om-muted">{t('doql.null')}</span> : cellText(row[j] ?? null)}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function Schema({ onPick }: { onPick: (text: string) => void }): ReactNode {
  const t = useT();
  const schema = useQuery(doqlSchemaQuery());
  const [open, setOpen] = useState<string | null>(null);
  if (schema.isPending) return <QueryState status="pending" />;
  if (schema.isError) return <QueryState status="error" onRetry={() => void schema.refetch()} />;
  return (
    <ul className="flex flex-col gap-om-2" aria-label={t('doql.schema.title')}>
      {schema.data.map((v) => (
        <li key={v.name} className="flex flex-col">
          <div className="flex items-center justify-between gap-om-6">
            <button type="button" className="truncate rounded-om-control px-om-6 py-om-4 text-start font-mono text-om-xs text-om-primary hover:bg-om-cyan/8" title={t(('doql.view.' + v.name) as Parameters<typeof t>[0])} onClick={() => { onPick(v.name); }}>
              {v.name}
            </button>
            <button
              type="button"
              aria-expanded={open === v.name}
              aria-label={t('doql.schema.columnsOf', { view: v.name })}
              className="rounded-om-control px-om-6 py-om-4 text-om-2xs text-om-muted hover:bg-om-cyan/8"
              onClick={() => { setOpen(open === v.name ? null : v.name); }}
            >
              <Icon name="chevronDown" className={cx('size-4 transition-transform duration-om-fast', open === v.name ? 'rotate-180' : '')} />
            </button>
          </div>
          {open === v.name ? (
            <ul className="mb-om-6 ms-om-10 flex flex-col gap-om-2 border-s border-om-border-glass ps-om-8" aria-label={t('doql.schema.columnsOf', { view: v.name })}>
              <li className="text-om-2xs text-om-secondary">{t(('doql.view.' + v.name) as Parameters<typeof t>[0])}</li>
              {v.columns.map((c) => (
                <li key={c.name}>
                  <button type="button" className="flex w-full justify-between gap-om-6 rounded-om-control px-om-4 text-start font-mono text-om-2xs hover:bg-om-cyan/8" onClick={() => { onPick(c.name); }}>
                    <span className="text-om-primary">{c.name}</span>
                    <span className="truncate text-om-muted">{c.type}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function DoqlView(): ReactNode {
  const t = useT();
  const format = useFormatters();
  const can = useCan();
  const operator = can(ROLES.operator);
  const queryClient = useQueryClient();
  const editor = useRef<HTMLTextAreaElement>(null);
  const [sql, setSql] = useState<string>(DOQL.starterQuery);
  const [loaded, setLoaded] = useState<DoqlSavedQuery | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const saved = useQuery(doqlQueriesQuery());
  const run = useMutation({ mutationFn: (text: string) => runDoql(text) });
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: [...doqlKey, 'queries'] });
  };
  const save = useMutation({
    mutationFn: () => saveDoqlQuery(loaded?.id ?? null, { name, description, sql }),
    onSuccess: (q) => {
      setLoaded(q);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteDoqlQuery(id),
    onSuccess: (_, id) => {
      if (loaded?.id === id) setLoaded(null);
      refresh();
    },
  });

  const insert = (text: string): void => {
    const el = editor.current;
    const start = el?.selectionStart ?? sql.length;
    const end = el?.selectionEnd ?? sql.length;
    setSql(sql.slice(0, start) + text + sql.slice(end));
    el?.focus();
  };
  const execute = (): void => {
    if (sql.trim() !== '') run.mutate(sql);
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      execute();
    }
  };
  const load = (q: DoqlSavedQuery): void => {
    setLoaded(q);
    setSql(q.sql);
    setName(q.name);
    setDescription(q.description);
  };
  const startNew = (): void => {
    setLoaded(null);
    setName('');
    setDescription('');
  };
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    save.mutate();
  };
  const failure = [save, remove].find((m) => m.isError)?.error;

  return (
    <div className="flex flex-col gap-om-24">
      <SectionTitle as="h1" size="lg" eyebrow={t('app.name')} description={t('doql.subtitle', { rows: format.integer(DOQL.maxRows) })}>
        {t('doql.title')}
      </SectionTitle>
      <div className="grid grid-cols-1 gap-om-16 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-om-16">
          <Card padding="16" className="flex flex-col gap-om-8">
            <h2 className="text-om-xs font-semibold text-om-secondary">{t('doql.schema.title')}</h2>
            <Schema onPick={insert} />
          </Card>
          <Card padding="16" className="flex flex-col gap-om-8">
            <h2 className="text-om-xs font-semibold text-om-secondary">{t('doql.saved.title')}</h2>
            {saved.isPending ? <QueryState status="pending" /> : null}
            {saved.isError ? <QueryState status="error" onRetry={() => void saved.refetch()} /> : null}
            {saved.data?.length === 0 ? <p className="text-om-xs text-om-secondary">{t('doql.saved.empty')}</p> : null}
            {saved.data !== undefined && saved.data.length > 0 ? (
              <ul className="flex flex-col gap-om-2" aria-label={t('doql.saved.title')}>
                {saved.data.map((q) => (
                  <li key={q.id} className="flex items-center gap-om-4">
                    <button
                      type="button"
                      aria-pressed={loaded?.id === q.id}
                      title={q.description}
                      className={cx('min-w-0 flex-1 truncate rounded-om-control px-om-6 py-om-4 text-start text-om-xs hover:bg-om-cyan/8', loaded?.id === q.id ? 'bg-om-cyan/15 text-om-primary' : 'text-om-secondary')}
                      onClick={() => { load(q); }}
                    >
                      {q.name}
                    </button>
                    {operator ? (
                      <Button tone="danger" disabled={remove.isPending} aria-label={t('doql.saved.deleteOf', { name: q.name })} onClick={() => { remove.mutate(q.id); }}>
                        {t('doql.saved.delete')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>
        </div>
        <div className="flex min-w-0 flex-col gap-om-16">
          <Card padding="24" className="flex flex-col gap-om-12">
            <label className={labelClass}>
              {t('doql.editor.label')}
              <textarea
                ref={editor}
                value={sql}
                spellCheck={false}
                dir="ltr"
                rows={DOQL.editorRows}
                maxLength={DOQL.maxSqlLength}
                onChange={(e) => { setSql(e.target.value); }}
                onKeyDown={onKey}
                className="w-full resize-y rounded-om-control border border-om-border-glass bg-om-surface2 px-om-12 py-om-10 font-mono text-om-sm normal-case tracking-normal text-om-primary focus:border-om-cyan focus:outline-none"
              />
            </label>
            <div className="flex flex-wrap items-center gap-om-10">
              <Button disabled={run.isPending || sql.trim() === ''} onClick={execute}>
                {run.isPending ? t('doql.editor.running') : t('doql.editor.run')}
              </Button>
              <span className="text-om-2xs text-om-muted">{t('doql.editor.hint')}</span>
            </div>
            {operator ? (
              <form aria-label={t('doql.saved.form')} onSubmit={submit} className="flex flex-wrap items-end gap-om-10 border-t border-om-border-glass pt-om-12">
                <label className={labelClass}>
                  {t('doql.saved.name')}
                  <TextInput value={name} required maxLength={DOQL.maxNameLength} onChange={(e) => { setName(e.target.value); }} />
                </label>
                <label className={cx(labelClass, 'min-w-0 flex-1')}>
                  {t('doql.saved.description')}
                  <TextInput value={description} maxLength={DOQL.maxDescriptionLength} onChange={(e) => { setDescription(e.target.value); }} />
                </label>
                <Button type="submit" disabled={save.isPending || name.trim() === '' || sql.trim() === ''}>
                  {loaded === null ? t('doql.saved.save') : t('doql.saved.update')}
                </Button>
                {loaded === null ? null : (
                  <Button tone="quiet" onClick={startNew}>
                    {t('doql.saved.new')}
                  </Button>
                )}
              </form>
            ) : null}
            {failure === undefined ? null : (
              <p role="alert" className="text-om-xs text-om-state-down">
                {failure.message}
              </p>
            )}
          </Card>
          <Card padding="24" className="flex flex-col gap-om-12">
            <div className="flex flex-wrap items-center justify-between gap-om-10">
              <h2 className="text-om-sm font-semibold text-om-primary">{t('doql.result.title')}</h2>
              {run.data === undefined ? null : (
                <Button tone="quiet" onClick={() => { downloadText(DOQL.csvFileName, doqlCsv(run.data), DOQL.csvMediaType); }}>
                  {t('doql.result.download')}
                </Button>
              )}
            </div>
            {run.isError ? (
              <p role="alert" className="whitespace-pre-wrap font-mono text-om-xs text-om-state-down">
                {run.error.message}
              </p>
            ) : null}
            {run.data === undefined ? (
              run.isError ? null : <p className="text-om-sm text-om-secondary">{t('doql.result.idle')}</p>
            ) : (
              <>
                <p className="text-om-xs text-om-secondary">
                  {t('doql.result.summary', { rows: format.integer(run.data.rowCount), ms: format.integer(run.data.elapsedMs), read: format.integer(run.data.rowsRead) })}
                  {run.data.truncated ? (
                    <Tag variant="state" state="degraded" className="ms-om-8">
                      {t('doql.result.truncated', { rows: format.integer(DOQL.maxRows) })}
                    </Tag>
                  ) : null}
                </p>
                <ResultGrid result={run.data} />
              </>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
