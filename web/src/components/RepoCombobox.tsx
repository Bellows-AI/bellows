import { useState } from 'react';
import { useRepoSearch } from '../api/useRepoSearch.js';
import { type SearchNote, type SearchRow, SearchSelect, type SearchVariant } from './SearchSelect.js';

/** An action row's value; it runs and is never a repository the picker commits. */
const RETRY = '\u0000retry';
const PLACEHOLDER = 'Select a repository';

const fmt = (n: number): string => n.toLocaleString('en-US');

/** How much of the list is loaded, so a partial list never reads as the whole of it. */
export function repoCountNote(loaded: number, total: number, matched: number, query: string): string {
    return query === '' ? `Showing ${fmt(loaded)} of ${fmt(total)}` : `${fmt(loaded)} of ${fmt(matched)} matches`;
}

function useRepoRows(query: string, open: boolean, isLocked: ((name: string) => boolean) | undefined) {
    const list = useRepoSearch(query, open);
    const options: SearchRow[] = list.repos.map(({ owner, name }) => {
        const value = `${owner}/${name}`;
        return { value, prefix: `${owner}/`, label: name, ...(isLocked?.(value) === true ? { disabled: true } : {}) };
    });
    const notes: SearchNote[] = [];
    if (list.loadingMore) notes.push({ key: 'more', text: 'Loading more…', tone: 'status' });
    if (list.total !== null && list.matched !== null && list.repos.length > 0) {
        notes.push({
            key: 'count',
            text: repoCountNote(list.repos.length, list.total, list.matched, query),
            tone: 'status',
        });
    }
    if (list.error !== null) notes.push({ key: 'error', text: list.error, tone: 'alert' });
    const after: SearchRow[] =
        list.error === null ? [] : [{ value: RETRY, label: 'Retry', action: list.retry, highlight: false }];
    const emptyText =
        list.status === 'loading'
            ? 'Loading repositories…'
            : list.status === 'error'
              ? 'Repositories could not be loaded'
              : 'No repositories match';
    const canLoad = list.status === 'ready' && list.hasMore && !list.loadingMore && list.error === null;
    return { options, after, notes, emptyText, onEndReached: canLoad ? list.loadMore : undefined };
}

/**
 * The repository chip: board-side search over the tracked list, the next page on reaching the end. Pick-only;
 * `allLabel` adds a leading '' row (a filter's "every repository"), `isLocked` disables rows (a capped list).
 */
export function RepoCombobox({
    value,
    onChange,
    field = 'Repository',
    variant,
    allLabel,
    none,
    disabled,
    isLocked,
    help,
    placeholder = PLACEHOLDER,
}: {
    value: string;
    onChange: (repo: string) => void;
    field?: string;
    variant?: SearchVariant;
    allLabel?: string;
    /** A leading row beside `allLabel`'s: a choice that is no repository at all (the composer's No repository). */
    none?: { value: string; label: string };
    disabled?: boolean;
    isLocked?: (name: string) => boolean;
    help?: string;
    placeholder?: string;
}) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const typed = query.trim();
    const rows = useRepoRows(typed, open, isLocked);
    const empty = allLabel ?? placeholder;
    // exactOptionalPropertyTypes: an unset prop is left off, never passed as undefined.
    const beforeRows = [
        ...(allLabel === undefined ? [] : [{ value: '', label: allLabel, highlight: false }]),
        ...(none === undefined ? [] : [{ value: none.value, label: none.label, highlight: false }]),
    ];
    const isNone = none !== undefined && value === none.value;
    const optional = {
        ...(beforeRows.length === 0 ? {} : { before: (q: string) => (q.trim() === '' ? beforeRows : []) }),
        ...(disabled === undefined ? {} : { disabled }),
        ...(rows.onEndReached === undefined ? {} : { onEndReached: rows.onEndReached }),
    };
    return (
        <SearchSelect
            field={field}
            icon="repo"
            valueLabel={isNone ? none.label : value === '' ? empty : value.slice(value.lastIndexOf('/') + 1)}
            fullLabel={isNone ? none.label : value === '' ? empty : value}
            value={value}
            options={rows.options}
            after={rows.after}
            notes={rows.notes}
            emptyText={rows.emptyText}
            filter={false}
            help={help}
            variant={variant ?? 'chip'}
            onChange={onChange}
            onOpenChange={setOpen}
            onQueryChange={setQuery}
            {...optional}
        />
    );
}
