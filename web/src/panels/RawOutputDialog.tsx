import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import type { Job } from '../api/useJobs.js';
import { plainOutput } from '../run-output.js';
import { OutputWell } from './TaskRun.js';

/** The raw output of every run of the task that has any, oldest first: the log the conversation does not show. */
export function RawOutputDialog({ open, jobs, onClose }: { open: boolean; jobs: Job[]; onClose: () => void }) {
    return (
        <Dialog open={open} onClose={onClose} className="dialog-layer">
            <DialogBackdrop className="dialog-backdrop" />
            <div className="dialog-position">
                <DialogPanel className="dialog task-stats">
                    <div className="task-stats-head">
                        <DialogTitle as="h2">Raw output</DialogTitle>
                        <button type="button" className="chat-resume" onClick={onClose}>
                            Close
                        </button>
                    </div>
                    {jobs.map((job, index) =>
                        job.output === null ? null : (
                            <section key={job.id}>
                                <h3>Run {index + 1}</h3>
                                <OutputWell text={plainOutput(job.output)} label={`Raw output of run ${index + 1}`} />
                            </section>
                        )
                    )}
                </DialogPanel>
            </div>
        </Dialog>
    );
}
