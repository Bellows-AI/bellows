import { createArtifactStore } from '../../artifacts/artifact-store.js';
import type { OrgObjectContext } from './context.js';

/** The org's artifact index over the process's object store, or undefined when none was configured. */
export const artifactStores = ({ sql, orgId, ready, config, backend }: OrgObjectContext) =>
    backend
        ? createArtifactStore({
              sql,
              orgId,
              ready,
              objects: backend.objects,
              prefix: backend.prefix,
              orgQuotaBytes: config.artifacts.orgQuotaBytes,
              planDefaults: config.planDefaults,
          })
        : undefined;
