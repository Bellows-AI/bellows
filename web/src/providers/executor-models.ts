import { useEffect, useState } from 'react';
import { listOrgExecutorConfigs } from '../api/orgExecutors.js';
import { listExecutorConfigs, type WorkspacePayload } from '../api/useWorkspace.js';
import type { ModelsById } from './provider-groups.js';

/** The `model` a configuration names; null for none or a non-text one. */
export const modelOf = (config: object): string | null => {
    const { model } = config as { model?: unknown };
    return typeof model === 'string' && model !== '' ? model : null;
};

/**
 * The models of the executors the member may read, by id: their own rows, and the organization's as an admin (a member
 * cannot read an organization profile's configuration). A failed read leaves its rows out — an unknown model, never a
 * wrong one — and the next workspace read tries again.
 */
export function useExecutorModels(workspace: WorkspacePayload | null, admin: boolean): ModelsById {
    const [models, setModels] = useState<ModelsById>(new Map());
    useEffect(() => {
        if (workspace === null) return;
        let current = true;
        void Promise.all([listExecutorConfigs(), admin ? listOrgExecutorConfigs() : null]).then(([personal, org]) => {
            if (!current) return;
            const next = new Map<string, string | null>();
            for (const read of [personal, org]) {
                if (read?.ok) for (const row of read.executors) next.set(row.id, modelOf(row.config));
            }
            setModels(next);
        });
        return () => {
            current = false;
        };
    }, [workspace, admin]);
    return models;
}
