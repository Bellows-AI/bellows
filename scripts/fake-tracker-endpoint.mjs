#!/usr/bin/env node
/**
 * A stand-in for Jira Cloud and Linear on one loopback port, for the `question-round-trip` lane's gateway case
 * (scripts/lanes/jobs/question-round-trip.sh). Each provider accepts only its own bearer token. `GET /calls`, with no
 * authentication, lists every request seen as `{ provider, method, path, op, authorization }`.
 * Run directly: `node scripts/fake-tracker-endpoint.mjs --port N --jira-token T --linear-token T` prints the port.
 */
import { createServer } from 'node:http';

const JIRA_PREFIX = '/ex/jira/lane-cloud/rest/api/3';
const ISSUE = ['LANE', 1].join('-');

const issueOf = () => ({
    id: `issue-${ISSUE}`,
    identifier: ISSUE,
    title: 'Lane Linear subject',
    url: `https://linear.example/${ISSUE}`,
    description: null,
    state: { name: 'Todo', type: 'unstarted' },
    assignee: null,
    team: { key: 'LANE', name: 'Lane' },
    project: null,
    labels: { nodes: [] },
});

const readBody = (request) =>
    new Promise((resolve) => {
        let text = '';
        request.on('data', (chunk) => {
            text += chunk;
        });
        request.on('end', () => resolve(text));
    });

export async function startTracker({ jiraToken, linearToken, port = 0 }) {
    const calls = [];
    const jiraComments = [];
    const properties = new Map();
    const linearComments = new Map();
    let nextId = 100;
    const server = createServer(async (request, response) => {
        const send = (status, body) => {
            response.writeHead(status, { 'content-type': 'application/json' });
            response.end(JSON.stringify(body));
        };
        const url = new URL(request.url ?? '/', 'http://x');
        if (request.method === 'GET' && url.pathname === '/calls') return send(200, { calls });
        const raw = await readBody(request);
        const authorization = String(request.headers.authorization ?? '');
        const provider = url.pathname.startsWith('/ex/jira/') ? 'jira' : 'linear';
        const json = raw === '' ? {} : JSON.parse(raw);
        const op = provider === 'linear' ? (/^(?:query|mutation) (\w+)/.exec(json.query ?? '')?.[1] ?? '?') : '';
        calls.push({ provider, method: request.method, path: `${url.pathname}${url.search}`, op, authorization });
        if (authorization !== `Bearer ${provider === 'jira' ? jiraToken : linearToken}`) {
            return send(401, { message: 'no' });
        }
        if (provider === 'jira') {
            const path = url.pathname;
            if (path === `${JIRA_PREFIX}/myself`) return send(200, { accountId: 'lane-account' });
            if (path === `${JIRA_PREFIX}/issue/${ISSUE}`) return send(200, { key: ISSUE, fields: { summary: 'Lane Jira subject' } });
            if (path === `${JIRA_PREFIX}/issue/${ISSUE}/comment` && request.method === 'POST') {
                const id = String(nextId++);
                jiraComments.push({ id, author: { accountId: 'lane-account' }, created: new Date().toISOString() });
                for (const property of json.properties ?? []) properties.set(`${id}/${property.key}`, property.value);
                return send(201, { id, author: { accountId: 'lane-account' }, created: new Date().toISOString() });
            }
            if (path === `${JIRA_PREFIX}/issue/${ISSUE}/comment`) {
                return send(200, { comments: [...jiraComments].reverse(), startAt: 0, maxResults: 50, total: jiraComments.length });
            }
            const property = /\/comment\/(\d+)\/properties\/([\w-]+)$/.exec(path);
            if (property) {
                const value = properties.get(`${property[1]}/${property[2]}`);
                return value === undefined ? send(404, { message: 'none' }) : send(200, { key: property[2], value });
            }
            return send(404, { message: 'unknown' });
        }
        const variables = json.variables ?? {};
        if (op === 'GetIssue') return send(200, { data: { issue: issueOf() } });
        if (op === 'Viewer') {
            return send(200, { data: { viewer: { id: 'v', name: 'N', email: 'n@example.test', organization: { id: 'o', name: 'W', urlKey: 'w' } } } });
        }
        if (op === 'AddComment') {
            const input = variables.input;
            linearComments.set(input.id, input.issueId);
            return send(200, { data: { commentCreate: { success: true, comment: { id: input.id } } } });
        }
        if (op === 'Comment') {
            const issue = linearComments.get(variables.id);
            return issue === undefined
                ? send(400, { errors: [{ message: 'Entity not found: Comment', extensions: { code: 'INPUT_ERROR' } }] })
                : send(200, { data: { comment: { id: variables.id, issue: { id: 'i', identifier: issue } } } });
        }
        return send(400, { errors: [{ message: 'unknown query' }] });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    return {
        port: server.address().port,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const flag = (name) => process.argv[process.argv.indexOf(`--${name}`) + 1];
    const tracker = await startTracker({
        jiraToken: flag('jira-token'),
        linearToken: flag('linear-token'),
        port: Number(flag('port') ?? 0),
    });
    process.stdout.write(`${tracker.port}\n`);
}
