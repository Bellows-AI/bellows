// The import edges of one TypeScript file, shared by `scripts/import-graph.mjs` and
// `scripts/test-changed.mjs`. Walks the whole AST, not only top-level statements: a dynamic
// `import('./x.js')` inside a function or a `vi.mock` factory is a value edge too.
import { posix } from 'node:path';
import ts from 'typescript';

/** `server` and `web` load `@factory-ai/core/<entry>` from `core/dist`; each entry is a file in `core/src/entries`. */
export const CORE_PACKAGE = '@factory-ai/core/contract';
const CORE_ENTRIES = 'core/src/entries/';

/** The source file a `@factory-ai/core/<entry>` specifier resolves to, or undefined for any other specifier. */
export const coreEntryOf = (specifier) =>
    specifier.startsWith(`${CORE_PACKAGE}/`) ? `${CORE_ENTRIES}${specifier.slice(CORE_PACKAGE.length + 1)}.ts` : undefined;

export const isCoreEntry = (file) => file.startsWith(CORE_ENTRIES);

// `import type`, or `import { type A, type B }`: stripped before a test runs, so no runtime coupling.
// The rule of `server/test/import-boundaries.test.ts`.
const allTypeNames = (named) =>
    named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((el) => el.isTypeOnly);

// `runtime`: what `verbatimModuleSyntax` really erases. `import { type A }` still compiles to `import {} from`, so the
// module runs; only `import type` / `export type` is gone.
const typeOnlyImport = (clause, runtime) =>
    clause !== undefined &&
    (clause.isTypeOnly || (!runtime && clause.name === undefined && allTypeNames(clause.namedBindings)));

const typeOnlyExport = (node, runtime) =>
    node.isTypeOnly ||
    (!runtime &&
        node.exportClause !== undefined &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly));

const literalText = (node) => (node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined);

/**
 * `[{ specifier, typeOnly }]` for every static import or export-from, every `import('…')` call (a value
 * edge) and every `import('…')` type node (`typeof import('…')`, `import('…').T`: a type-only edge). With
 * `{ runtime: true }`, an import or export of only inline `type` names is a value edge: the module still loads.
 */
export function importEdges(path, text, { runtime = false } = {}) {
    const kind = /\.tsx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
    const edges = [];
    const add = (specifier, typeOnly) => {
        if (specifier !== undefined) edges.push({ specifier, typeOnly });
    };
    const visit = (node) => {
        if (ts.isImportDeclaration(node)) add(literalText(node.moduleSpecifier), typeOnlyImport(node.importClause, runtime));
        else if (ts.isExportDeclaration(node)) add(literalText(node.moduleSpecifier), typeOnlyExport(node, runtime));
        else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            add(literalText(node.arguments[0]), false);
        } else if (ts.isImportTypeNode(node)) {
            add(ts.isLiteralTypeNode(node.argument) ? literalText(node.argument.literal) : undefined, true);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return edges;
}

/** The files a relative `specifier` written in `file` can mean, in the order the resolver tries them. */
export function relativeCandidates(file, specifier) {
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    const target = posix.normalize(posix.join(dir, specifier.replace(/\.[cm]?jsx?$/, '')));
    return [`${target}.ts`, `${target}.tsx`, `${target}/index.ts`];
}
