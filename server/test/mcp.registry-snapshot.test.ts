import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOLS } from '../src/mcp/registry.js';

/**
 * The registry as a client sees it: every tool's name, scope, annotation hints and a hash of its input and output
 * JSON Schema. Changing, adding or removing a tool changes this table, so the change has to be made on purpose, in
 * the same diff. Descriptions (the tool's and every parameter's) are deliberately not part of it: wording is tuned without moving the
 * contract. To update, run this file, copy the printed rows over `EXPECTED`, and review each moved row.
 */

const HASH_CHARS = 12;

const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .filter(([key, inner]) => !(key === 'description' && typeof inner === 'string'))
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, inner]) => [key, canonical(inner)])
        );
    }
    return value;
};

const hashOf = (schema: z.ZodObject): string =>
    createHash('sha256')
        .update(JSON.stringify(canonical(z.toJSONSchema(schema))))
        .digest('hex')
        .slice(0, HASH_CHARS);

const hint = (value: boolean | undefined): string => (value === undefined ? '-' : value ? 'T' : 'F');

/** `name | scope | readOnly destructive idempotent openWorld | input hash | output hash` */
const rows = (): string[] =>
    TOOLS.map((tool) => {
        const a = tool.annotations;
        const hints = [a.readOnlyHint, a.destructiveHint, a.idempotentHint, a.openWorldHint].map(hint).join('');
        return `${tool.name} | ${tool.scope} | ${hints} | ${hashOf(tool.input)} | ${hashOf(tool.output)}`;
    });

const EXPECTED: string[] = [
    'answer_question | factory:write | FFFF | 88681098d683 | 16603f19b2ae',
    'archive_task | factory:write | FTTF | 8d0cb9539b48 | f7b3d9825b3e',
    'await_children | factory:write | FFFF | 1dc56a6d48d0 | a0745d4a3e04',
    'create_attachment_upload | factory:write | FFFF | 8f5a783aa090 | fff71c9bde4b',
    'create_task | factory:write | FFFF | fc4365c24e8b | abb974b04ddc',
    'edit_task | factory:write | FFFF | 168c15bf3a98 | b7cd8656b730',
    'follow_up_task | factory:write | FFFF | f6c03c958b54 | 2ebd99310448',
    'get_agent_invocation | factory:read | TFTF | 00af030a1ec7 | 7747a13d1cba',
    'get_task | factory:read | TFTF | 2fdf7e6a8ae9 | 7310e44131bd',
    'get_task_result | factory:read | TFTF | 2fdf7e6a8ae9 | b6b68e69eb48',
    'investigate_job | factory:read | TFTF | 8d0cb9539b48 | 868bd3d9317f',
    'invoke_agent | factory:write | FFFF | e667fc4d7bb9 | aebc99fcde98',
    'job_activity | factory:read | TFTF | 8d0cb9539b48 | 75e92f2ea840',
    'list_agents | factory:read | TFTF | 95ab2351a7f7 | 8501fd31f803',
    'list_available_integrations | factory:read | TFTF | 7a317ebd6090 | 9c2e193f010d',
    'list_connections | factory:read | TFTF | 71fc596a20f2 | 8453cda99599',
    'list_executors | factory:read | TFTF | 71fc596a20f2 | 6bc9ba00fa0b',
    'list_job_streams | factory:read | TFTF | 257f7ca675cd | 58c30158b2e8',
    'list_jobs | factory:read | TFTF | 267bfc48d597 | ef7466c1e337',
    'list_questions | factory:read | TFTF | 8d0cb9539b48 | 1a85b6c36a12',
    'list_repos | factory:read | TFTF | 95ab2351a7f7 | b128f3f3b1cd',
    'list_skills | factory:read | TFTF | d3e0132a38ab | 9e46eb968431',
    'list_subagents | factory:read | TFTF | cb9a751aa7ef | 3acc999ef717',
    'list_tasks | factory:read | TFTF | 6caafd80cced | dff57c68b9b0',
    'mark_task_done | factory:write | FFFF | 8d0cb9539b48 | 442cebec6897',
    'preflight_task | factory:read | TFTF | ba132642f57c | a869faf709e9',
    'publish_artifact | factory:write | FFFF | f6e2c2fca8ec | dcad1756a5b2',
    'publish_pull_request | factory:write | FFFF | 936e562a6ee3 | dcfd40b9186f',
    'read_artifact | factory:read | TFTF | 0bc142418384 | ce09eaf4875a',
    'read_job_log | factory:read | TFTF | 00a2dd52cc96 | 5f0391c1a14d',
    'read_result | factory:read | TFTF | e7f0beec6ba2 | e21d54f6adb5',
    'reopen_task | factory:write | FFTF | 8d0cb9539b48 | 8a4d3e663f7b',
    'retry_task | factory:write | FFFF | 178f76e58a2f | 2ebd99310448',
    'start_subtask | factory:write | FFFF | 9c8b1964cb93 | abb974b04ddc',
    'stop_task | factory:write | FTFF | 8d0cb9539b48 | fe46880c0bac',
    'submit_result | factory:write | FFFF | 81809796011f | e2d97a5fc2f2',
    'unarchive_task | factory:write | FFFF | 8d0cb9539b48 | f7b3d9825b3e',
    'wait_task | factory:read | TFTF | 792f36ca076a | a0770cd2dbb2',
    'whoami | factory:read | TFTF | 71fc596a20f2 | ca0dcfcb18f0',
];

describe('the tool registry snapshot', () => {
    it('matches the reviewed table, row for row', () => {
        const actual = rows();
        expect(actual, `the registry moved; rows are now:\n${actual.join('\n')}`).toEqual(EXPECTED);
    });
});
