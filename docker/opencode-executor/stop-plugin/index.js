// OpenCode's step boundary for a cooperative Stop. Baked as a plugin: when the stop
// marker the mailbox agent (ctl-agent.cjs) writes exists, it aborts the session at the end of a model step (the
// step-finish part) or after a tool call, so no further model request is made. Reads only the
// marker — never the control credential. Aborting is the chosen mechanism because throwing from
// `tool.execute.before` shows the model a tool error and it keeps going. Fails open: any error
// leaves the run going, and the driver's grace kill is the backstop.
//
// It also explains a write on a read-only mount (read-only-note.cjs), which OpenCode reports without a reason: a file tool
// is refused before it runs, with that text as its error; a shell command gets it after its own output.
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const DEFAULT_MARKER = '/tmp/factory-stop';
const STEP_FINISH = 'step-finish';
const PART_UPDATED = 'message.part.updated';
const FILE_TOOLS = ['write', 'edit', 'apply_patch'];

const loadNotes = () => {
    try {
        return createRequire(import.meta.url)(process.env.FACTORY_READ_ONLY_NOTE || '/usr/local/bin/read-only-note.cjs');
    } catch (e) {
        console.error(`factory-stop: no read-only notes: ${e?.message ?? e}`);
        return null;
    }
};

export const FactoryStopPlugin = async ({ client }) => {
    const aborted = new Set();
    const notes = loadNotes();
    const stopIfRequested = async (sessionID) => {
        if (!sessionID || aborted.has(sessionID)) return;
        const marker = process.env.FACTORY_STOP_MARKER || DEFAULT_MARKER;
        if (!existsSync(marker)) return;
        aborted.add(sessionID);
        try {
            await client.session.abort({ path: { id: sessionID } });
            // The entrypoint's proof that opencode's `Error: Aborted` exit was this Stop, not a
            // failure: it reports such a run as exit 0. Written only once the abort succeeded.
            try {
                writeFileSync(`${marker}.aborted`, `${sessionID}\n`);
            } catch (e) {
                console.error(`factory-stop: could not record the abort: ${e?.message ?? e}`);
            }
        } catch (e) {
            // Said once on stderr: a wrong SDK call shape would otherwise silently leave every
            // Stop to the driver's grace kill.
            console.error(`factory-stop: could not abort session ${sessionID}: ${e?.message ?? e}`);
            aborted.delete(sessionID);
        }
    };
    return {
        event: async ({ event }) => {
            const part = event?.type === PART_UPDATED ? event.properties?.part : null;
            if (part?.type === STEP_FINISH) await stopIfRequested(part.sessionID);
        },
        'tool.execute.before': async (input, output) => {
            const note = notes && FILE_TOOLS.includes(input?.tool) ? notes.noteForFiles(output?.args) : null;
            if (note) throw new Error(note);
        },
        'tool.execute.after': async (input, output) => {
            if (notes && input?.tool === 'bash' && notes.READ_ONLY_TEXT.test(String(output?.output ?? ''))) {
                output.output = `${output.output}\n\n${notes.readOnlyNote()}`;
            }
            await stopIfRequested(input?.sessionID);
        },
    };
};

export default FactoryStopPlugin;
