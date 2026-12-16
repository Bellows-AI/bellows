/** The base domains of the hosts the credential gateway fronts: model providers, GitHub, Atlassian and Linear. */
export const UPSTREAM_HOSTS = [
    'anthropic.com',
    'openai.com',
    'openrouter.ai',
    'github.com',
    'githubusercontent.com',
    'atlassian.com',
    'atlassian.net',
    'linear.app',
] as const;

const PATTERNS = UPSTREAM_HOSTS.map(
    (host) =>
        [host, new RegExp(`(?<![a-z0-9.-])(?:[a-z0-9-]+\\.)*${host.replace(/\./g, '\\.')}(?![a-z0-9-])`, 'i')] as const
);

/** The upstream base domains a text names, as a host, a subdomain of one or the host of an ssh remote. */
export function upstreamHostsIn(text: string): string[] {
    return PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([host]) => host);
}
