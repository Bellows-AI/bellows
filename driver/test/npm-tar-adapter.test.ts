/**
 * npm's `tar` in the runner images: `docker/executor-common/npm-tar-adapter.cjs`, the tar 7 stream API on tar 8. Each case
 * calls it the way npm, pacote, libnpmdiff or node-gyp does. The hostile archives are written byte by byte, since tar 8
 * refuses to create them.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface Entry {
    path: string;
    type: string;
    mode: number;
    size: number;
    concat: () => Promise<Buffer>;
}
interface Adapter {
    x: (options: object) => Writable & Promise<void>;
    t: (options: object) => Writable;
    c: (options: object, files: string[]) => Readable & { concat: () => Promise<Buffer> };
}
const adapter = createRequire(import.meta.url)('../../docker/executor-common/npm-tar-adapter.cjs') as Adapter;

const BLOCK = 512;
/** One ustar entry; `type` is '0' a file, '2' a symlink, '5' a directory. */
const entry = (path: string, body = '', { type = '0', link = '', mode = 0o644 } = {}): Buffer => {
    const header = Buffer.alloc(BLOCK);
    const data = Buffer.from(body);
    header.write(path, 0);
    header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write(type, 156);
    header.write(link, 157);
    header.write('ustar\u000000', 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return Buffer.concat([header, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]);
};
const archive = (...entries: Buffer[]): Buffer => Buffer.concat([...entries, Buffer.alloc(BLOCK * 2)]);

let root: string;
let cwd: string;
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'npm-tar-'));
    cwd = join(root, 'out');
    mkdirSync(cwd);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Extracts as pacote does: piped in, settled by the `end` or `error` event. */
const extract = (bytes: Buffer, options: object = {}, chunk = 1024): Promise<void> =>
    new Promise((resolve, reject) => {
        const sink = adapter.x({ cwd, strip: 1, preserveOwner: false, noChmod: true, ...options });
        sink.on('end', () => resolve());
        sink.on('error', reject);
        const chunks: Buffer[] = [];
        for (let at = 0; at < bytes.length; at += chunk) chunks.push(bytes.subarray(at, at + chunk));
        Readable.from(chunks).pipe(sink);
    });

describe("npm's tar adapter: extract", () => {
    it('has every file on disk when it emits end, gzipped or not', async () => {
        const bytes = archive(entry('package/a.js', 'one'), entry('package/lib/b.js', 'two'));
        await extract(gzipSync(bytes));
        expect(readFileSync(join(cwd, 'a.js'), 'utf8')).toBe('one');
        expect(readFileSync(join(cwd, 'lib/b.js'), 'utf8')).toBe('two');
    });

    it("applies a filter's changes to the entry, which pacote uses for bins and .gitignore", async () => {
        const filter = (_path: string, item: Entry) => {
            if (item.path.endsWith('.gitignore')) item.path = item.path.replace('.gitignore', '.npmignore');
            if (item.path.endsWith('bin.js')) item.mode = 0o755;
            return !item.path.endsWith('skip.js');
        };
        await extract(
            archive(entry('package/bin.js', 'x'), entry('package/.gitignore', 'y'), entry('package/skip.js', 'z')),
            { filter }
        );
        expect(readdirSync(cwd).sort()).toEqual(['.npmignore', 'bin.js']);
        expect(statSync(join(cwd, 'bin.js')).mode & 0o111).not.toBe(0);
    });

    it('carries a body far past the stream buffers', async () => {
        const body = 'x'.repeat(5 * 1024 * 1024);
        await extract(archive(entry('package/big', body)), {}, 64 * 1024);
        expect(statSync(join(cwd, 'big')).size).toBe(body.length);
    });

    it('settles when the archive ends long before its input does', async () => {
        await extract(Buffer.concat([archive(entry('package/a', '1')), Buffer.alloc(4 * 1024 * 1024)]), {}, 16 * 1024);
        expect(readdirSync(cwd)).toEqual(['a']);
    });

    it('works at the end of a pipeline, as node-gyp uses it', async () => {
        await pipeline(
            Readable.from([gzipSync(archive(entry('node/include/node.h', 'h')))]),
            adapter.x({ cwd, strip: 1 })
        );
        expect(readFileSync(join(cwd, 'include/node.h'), 'utf8')).toBe('h');
    });

    it('extracts a file by name, as a promise', async () => {
        writeFileSync(join(root, 'a.tgz'), gzipSync(archive(entry('package/a', '1'))));
        await adapter.x({ file: join(root, 'a.tgz'), cwd, strip: 1 });
        expect(readdirSync(cwd)).toEqual(['a']);
    });

    it('fails on a truncated or corrupt archive instead of hanging or passing', async () => {
        const good = gzipSync(archive(entry('package/a', 'x'.repeat(100_000))));
        await expect(extract(good.subarray(0, good.length - 40))).rejects.toThrow();
        await expect(extract(Buffer.concat([good.subarray(0, 20), Buffer.alloc(200, 7)]))).rejects.toThrow();
    });

    it('fails when its source fails', async () => {
        const source = new Readable({
            read() {
                this.destroy(new Error('the download broke'));
            },
        });
        await expect(pipeline(source, adapter.x({ cwd }))).rejects.toThrow('the download broke');
    });

    it.each([
        ['a parent path', () => [entry('package/../../escaped', 'x')]],
        ['an absolute path', () => [entry(join(root, 'escaped'), 'x')]],
        ['a symlinked directory', () => [entry('link', '', { type: '2', link: '..' }), entry('link/escaped', 'x')]],
    ])('writes nothing outside its directory through %s', async (_name, entries) => {
        // Refused or rewritten to stay inside: either is safe, and tar 8 picks which.
        await extract(archive(...entries()), { strip: 0 }).catch(() => {});
        expect(readdirSync(root)).toEqual(['out']);
    });

    it('drops setuid bits', async () => {
        await extract(archive(entry('package/tool', 'x', { mode: 0o4755 })), { noChmod: false, chmod: true });
        expect(statSync(join(cwd, 'tool')).mode & 0o7000).toBe(0);
    });
});

describe("npm's tar adapter: list and create", () => {
    it('reports every entry before end() returns, as npm pack reads them', () => {
        const seen: [string, number][] = [];
        const stream = adapter.t({ onentry: (item: Entry) => seen.push([item.path, item.size]) });
        stream.end(gzipSync(archive(entry('package/a', '12'), entry('package/b', '3'))));
        expect(seen).toEqual([
            ['package/a', 2],
            ['package/b', 1],
        ]);
    });

    it('lets a filter read each body, as npm diff does', async () => {
        const bodies: Promise<Buffer>[] = [];
        const filter = (_path: string, item: Entry) => {
            if (item.type === 'File') bodies.push(item.concat());
            return true;
        };
        adapter.t({ filter }).end(archive(entry('package/a', 'one'), entry('package/b', 'two')));
        expect((await Promise.all(bodies)).map(String)).toEqual(['one', 'two']);
    });

    it('reports a corrupt archive as an error event', async () => {
        const stream = adapter.t({});
        const failed = new Promise((resolve) => stream.once('error', resolve));
        stream.end(Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.alloc(100, 7)]));
        expect(await failed).toBeInstanceOf(Error);
    });

    it('creates an archive that streams, or reads whole', async () => {
        writeFileSync(join(cwd, 'a'), 'one');
        const options = { cwd, prefix: 'package/', portable: true, gzip: { level: 9 } };
        const whole = await adapter.c(options, ['a']).concat();
        const streamed = Buffer.concat(await adapter.c(options, ['a']).toArray());
        const seen: string[] = [];
        adapter.t({ onentry: (item: Entry) => seen.push(item.path) }).end(whole);
        expect(seen).toEqual(['package/a']);
        expect(streamed.length).toBe(whole.length);
    });

    it('refuses the tar 7 calls it does not cover', () => {
        expect(() => adapter.t({ file: 'a.tgz' })).toThrow('not supported');
        expect(() => adapter.x({ sync: true })).toThrow('not supported');
        expect(() => adapter.c({ file: 'a.tgz' }, [])).toThrow('not supported');
    });
});
