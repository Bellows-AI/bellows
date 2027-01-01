import { badSegment } from '../repo-label.js';

const NAME_MAX = 200;

/** The name rules a connection name follows — the same segment rules an executor name does, and no braces: a config names it as `{provider:NAME}`. */
export const badConnectionName = (name: unknown): string | null => {
    if (typeof name !== 'string' || name.length === 0 || name.length > NAME_MAX) {
        return `name must be 1 to ${NAME_MAX} characters`;
    }
    if (/[{}]/.test(name)) return 'name cannot contain { or }';
    return badSegment('name', name);
};
