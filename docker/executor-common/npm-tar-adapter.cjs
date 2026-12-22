'use strict';
/*
 * The tar 7 stream API npm calls, on top of tar 8, whose commands return promises and web streams.
 *
 * npm 11 and 12 bundle tar 7.5.22; the fixes for its archive-reading advisories exist only in tar 8, which npm
 * cannot call. patch-npm-deps.sh installs this file as npm's `tar`, with the real tar 8 in its own node_modules.
 * It covers the calls npm, pacote, libnpmdiff and node-gyp make, and refuses the rest. Every check on what an archive
 * may write stays tar 8's: this file only moves bytes. Delete it once npm bundles tar 8.
 */
const { PassThrough, Readable, Writable } = require('node:stream');
const tar = require('tar');

const refuse = (what) => {
    throw new TypeError(`npm-tar-adapter: ${what} is not supported`);
};

/** `x`: a promise with `file`; else a writable that emits `end` once every entry is on disk. */
function extract(options = {}, files = undefined) {
    if (options.sync) refuse('a sync extract');
    if (options.file) return tar.extract(options, files);
    const input = new PassThrough();
    // The reader destroys its source when it stops early; the outcome is the extraction's, never this stream's.
    input.on('error', () => {});
    const sink = new Writable({
        write(chunk, _encoding, done) {
            // The archive ended before its input did: the rest is dropped, so the writer never blocks on it.
            if (input.destroyed || input.write(chunk)) return done();
            const go = () => {
                input.off('drain', go);
                input.off('close', go);
                done();
            };
            input.once('drain', go);
            input.once('close', go);
        },
        final(done) {
            input.end();
            work.then(() => {
                done();
                sink.emit('end');
            }, done);
        },
        destroy(error, done) {
            input.destroy(error ?? undefined);
            done(error);
        },
    });
    const work = tar.extract({ ...options, input: Readable.toWeb(input) }, files);
    work.then(
        () => input.destroy(),
        (error) => sink.destroy(error)
    );
    return sink;
}

/** `t`: every entry is reported before `end()` returns, which npm's callers rely on. */
function list(options = {}) {
    if (options.sync || options.file) refuse('a sync or file list');
    const chunks = [];
    const sink = new Writable({
        write(chunk, _encoding, done) {
            chunks.push(chunk);
            done();
        },
    });
    const end = sink.end.bind(sink);
    sink.end = (chunk) => {
        if (chunk) chunks.push(Buffer.from(chunk));
        try {
            for (const entry of tar.entriesSync(Buffer.concat(chunks))) {
                // Read while the entry is current: tar 8 drops a body once the next entry starts.
                entry.concat = () => Promise.resolve(Buffer.from(entry.bytes()));
                if (options.filter && !options.filter(entry.path, entry)) continue;
                (options.onentry ?? options.onReadEntry)?.(entry);
            }
        } catch (error) {
            return sink.destroy(error);
        }
        return end();
    };
    return sink;
}

/** `c`: a readable that can also be read whole. */
function create(options = {}, files = []) {
    if (options.sync || options.file) refuse('a sync or file create');
    const stream = Readable.fromWeb(tar.create(options, files));
    stream.concat = async () => Buffer.concat(await stream.toArray());
    return stream;
}

module.exports = { c: create, create, t: list, list, x: extract, extract };
