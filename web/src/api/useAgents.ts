import type { AgentView } from '@factory-ai/core/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAgent, listAgents } from './agents.js';

/** The list as the page knows it. A failed or malformed read is `error`, never an empty list. */
export type AgentList =
    | { status: 'loading' }
    | { status: 'error'; error: string }
    | { status: 'ok'; agents: AgentView[] };

/** The organization's agents, read on mount and again after each write; a re-read keeps the rows until the answer lands. */
export function useAgents() {
    const [list, setList] = useState<AgentList>({ status: 'loading' });
    const alive = useRef(true);
    const reload = useCallback(async () => {
        const result = await listAgents();
        if (!alive.current) return;
        setList(result.ok ? { status: 'ok', agents: result.agents } : { status: 'error', error: result.error });
    }, []);
    useEffect(() => {
        alive.current = true;
        void reload();
        return () => {
            alive.current = false;
        };
    }, [reload]);
    return { list, reload };
}

export type AgentRead =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'error'; error: string }
    | { status: 'ok'; agent: AgentView };

/** One agent by id; `idle` while `id` is undefined (the create form). */
export function useAgent(id: string | undefined): AgentRead {
    const [read, setRead] = useState<AgentRead>(id === undefined ? { status: 'idle' } : { status: 'loading' });
    useEffect(() => {
        if (id === undefined) {
            setRead({ status: 'idle' });
            return;
        }
        let alive = true;
        setRead({ status: 'loading' });
        void getAgent(id).then((result) => {
            if (!alive) return;
            setRead(result.ok ? { status: 'ok', agent: result.agent } : { status: 'error', error: result.error });
        });
        return () => {
            alive = false;
        };
    }, [id]);
    return read;
}
