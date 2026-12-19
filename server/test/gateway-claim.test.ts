import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The gateway claim as published (docs/gateway.md): the sentence, what it covers, the one exception
 * (environment secrets) and the egress limit, in the site and in docs/. The editor note is pinned here too.
 */
const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string): string => readFileSync(`${repo}${file}`, 'utf8');
const section = (text: string, from: string, to: string): string =>
    text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from) + from.length));

const CLAIM = 'Secrets are injected at the Gateway boundary. Agents get access, never keys.';
const ENV_LIMIT =
    'A secret saved in an environment scope is delivered to the task, and its code and the agent can read it.';
const FORWARD_RULES =
    "The gateway forwards only the headers each route allows, never the request's credentials, cookies or forwarding headers, refuses a path that climbs out of its route even when encoded, and compares hosts by parsed origin.";
const EDITOR_NOTE = "A secret's value reaches the task's code, and the agent can read it.";
/** Wording of the token broker, the helper names and the limits the gateway retired. */
const RETIRED = [
    /credential-broker\.cjs/,
    /github-credential\.cjs/,
    /GitHub access and the credential broker/,
    /memory-only GitHub token/,
    /short-lived GitHub token for one repository, fetched on demand/,
    /its GitHub token lives until GitHub's own expiry/,
    /rides its step request/,
    /mints a short-lived installation token/,
    /credential broker/,
];
const retiredIn = (text: string): string[] => RETIRED.filter((pattern) => pattern.test(text)).map(String);

describe('the gateway claim on the site', () => {
    const security = read('site/self-host/security.mdx');
    const guide = read('site/guides/env-and-secrets.mdx');
    const gateway = section(security, '## The gateway boundary', '## Secrets handling');

    it('carries the claim sentence in the security page gateway section', () => {
        expect(security).toContain('## The gateway boundary');
        expect(gateway).toContain(CLAIM);
    });

    it('names what the claim covers and the env-secret limit in the site', () => {
        for (const name of ['model providers', 'GitHub', 'Jira', 'Linear']) expect(gateway, name).toContain(name);
        expect(gateway).toContain(ENV_LIMIT);
        expect(security.slice(security.indexOf('## Known limits'))).toContain(ENV_LIMIT);
        expect(guide).toContain(ENV_LIMIT);
    });

    it('states the forwarding rules on the security page and the gateway page', () => {
        expect(security).toContain(FORWARD_RULES);
        expect(gateway).toContain(FORWARD_RULES);
    });

    it('keeps the stated egress limit on the security page', () => {
        expect(security).toContain("call the gateway's upstream hosts directly");
    });

    it('pins the env editor note', () => {
        const note = /export const ENV_SECRETS_NOTE = "([^"]+)";/.exec(read('web/src/panels/EnvVarsSection.tsx'));
        expect(note?.[1]).toBe(EDITOR_NOTE);
    });

    it('keeps retired credential wording out of the site', () => {
        expect({ security: retiredIn(security), guide: retiredIn(guide) }).toEqual({ security: [], guide: [] });
    });
});

describe('the credential gateway page on the site', () => {
    const page = read('site/self-host/gateway.mdx');
    const nav = read('site/docs.json');

    it('opens with the claim and is linked from the security page and the navigation', () => {
        expect(page.slice(page.indexOf('---', 3))).toMatch(new RegExp(`^---\\s+${CLAIM.replace(/\./g, '\\.')}`));
        expect(read('site/self-host/security.mdx')).toContain('](/self-host/gateway)');
        expect(nav).toContain('"self-host/gateway"');
    });

    it('states the env-secret, egress and push limits', () => {
        const limits = page.slice(page.indexOf('## Limits'));
        expect(limits).toContain(ENV_LIMIT);
        expect(limits).toContain('reach the upstream hosts directly');
        expect(page).toContain('Protect your default branch');
    });

    it('keeps retired credential wording out of the page', () => {
        expect(retiredIn(page)).toEqual([]);
    });
});

describe('the gateway claim in docs/', () => {
    const names = [
        'gateway',
        'gateway-model',
        'gateway-github',
        'gateway-connections',
        'security',
        'env',
        'connections',
        'kubernetes-limits',
    ];
    const docs = Object.fromEntries(names.map((name) => [name, read(`docs/${name}.md`)])) as Record<string, string>;

    it('opens the gateway and security docs with the claim', () => {
        expect(docs.gateway).toContain(CLAIM);
        expect(docs.security).toContain(CLAIM);
    });

    it('states the env-secret limit in the security and env docs', () => {
        expect(docs.security).toContain(ENV_LIMIT);
        expect(docs.env).toContain(ENV_LIMIT);
    });

    it('keeps the stated egress limit in the kubernetes limits', () => {
        expect(docs['kubernetes-limits']).toContain('dial the gateway upstream hosts directly');
    });

    it('keeps retired credential wording out of the docs', () => {
        const found = Object.fromEntries(Object.entries(docs).map(([name, text]) => [name, retiredIn(text)]));
        expect(found).toEqual(Object.fromEntries(names.map((name) => [name, []])));
    });
});
