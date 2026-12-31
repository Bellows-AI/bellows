import { isRecord } from '@factory-ai/core/guards';
import { mutate } from './mutate.js';
import { request } from './request.js';

/**
 * The organization's subagents (`/api/org/subagents`). A read validates every field the page uses and fails whole on a
 * malformed row, so a list is never shorter than the board's.
 */

export interface OrgSubagent {
    id: string;
    name: string;
    enabled: boolean;
    version: number;
    description: string | null;
    model: string | null;
    updatedAt: string;
}

type Read<T> = { ok: true; value: T } | { ok: false; error: string };

const BASE = '/api/org/subagents';
const itemUrl = (id: string) => `${BASE}/${encodeURIComponent(id)}`;
const isText = (value: unknown): value is string | null => value === null || typeof value === 'string';

const isOrgSubagent = (value: unknown): value is OrgSubagent =>
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.enabled === 'boolean' &&
    typeof value.version === 'number' &&
    isText(value.description) &&
    isText(value.model) &&
    typeof value.updatedAt === 'string';

async function read<T>(verb: string, url: string, parse: (body: unknown) => T | null): Promise<Read<T>> {
    const result = await request<unknown>(url, { verb: `Could not ${verb}` });
    if (!result.ok) return { ok: false, error: result.error };
    const value = parse(result.value);
    return value === null ? { ok: false, error: `Could not ${verb}: unexpected response shape.` } : { ok: true, value };
}

export const listOrgSubagents = () =>
    read('load the subagents', BASE, (body) => {
        const rows = isRecord(body) ? body.subagents : null;
        return Array.isArray(rows) && rows.every(isOrgSubagent) ? rows : null;
    });

/** The current file of one, with the version it is, which a save names. */
export const orgSubagentFile = (id: string) =>
    read('load the subagent', `${itemUrl(id)}/versions`, (body) => {
        const newest: unknown = isRecord(body) && Array.isArray(body.versions) ? body.versions[0] : null;
        return isRecord(newest) && typeof newest.version === 'number' && typeof newest.content === 'string'
            ? { version: newest.version, content: newest.content }
            : null;
    });

export const createOrgSubagent = (content: string) =>
    mutate(BASE, { method: 'POST', body: { content }, verb: 'Could not create the subagent' });

export const saveOrgSubagent = (id: string, content: string, baseVersion: number) =>
    mutate(itemUrl(id), { method: 'PUT', body: { content, baseVersion }, verb: 'Could not save the subagent' });

export const enableOrgSubagent = (id: string, enabled: boolean) =>
    mutate(`${itemUrl(id)}/enabled`, { method: 'PUT', body: { enabled }, verb: 'Could not switch the subagent' });

export const deleteOrgSubagent = (id: string) =>
    mutate(itemUrl(id), { method: 'DELETE', verb: 'Could not delete the subagent' });
