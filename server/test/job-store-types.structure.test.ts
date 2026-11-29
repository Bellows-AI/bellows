import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const typesPath = new URL('../src/db/jobs/job-store-types.ts', import.meta.url);
const source = ts.createSourceFile(typesPath.pathname, readFileSync(typesPath, 'utf8'), ts.ScriptTarget.Latest, true);

describe('job-store-types.ts', () => {
    it('declares only the composed JobStore', () => {
        const declared = source.statements.filter((s) => !ts.isImportDeclaration(s));
        expect(declared.map((s) => (s as ts.TypeAliasDeclaration).name.text)).toEqual(['JobStore']);
    });

    it('builds JobStore from slice interfaces imported from job-store-* modules', () => {
        const imports = source.statements.filter(ts.isImportDeclaration);
        expect(imports.length).toBeGreaterThan(0);
        for (const i of imports) {
            expect(i.importClause?.isTypeOnly).toBe(true);
            expect((i.moduleSpecifier as ts.StringLiteral).text).toMatch(/^\.\/job-store-[a-z-]+\.js$/);
        }
    });
});
