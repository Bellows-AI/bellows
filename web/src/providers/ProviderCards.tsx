import { useState } from 'react';
import { ProviderMark } from '../components/ProviderMark.js';

/** One provider card's copy: the provider's id, its name, its second line, and an optional tag. */
export interface ProviderCard {
    id: string;
    label: string;
    sub: string;
    /** The card's one line under the name; `sub` stays the full sentence. */
    card: string;
    tag?: string;
}

/** The catalog size from which the Provider step offers a search box. */
export const PROVIDER_SEARCH_FROM = 8;

const GROUPS = [
    { title: 'Hosted', holds: (card: ProviderCard) => card.tag === undefined },
    { title: 'Self-hosted', holds: (card: ProviderCard) => card.tag === 'self-hosted' },
] as const;

function ProviderRadio({
    ids,
    provider,
    value,
    onChange,
}: {
    ids: string;
    provider: ProviderCard;
    value: string;
    onChange: (id: string) => void;
}) {
    return (
        <label className="model-provider">
            <span className="model-provider-head">
                <input
                    type="radio"
                    name={`${ids}-provider`}
                    value={provider.id}
                    checked={provider.id === value}
                    onChange={() => onChange(provider.id)}
                />
                <ProviderMark provider={provider.id} decorative />
                {provider.label}
            </span>
            <span className="model-provider-sub">{provider.card}</span>
        </label>
    );
}

/**
 * The provider choice: the cards this deployment offers, grouped under the Hosted and Self-hosted
 * headings, each showing its provider's `card` line. A search box appears from `PROVIDER_SEARCH_FROM`
 * choices on and filters on name, line and tag. The cards are handed in, so every caller (onboarding
 * and the providers page's dialogs) renders the same component over its own catalog.
 */
export function ProviderCards({
    ids,
    choices,
    value,
    onChange,
}: {
    ids: string;
    choices: readonly ProviderCard[];
    value: string;
    onChange: (id: string) => void;
}) {
    const [query, setQuery] = useState('');
    const needle = query.trim().toLowerCase();
    const shown = choices.filter((card) =>
        `${card.label} ${card.card} ${card.tag ?? ''}`.toLowerCase().includes(needle)
    );
    return (
        <div className="picker-field">
            {choices.length >= PROVIDER_SEARCH_FROM ? (
                <input
                    type="search"
                    className="field"
                    aria-label="Search providers"
                    placeholder="Search providers"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                />
            ) : null}
            <div className="model-providers" role="radiogroup" aria-label="Provider">
                {GROUPS.map((group) => {
                    const rows = shown.filter(group.holds);
                    return rows.length === 0 ? null : (
                        <fieldset key={group.title} className="model-provider-group">
                            <legend className="model-provider-group-title">{group.title}</legend>
                            {rows.map((provider) => (
                                <ProviderRadio
                                    key={provider.id}
                                    ids={ids}
                                    provider={provider}
                                    value={value}
                                    onChange={onChange}
                                />
                            ))}
                        </fieldset>
                    );
                })}
                {shown.length === 0 ? <p className="picker-help">No provider matches.</p> : null}
            </div>
        </div>
    );
}
