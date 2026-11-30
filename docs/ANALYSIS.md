# Static analysis

The analysis layer (`apps/api/src/analysis/`) turns one source file into symbols and module references.

It is pure:
- It takes `{ path, content }` and returns plain data.
- It has no database, HTTP, or GitHub dependencies.
- It never runs repository code.

Repository ingestion runs it on every downloaded text file and persists the results. See [Code intelligence pipeline](CODE_INTELLIGENCE.md) for persistence, dependency resolution, and failure handling.

```ts
import { createSourceAnalyzer } from './analysis/index.js';

const analyzer = createSourceAnalyzer();   // validates options; throws RangeError if invalid
const result = await analyzer.analyze({ path: 'src/user.ts', content });
analyzer.dispose();                         // frees the WebAssembly parsers
```

`result.status` is one of:

| Status | Meaning |
|---|---|
| `analyzed` | `result.analysis` has `symbols`, `moduleReferences`, and `diagnostics`. Files with syntax errors are still `analyzed`. |
| `skipped` | `reason` is `unsupported_language`, `generated_path`, `empty`, or `minified`. The file was not parsed. |
| `timed_out` | Parsing exceeded the timeout and was cancelled. |
| `failed` | An unexpected error in this file. It is isolated so one file cannot abort a repository run. |

## Components

| File | Responsibility |
|---|---|
| `types.ts` | Public domain types. |
| `analyze-file.ts` | `createSourceAnalyzer()`: option validation, skip rules, error isolation, diagnostics. |
| `language-registry.ts` | Extension → language, generated-path and minified-content detection. |
| `parser-runtime.ts` | Loads web-tree-sitter once. Caches grammars and one parser per language. Enforces the timeout. Owns every `Tree`. |
| `grammars.ts` | Resolves vendored grammars in `apps/api/grammars/`. |
| `source-range.ts` | Source ranges and bounded signatures. |
| `language-support.ts` | `LanguageSupport` plug-in interface. |
| `languages/ecmascript/` | One extractor for JavaScript, JSX, TypeScript, and TSX. |
| `version.ts` | `ANALYZER_VERSION`, derived from the extractor revision and the pinned grammar versions. |

## Runtime, grammars, and resources

**Runtime.** `web-tree-sitter@0.27.2` (WebAssembly), pinned exactly.
- It has no native add-on and no install script.
- Faults inside the parser surface as JavaScript exceptions.

**Grammars.** Vendored in `apps/api/grammars/`:

| File | Source package |
|---|---|
| `tree-sitter-javascript.wasm` | `tree-sitter-javascript@0.25.0` |
| `tree-sitter-typescript.wasm` | `tree-sitter-typescript@0.23.2` |
| `tree-sitter-tsx.wasm` | `tree-sitter-typescript@0.23.2` |

- `grammars.lock.json` records each file's package, version, npm tarball integrity, and SHA-256.
- `grammars.test.ts` checks the hashes and that each grammar's ABI (14–15) is within the runtime's supported range (13–15).
- The directory sits outside `src/`, so the same relative URL resolves from `src/` (tests, `tsx`) and from `dist/` (build). **Deployments must ship `apps/api/grammars/` next to `dist/`.**

**Memory.** WebAssembly memory is not garbage-collected.
- **Trees:** only `ParserRuntime.withTree()` creates trees, and it deletes each one in a `finally` block. This holds even when the callback throws or the clock fails.
- **Callbacks must be synchronous.** A callback that returns a Promise is a compile-time error (`SynchronousResult<T>`). If one is forced through anyway, the call fails with a `TypeError` after the tree is deleted.
- **Parsers:** `dispose()` deletes them; a disposed runtime rejects further use.
- **Concurrency:** parsers are shared between concurrent `analyze()` calls. This is safe because parsing and extraction run synchronously after the last `await`.
- **Queries:** no tree-sitter `Query` objects are used. Any added later must be deleted the same way.

**Production build.** `npm run build` compiles with `apps/api/tsconfig.build.json`, which excludes `*.test.ts` and `test-support/`. `npm run typecheck` still type-checks them.

## Limits and validation

| Concern | Behaviour |
|---|---|
| Options | `parseTimeoutMs` must be finite and > 0 (default 2,000). `maxSymbolsPerFile` must be a positive safe integer (default 5,000). Invalid values throw `RangeError` from `createSourceAnalyzer()`; `ParserRuntime.withTree()` validates its timeout the same way. |
| Parse timeout | Enforced through tree-sitter's progress callback, which cancels the parse; the parser is then reset and the result is `timed_out`. A clock that throws also cancels and resets, and its error is rethrown. **The timeout covers parsing only.** Extraction is linear in tree size and capped by the symbol limit. A representative 1 MB TypeScript file parses in about 120–150 ms locally. |
| Symbol limit | Extraction stops at the limit and sets `diagnostics.limitHit = 'max_symbols'`. A file with exactly the limit does not set it. Module references are not capped. |
| Unsupported files | `.js .mjs .cjs .jsx` → JavaScript (JSX included). `.ts .mts .cts`, including `.d.ts` → TypeScript. `.tsx` → TSX. Extensions are case-insensitive. Anything else is skipped. |
| Generated files | Skipped when any directory segment is `node_modules`, `bower_components`, `dist`, `coverage`, `.next`, `.nuxt`, `.output`, `.svelte-kit`, `.turbo` or `.yarn`, or when the file name matches `*.min.*`, `*.bundle.*`, `*.chunk.*` or `*.generated.*` with a JS/TS extension. `build/` and `vendor/` are **not** skipped. Directory matching is case-sensitive. |
| Minified files | Skipped when any line is longer than 10,000 UTF-16 code units, or when the content is at least 5,000 code units long and averages more than 500 per line. |
| Empty files | Whitespace-only content (including a lone BOM) is skipped. |
| Syntax errors | Never thrown. `diagnostics.hasSyntaxErrors` is set and ERROR/MISSING nodes are counted (the count is capped at 1,000). Well-formed declarations inside an ERROR region at statement level (top level or a namespace body) are still recovered. A declaration whose own header is malformed is lost. |

## Source ranges

- **Lines** are 1-based. `endLine` is the last line containing a character of the node.
- **Columns** are 0-based and counted in **UTF-16 code units**, matching JavaScript string indexes. An emoji counts as 2.
  - `endColumn` is exclusive.
  - A BOM occupies column 0 of line 1.
  - A trailing `\n` or `\r\n` is never part of a range.
- **Line breaks:** only `\n` starts a new line, matching the line splitting in `createCodeChunks`. In CRLF files `\r` is counted as part of the line's text, but it never appears as an end column.
- **Which node a symbol's range covers:**
  - Declarations: the declaration node itself. It excludes a leading `export`, but includes leading decorators.
  - Variables: the declarator. Several bindings from one destructuring pattern share the declarator's range.
  - CommonJS assignments: the whole statement.

## Symbols

Every symbol has `name`, `qualifiedName`, `kind` (mirrors the PostgreSQL `symbol_kind` enum), `range`, `signature`, `exportType` (`none`, `named` or `default`) and `modifiers`.

| Source | Result |
|---|---|
| `function f`, generators, TS overload signatures | `function`. Async and generator functions carry `async`/`generator`. |
| `const f = () => {}`, function expressions | `function` (modifiers `const`/`let`/`var` plus `async`/`generator`). |
| Other module-level variables, including every binding of a destructuring pattern | `variable`. |
| `class`, `abstract class`, `const C = class {}` | `class`. |
| Class methods, getters/setters, constructors, abstract methods | `method` named `Class.member`. |
| Class fields initialised with a function (`handle = () => {}`) | `method` with `field`. |
| Object-literal methods one level deep (`const api = { get() {} }`) | `method` named `api.get`. |
| `interface`, `type`, `enum` / `const enum` | `interface`, `type`, `enum`. |
| `namespace A.B`, `module M` | `module` named `A.B`. Members are qualified as `A.B.member`. |
| `declare module 'x'`, `declare global` | `module` named `"x"` / `global`, with `declare`. |
| Anonymous `export default` function/class | named `default`. |

**Overloads.** A bodyless function or method signature gets `overload` only when another declaration of the same kind and qualified name exists. Example:
- `function f(a: string): void;` followed by its implementation: the signature gets `overload`.
- A lone `declare function f(): void;`, or a single signature in a `.d.ts` file, gets nothing.

**Names.**
- String-literal member names are decoded: `'get-all'() {}` and `["get-all"]() {}` both give `Class.get-all`.
- Other computed names keep their source text: `Class.[Symbol.iterator]`.
- Identifiers keep their source spelling, so `ab` is not decoded.

**Signatures.**
- The declaration header without its body or decorators.
- Whitespace is collapsed and a trailing `;`, `,` or `=` is trimmed.
- Capped at 512 characters, ending in `…` when cut, without splitting a surrogate pair.
- Type aliases use their full text, capped the same way.

**Not emitted:**
- declarations inside function bodies (counted in `diagnostics.skippedLocalDeclarations`)
- plain class fields, interface members, enum members
- object-literal members deeper than one level
- `export import A = N.B`

## Module references

Each reference has `kind`, `specifier`, `bindings`, `isTypeOnly`, and `range`.

**Bindings** are `{ name, alias, isTypeOnly }`. `name` is the source-side name and `alias` is the name it receives:

| Source | Binding |
|---|---|
| `import { a as b } from 'm'` | `a → b` |
| `import d from 'm'` | `default → d` |
| `import * as ns from 'm'` | `* → ns` |
| `export { a as b }` | `a → b` |
| `export default expr` | `expr → default`. An expression that is neither an identifier nor a member expression is named `<expression>`; the same placeholder is used for `export = expr` and `module.exports = expr`. |
| `export = x`, `module.exports = x` | `x → export=` |

**Kinds:**

| Kind | Produced by |
|---|---|
| `import` | Every static import form, including side-effect imports, `import type`, and inline `type` specifiers. Import attributes (`with { type: 'json' }`) are ignored. |
| `require` | `require('m')` calls anywhere in the file, and TS `import x = require('m')`. Destructured requires produce one binding per property. |
| `dynamic_import` | `import('m')` anywhere. In a type position (`typeof import('m')`, `import('m').T`) it has `isTypeOnly: true`. |
| `export` | Local export lists, `export default <expression>`, `export =`, and the CommonJS bindings below. |
| `reexport` | `export { … } from 'm'` and `export * as ns from 'm'`. |
| `export_all` | `export * from 'm'`. |

**Exported declarations** (`export function f`, `export default class`) are reported only through the symbol's `exportType`, never as a module reference.

**Specifiers and string names** are **decoded literal values**, as the JavaScript runtime sees them:
- Escapes are decoded: `"./a\x2fb"` gives `./a/b`.
- Line continuations are removed.
- Template literals are allowed only without `${}`.
- A non-literal specifier is `null`.

**Order.** References are sorted by start position.

**`export type *`.** The pinned TypeScript grammar predates `export type * from 'm'`. It parses with a syntax error, but the reference keeps `isTypeOnly: true`.

### CommonJS

These rules apply only to assignments at **program scope**. Assignments inside functions or blocks are ignored.

| Source | Result |
|---|---|
| `exports.x = <function/class/value>` | Symbol `x` with `exportType: 'named'` and `commonjs`. The same applies to `exports["x"]`, `` exports[`x`] ``, `module.exports.x`, `module["exports"].x`, and `module["exports"]["x"]`. |
| `exports.x = existing` (an identifier or member expression) | An `export` binding `existing → x`. No second symbol is created. |
| `module.exports = function/class` | Symbol `default` with `exportType: 'default'`. |
| `module.exports = { a, b: other, n: lib.v, c() {}, d: () => 1, M: class {}, k: 42 }` | One `export` reference holding bindings `a → a`, `other → b`, `lib.v → n`, plus `named` symbols:<br>• `c` and `d` (`function`)<br>• `M` (`class`)<br>• `k` (`variable`, signature `k`)<br><br>Shorthand properties and identifier or member-expression values become bindings, because they name an existing value. Any other value (a literal, call, nested object, template, …) becomes a `variable`, the same as `exports.k = 42`. It is never a binding to a name that does not exist. |
| Object members with computed keys | A string-literal key (`["k"]: 1`) is used decoded. A non-literal key (`[key]: 1`, `[key]() {}`) is ignored, like `exports[key]`. Spread elements are ignored. |
| `module.exports = x` | An `export` binding `x → export=`. |
| `exports = module.exports = app` | Each target in a chained assignment receives the final value. Assigning to bare `exports` only rebinds a local, so it is ignored. |
| `exports[key] = …` | Ignored when the key is not a string literal. |

## Known limitations

- **Analysis is syntactic.** A shadowed `require` is still reported. Specifiers are resolved to files after extraction, by the repository-level resolver described in [CODE_INTELLIGENCE.md](CODE_INTELLIGENCE.md).
- **The pinned TypeScript grammar (0.23.2, Nov 2024) lacks some newer syntax.** `export type *` and `export default abstract class` produce syntax errors. The second yields an `export` reference named `<expression>` instead of a class symbol.
- **CommonJS detection covers only the forms listed above.** It does not cover `Object.defineProperty(exports, …)`, `Object.assign(module.exports, …)`, or assignments inside conditionals or functions.
- **The timeout bounds parsing, not extraction.**
- **Skip heuristics can misfire.** Hand-written code with lines over 10,000 characters, and source kept in `dist/`, are skipped.

## Adding a language

1. **Grammar.** Copy the grammar's `.wasm` file into `apps/api/grammars/`. Add an entry to `grammars.lock.json` with the package, version, tarball integrity, and `shasum -a 256` of the file.
2. **Registry.** Add the language to `LanguageId` (`types.ts`), `GRAMMAR_FILES` (`grammars.ts`), and the extension map in `language-registry.ts`.
3. **Smoke test first.** Add a sample to `grammars.test.ts` and run it before any extractor work. The runtime must accept the grammar's ABI.
4. **Extractor.** Implement a `LanguageSupport` under `languages/<name>/` and register it in `analyze-file.ts`.
   - `extract()` must be synchronous and must not keep any `Node` after returning.
   - Delete any `Query` it creates.
   - A grammar's bundled `queries/tags.scm` is a good reference for which nodes are definitions.
5. **Version.** Add the grammar to `ANALYSIS_COMPONENT_VERSIONS` in `version.ts` (a test checks it against the lockfile). Bump `EXTRACTOR_REVISION` whenever extraction output changes for a released version.
6. **Tests.** Add fixtures under `apps/api/fixtures/analysis/<name>/` with explicit expected symbol tables, plus broken-syntax, limit, and limitation-pinning tests.
