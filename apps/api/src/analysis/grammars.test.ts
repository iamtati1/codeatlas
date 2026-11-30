
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import {
    Language,
    LANGUAGE_VERSION,
    MIN_COMPATIBLE_VERSION,
    Parser,
} from 'web-tree-sitter';
import {
    GRAMMAR_FILES,
    GRAMMAR_LOCK_FILE,
    getGrammarPath,
} from './grammars.js';
import type { LanguageId } from './types.js';

interface GrammarLockEntry {
    file: string;
    package: string;
    version: string;
    sha256: string;
}

interface GrammarLock {
    runtime: { package: string; version: string };
    grammars: Record<LanguageId, GrammarLockEntry>;
}

const SAMPLES: Record<LanguageId, string> = {
    javascript: 'export function add(a, b) { return a + b; }\nconst el = <div className="x">{add(1, 2)}</div>;\n',
    typescript: 'export interface Point { x: number }\nexport function len(p: Point): number { return p.x; }\n',
    tsx: 'export function App(props: { name: string }) { return <main>{props.name}</main>; }\n',
};

const LANGUAGE_IDS = Object.keys(GRAMMAR_FILES) as LanguageId[];

let lock: GrammarLock;

describe('grammar compatibility', () => {
    beforeAll(async () => {
        await Parser.init();
        lock = JSON.parse(
            await readFile(getGrammarPath(GRAMMAR_LOCK_FILE), 'utf8')
        ) as GrammarLock;
    });

    it('pins the installed runtime version', async () => {
        const runtimePackage = JSON.parse(
            await readFile(
                new URL(
                    '../../../../node_modules/web-tree-sitter/package.json',
                    import.meta.url
                ),
                'utf8'
            )
        ) as { version: string };

        expect(runtimePackage.version).toBe(lock.runtime.version);
    });

    it.each(LANGUAGE_IDS)(
        '%s grammar matches its recorded SHA-256',
        async (languageId) => {
            const entry = lock.grammars[languageId];
            expect(entry.file).toBe(GRAMMAR_FILES[languageId]);

            const bytes = await readFile(getGrammarPath(entry.file));
            const digest = createHash('sha256').update(bytes).digest('hex');

            expect(digest).toBe(entry.sha256);
        }
    );

    it.each(LANGUAGE_IDS)(
        '%s grammar loads with a compatible ABI and parses cleanly',
        async (languageId) => {
            const language = await Language.load(
                getGrammarPath(GRAMMAR_FILES[languageId])
            );

            expect(language.abiVersion).toBeGreaterThanOrEqual(
                MIN_COMPATIBLE_VERSION
            );
            expect(language.abiVersion).toBeLessThanOrEqual(LANGUAGE_VERSION);

            const parser = new Parser();

            try {
                parser.setLanguage(language);
                const tree = parser.parse(SAMPLES[languageId]);

                expect(tree).not.toBeNull();

                try {
                    expect(tree!.rootNode.type).toBe('program');
                    expect(tree!.rootNode.hasError).toBe(false);
                } finally {
                    tree!.delete();
                }
            } finally {
                parser.delete();
            }
        }
    );
});
