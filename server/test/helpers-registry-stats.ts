import { staticRepoSource } from '../src/github/repo-source.js';
import { createStatsService } from '../src/stats-service.js';
import { testConfig } from './helpers-config.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/**
 * `staticRegistry` with the stats service a route reads wired in: an empty repo list, the fixture telemetry stub and a
 * service over both, unless the parts name their own.
 */
export function statsRegistry(parts: NonNullable<Parameters<typeof staticRegistry>[0]> = {}) {
    const config = parts.config ?? testConfig();
    const telemetry = parts.telemetry ?? stubTelemetryClient();
    const repos = parts.repos ?? staticRepoSource([]);
    return staticRegistry({
        ...parts,
        config,
        repos,
        telemetry,
        service: parts.service ?? createStatsService({ config, repos, telemetry }),
    });
}
