/** The answers a verdict gives to "did the files change" (204). Values only, so no slice reaches the job types by value. */
export const SOURCE_CHANGED_ANSWERS = ['yes', 'no', 'unknown'] as const;
export type SourceChanged = (typeof SOURCE_CHANGED_ANSWERS)[number];
export const isSourceChanged = (value: unknown): value is SourceChanged =>
    SOURCE_CHANGED_ANSWERS.includes(value as SourceChanged);
