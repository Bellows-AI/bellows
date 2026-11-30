import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SetupActions } from '../src/onboarding/SetupActions.js';

const noop = () => {};

/** The text of the visually-hidden span the primary's aria-describedby names, or null. */
const describedText = (html: string): string | null => {
    const button = html.match(/<button[^>]*class="primary"[^>]*>/)?.[0] ?? '';
    const id = button.match(/aria-describedby="([^"]+)"/)?.[1];
    if (!id) return null;
    return html.match(new RegExp(`<span class="visually-hidden" id="${id}">(.*?)</span>`))?.[1] ?? null;
};

describe('SetupActions', () => {
    it('keeps the reason as the primary’s hidden description, not a visible line', () => {
        const html = renderToStaticMarkup(
            <SetupActions
                primary="Save and continue"
                reason="Paste a key to continue."
                busy={false}
                error={null}
                onPrimary={noop}
            />
        );
        expect(html).toContain('<div class="setup-actions action-row"><button type="button" class="primary"');
        const primary = html.match(/<button[^>]*class="primary"[^>]*>/)?.[0] ?? '';
        expect(primary).toContain('aria-disabled="true"');
        expect(describedText(html)).toBe('Paste a key to continue.');
        expect(html).not.toContain('model-primary');
        expect(html).not.toContain('model-save-why');
    });

    it('describes a ready primary with the ready text, hidden', () => {
        const html = renderToStaticMarkup(
            <SetupActions
                primary="Save and continue"
                reason={null}
                ready="Creates the connection."
                busy={false}
                error={null}
                onPrimary={noop}
            />
        );
        const primary = html.match(/<button[^>]*class="primary"[^>]*>/)?.[0] ?? '';
        expect(primary).not.toContain('aria-disabled');
        expect(describedText(html)).toBe('Creates the connection.');
    });

    it('renders no hidden description for a primary that never waits', () => {
        const html = renderToStaticMarkup(
            <SetupActions primary="Save and continue" busy={false} error={null} onPrimary={noop} />
        );
        const primary = html.match(/<button[^>]*class="primary"[^>]*>/)?.[0] ?? '';
        expect(primary).not.toContain('aria-describedby');
        expect(html).not.toContain('visually-hidden');
    });
});
