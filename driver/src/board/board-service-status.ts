/**
 * One declared service of the attempt's `.bellows.yaml`, as the platform reports it right now:
 * the declared name (the DNS name inside the job), the image, and a lowercase state word —
 * docker's container State, or the pod phase under kubernetes. Platform-native on purpose:
 * `restarting` and `pending` carry real, platform-specific meaning the panel renders verbatim.
 */
export interface ServiceStatus {
    name: string;
    image: string;
    state: string;
    /**
     * Why a dead service died, read once when the sampler first sees it dead: the
     * exit code, the platform's word for the ending, its last log lines, and the fix a known
     * signature points at. Absent while the service lives.
     */
    exitCode?: number | null;
    reason?: string | null;
    logTail?: string;
    hint?: string;
}
