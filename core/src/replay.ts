/**
 * What a replay request may change about the task it re-runs. An absent key keeps the source's value.
 * The board stores the object as `job.replay_overrides`; `driver/` and `cli/` copy this shape, never import it.
 */
export interface ReplayOverrides {
    executor?: string | undefined;
    model?: string | undefined;
    prompt?: string | undefined;
    skills?: readonly string[] | undefined;
}
