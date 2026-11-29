import {
    type CreateJobStoreDeps,
    createJobStoreContext,
    type JobStoreContext,
} from '../src/db/jobs/job-store-context.js';

type SliceFactory = (ctx: JobStoreContext) => object;
type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (arg: infer I) => void ? I : never;

/**
 * One store over one context, with only the slices a suite passes (`claimMethods`, `readMethods`, …). It imports no
 * slice itself, so a suite's reach is the slices it names; a suite that pins the whole store uses `createJobStore`.
 */
export function jobSlices<const F extends readonly SliceFactory[]>(
    deps: CreateJobStoreDeps,
    ...slices: F
): UnionToIntersection<ReturnType<F[number]>> {
    const ctx = createJobStoreContext(deps);
    return Object.assign({}, ...slices.map((slice) => slice(ctx)));
}
