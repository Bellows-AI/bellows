import { FINAL_ANSWER_LIMIT, SUMMARY_LIMIT } from './job-limits.js';

/** A summary or answer field that is present but not text. */
export function badSummaryField(summary: unknown): boolean {
    return summary !== undefined && summary !== null && typeof summary !== 'string';
}

// Empty is none, the same contract the store and the docs state: null is unmeasured,
// never an empty string. Bounded by codepoint, so the cap never splits a surrogate pair.
export const summaryValue = (summary: unknown): string | null =>
    typeof summary === 'string' && summary.trim() ? [...summary.trim()].slice(0, SUMMARY_LIMIT).join('') : null;

// PostgreSQL text refuses NUL, so it is dropped rather than failing the verdict's transaction.
const answerValue = (answer: unknown): string | null => {
    const text = typeof answer === 'string' ? answer.replaceAll('\u0000', '').trim() : '';
    return text === '' ? null : [...text].slice(0, FINAL_ANSWER_LIMIT).join('');
};

/** The parsed verdict's answer: the key is there only when there is text, so a verdict without one keeps its shape. */
export const answerFieldOf = (answer: unknown): { answer?: string } => {
    const text = answerValue(answer);
    return text === null ? {} : { answer: text };
};
