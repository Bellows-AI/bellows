/** The object store (or its answer) could not be confirmed; the row stays as it was. */
export class AttachmentUnavailableError extends Error {
    constructor(what: string, cause?: unknown) {
        super(`attachment storage unavailable: ${what}`, { cause });
        this.name = 'AttachmentUnavailableError';
    }
}
