
import type { Node } from 'web-tree-sitter';
import type { ExtractionContext, ExtractionResult } from '../../language-support.js';
import {
    buildSignature,
    normalizeSignature,
    signatureStartIndex,
    toSourceRange,
} from '../../source-range.js';
import type {
    AnalysisLimit,
    ExportType,
    ExtractedSymbol,
    ModuleBinding,
    ModuleReference,
    SymbolKind,
    SymbolModifier,
} from '../../types.js';
import {
    buildExportReference,
    buildImportReference,
    collectCallReferences,
    expressionName,
} from './extract-module-references.js';
import {
    CLASS_VALUE_TYPES,
    FUNCTION_VALUE_TYPES,
    collectModifiers,
    countLocalDeclarations,
    fieldText,
    functionModifiers,
    hasToken,
    literalStringValue,
    memberAccess,
    mergeModifiers,
    propertyName,
} from './node-utils.js';

interface Scope {
    /** Container names, joined with `.` to form qualified names. */
    path: string[];
}

interface EmitInput {
    name: string;
    kind: SymbolKind;
    rangeNode: Node;
    signature: string | null;
    exportType: ExportType;
    modifiers: SymbolModifier[];
    /** A TypeScript function or method signature without a body. */
    isBodylessSignature?: boolean;
}

const FUNCTION_DECLARATION_TYPES = new Set([
    'function_declaration',
    'generator_function_declaration',
    'function_signature',
]);

const CLASS_DECLARATION_TYPES = new Set([
    'class_declaration',
    'abstract_class_declaration',
]);

const ROOT_SCOPE: Scope = { path: [] };

/**
 * Walks module-level, namespace-level, and class-level declarations.
 * Function bodies are not descended into: their nested declarations are
 * counted in `skippedLocalDeclarations` but not emitted.
 */
class EcmascriptExtractor {
    private readonly symbols: ExtractedSymbol[] = [];
    private readonly bodylessSignatures: ExtractedSymbol[] = [];
    private readonly moduleReferences: ModuleReference[] = [];
    private limitHit: AnalysisLimit | null = null;
    private skippedLocalDeclarations = 0;

    constructor(private readonly context: ExtractionContext) {}

    run(root: Node): ExtractionResult {
        this.visitStatements(root, ROOT_SCOPE, true);
        this.markOverloads();
        this.moduleReferences.push(...collectCallReferences(root));

        this.moduleReferences.sort(
            (left, right) =>
                left.range.startLine - right.range.startLine ||
                left.range.startColumn - right.range.startColumn
        );

        return {
            symbols: this.symbols,
            moduleReferences: this.moduleReferences,
            limitHit: this.limitHit,
            skippedLocalDeclarations: this.skippedLocalDeclarations,
        };
    }

    /**
     * A bodyless signature is an overload when another declaration of the
     * same kind and qualified name exists in the file: the implementation in
     * ordinary code, or sibling signatures in declaration files. A lone
     * signature (`declare function f(): void;`, or `export function f(): void;`
     * in a .d.ts file) is a plain declaration.
     */
    private markOverloads(): void {
        const counts = new Map<string, number>();
        const keyOf = (symbol: ExtractedSymbol) => `${symbol.kind}\u0000${symbol.qualifiedName}`;

        for (const symbol of this.symbols) {
            counts.set(keyOf(symbol), (counts.get(keyOf(symbol)) ?? 0) + 1);
        }

        for (const symbol of this.bodylessSignatures) {
            if ((counts.get(keyOf(symbol)) ?? 0) > 1) {
                symbol.modifiers = mergeModifiers(symbol.modifiers, ['overload']);
            }
        }
    }

    private get isFull(): boolean {
        return this.limitHit !== null;
    }

    private emit(scope: Scope, input: EmitInput): void {
        if (this.symbols.length >= this.context.maxSymbols) {
            this.limitHit = 'max_symbols';
            return;
        }

        const symbol: ExtractedSymbol = {
            name: input.name,
            qualifiedName: [...scope.path, input.name].join('.'),
            kind: input.kind,
            range: toSourceRange(input.rangeNode),
            signature: input.signature,
            exportType: input.exportType,
            modifiers: input.modifiers,
        };

        this.symbols.push(symbol);

        if (input.isBodylessSignature) {
            this.bodylessSignatures.push(symbol);
        }
    }

    private countLocals(node: Node | null): void {
        this.skippedLocalDeclarations += countLocalDeclarations(node);
    }

    private slice(startNode: Node, endBefore: Node | null): string {
        return this.context.source.slice(
            startNode.startIndex,
            endBefore ? endBefore.startIndex : startNode.endIndex
        );
    }

    // ---- statements -------------------------------------------------------

    private visitStatements(container: Node, scope: Scope, isProgram: boolean): void {
        for (const statement of container.namedChildren) {
            if (this.isFull) {
                return;
            }

            if (statement) {
                this.visitStatement(statement, scope, isProgram);
            }
        }
    }

    private visitStatement(statement: Node, scope: Scope, isProgram: boolean): void {
        switch (statement.type) {
            case 'import_statement':
                this.moduleReferences.push(buildImportReference(statement));
                return;

            case 'export_statement':
                this.visitExport(statement, scope);
                return;

            case 'ERROR':
                // Error recovery: well-formed declarations can sit inside an
                // ERROR region (e.g. after an unclosed brace). Recover them
                // at the current scope rather than dropping the rest of the file.
                this.visitStatements(statement, scope, isProgram);
                return;

            case 'expression_statement': {
                const expression = statement.namedChild(0);

                if (expression?.type === 'internal_module') {
                    this.visitDeclaration(expression, scope, 'none', []);
                } else if (isProgram && expression?.type === 'assignment_expression') {
                    this.visitCommonJsAssignment(expression, statement);
                }

                return;
            }

            default:
                this.visitDeclaration(statement, scope, 'none', []);
        }
    }

    private visitExport(statement: Node, scope: Scope): void {
        const exportType: ExportType = hasToken(statement, 'default') ? 'default' : 'named';
        const declaration = statement.childForFieldName('declaration');

        if (declaration) {
            this.visitDeclaration(declaration, scope, exportType, []);
            return;
        }

        const value = statement.childForFieldName('value');

        if (
            value &&
            exportType === 'default' &&
            (FUNCTION_VALUE_TYPES.has(value.type) || CLASS_VALUE_TYPES.has(value.type))
        ) {
            this.visitDeclaration(value, scope, 'default', []);
            return;
        }

        const reference = buildExportReference(statement);

        if (reference) {
            this.moduleReferences.push(reference);
        }
    }

    // ---- declarations -----------------------------------------------------

    private visitDeclaration(
        node: Node,
        scope: Scope,
        exportType: ExportType,
        inherited: SymbolModifier[]
    ): void {
        if (FUNCTION_DECLARATION_TYPES.has(node.type) || FUNCTION_VALUE_TYPES.has(node.type)) {
            this.visitFunction(node, scope, exportType, inherited);
            return;
        }

        if (CLASS_DECLARATION_TYPES.has(node.type) || CLASS_VALUE_TYPES.has(node.type)) {
            const name = fieldText(node, 'name') ?? (exportType === 'default' ? 'default' : null);

            if (name) {
                this.visitClass(node, node, name, scope, exportType, inherited, null);
            }

            return;
        }

        switch (node.type) {
            case 'interface_declaration':
            case 'enum_declaration': {
                const name = fieldText(node, 'name');

                if (name) {
                    this.emit(scope, {
                        name,
                        kind: node.type === 'interface_declaration' ? 'interface' : 'enum',
                        rangeNode: node,
                        signature: buildSignature(this.context.source, node, node.childForFieldName('body')),
                        exportType,
                        modifiers: mergeModifiers(
                            inherited,
                            hasToken(node, 'const') ? ['const'] : []
                        ),
                    });
                }

                return;
            }

            case 'type_alias_declaration': {
                const name = fieldText(node, 'name');

                if (name) {
                    this.emit(scope, {
                        name,
                        kind: 'type',
                        rangeNode: node,
                        signature: buildSignature(this.context.source, node),
                        exportType,
                        modifiers: inherited,
                    });
                }

                return;
            }

            case 'lexical_declaration':
            case 'variable_declaration':
                this.visitVariableDeclaration(node, scope, exportType, inherited);
                return;

            case 'internal_module':
            case 'module':
                this.visitModule(node, scope, exportType, inherited);
                return;

            case 'ambient_declaration':
                this.visitAmbient(node, scope, exportType, inherited);
                return;

            default:
                return;
        }
    }

    private visitFunction(
        node: Node,
        scope: Scope,
        exportType: ExportType,
        inherited: SymbolModifier[]
    ): void {
        const name = fieldText(node, 'name') ?? (exportType === 'default' ? 'default' : null);

        if (!name) {
            return;
        }

        const body = node.childForFieldName('body');

        this.emit(scope, {
            name,
            kind: 'function',
            rangeNode: node,
            signature: buildSignature(this.context.source, node, body),
            exportType,
            modifiers: mergeModifiers(inherited, functionModifiers(node)),
            isBodylessSignature: node.type === 'function_signature',
        });

        this.countLocals(body);
    }

    /**
     * @param rangeNode Node whose range the symbol reports (the declarator for `const A = class {}`).
     * @param signatureOverride Prebuilt signature for class expressions assigned to variables.
     */
    private visitClass(
        classNode: Node,
        rangeNode: Node,
        name: string,
        scope: Scope,
        exportType: ExportType,
        inherited: SymbolModifier[],
        signatureOverride: string | null
    ): void {
        const body = classNode.childForFieldName('body');

        this.emit(scope, {
            name,
            kind: 'class',
            rangeNode,
            signature: signatureOverride ?? buildSignature(this.context.source, classNode, body),
            exportType,
            modifiers: mergeModifiers(
                inherited,
                classNode.type === 'abstract_class_declaration' ? ['abstract'] : []
            ),
        });

        if (body) {
            this.visitClassBody(body, { path: [...scope.path, name] });
        }
    }

    private visitClassBody(body: Node, scope: Scope): void {
        for (const member of body.namedChildren) {
            if (this.isFull || !member) {
                return;
            }

            switch (member.type) {
                case 'method_definition':
                    this.visitMethod(member, scope, []);
                    break;

                case 'method_signature':
                    this.visitMethod(member, scope, [], true);
                    break;

                case 'abstract_method_signature':
                    this.visitMethod(member, scope, ['abstract']);
                    break;

                case 'public_field_definition':
                case 'field_definition':
                    this.visitFunctionField(member, scope);
                    break;

                case 'class_static_block':
                    this.countLocals(member);
                    break;

                default:
                    break;
            }
        }
    }

    private visitMethod(
        member: Node,
        scope: Scope,
        extra: SymbolModifier[],
        isBodylessSignature = false
    ): void {
        const nameNode = member.childForFieldName('name');
        const name = propertyName(nameNode);

        if (!name) {
            return;
        }

        const body = member.childForFieldName('body');

        this.emit(scope, {
            name,
            kind: 'method',
            rangeNode: member,
            signature: buildSignature(this.context.source, member, body),
            exportType: 'none',
            modifiers: mergeModifiers(collectModifiers(member, nameNode), extra),
            isBodylessSignature,
        });

        this.countLocals(body);
    }

    /** Class fields initialised with a function (`handle = () => {}`) are methods. */
    private visitFunctionField(member: Node, scope: Scope): void {
        const value = member.childForFieldName('value');

        if (!value || !FUNCTION_VALUE_TYPES.has(value.type)) {
            this.countLocals(value);
            return;
        }

        const nameNode = member.childForFieldName('name') ?? member.childForFieldName('property');
        const name = propertyName(nameNode);

        if (!name) {
            return;
        }

        const body = value.childForFieldName('body');

        this.emit(scope, {
            name,
            kind: 'method',
            rangeNode: member,
            signature: normalizeSignature(
                this.context.source.slice(
                    signatureStartIndex(member),
                    body ? body.startIndex : value.endIndex
                )
            ),
            exportType: 'none',
            modifiers: mergeModifiers(
                collectModifiers(member, nameNode),
                ['field'],
                functionModifiers(value)
            ),
        });

        this.countLocals(body);
    }

    private visitVariableDeclaration(
        node: Node,
        scope: Scope,
        exportType: ExportType,
        inherited: SymbolModifier[]
    ): void {
        const keyword =
            node.type === 'variable_declaration' ? 'var' : fieldText(node, 'kind') ?? 'let';
        const keywordModifier: SymbolModifier[] =
            keyword === 'const' || keyword === 'let' || keyword === 'var' ? [keyword] : [];

        for (const declarator of node.namedChildren) {
            if (this.isFull) {
                return;
            }

            if (declarator?.type === 'variable_declarator') {
                this.visitVariableDeclarator(
                    declarator,
                    keyword,
                    scope,
                    exportType,
                    mergeModifiers(inherited, keywordModifier)
                );
            }
        }
    }

    private visitVariableDeclarator(
        declarator: Node,
        keyword: string,
        scope: Scope,
        exportType: ExportType,
        modifiers: SymbolModifier[]
    ): void {
        const nameNode = declarator.childForFieldName('name');
        const value = declarator.childForFieldName('value');

        if (!nameNode) {
            return;
        }

        if (nameNode.type !== 'identifier') {
            const signature = normalizeSignature(`${keyword} ${this.slice(declarator, value)}`);

            for (const binding of patternBindings(nameNode)) {
                this.emit(scope, {
                    name: binding,
                    kind: 'variable',
                    rangeNode: declarator,
                    signature,
                    exportType,
                    modifiers,
                });
            }

            this.countLocals(value);
            return;
        }

        const name = nameNode.text;

        if (value && FUNCTION_VALUE_TYPES.has(value.type)) {
            const body = value.childForFieldName('body');

            this.emit(scope, {
                name,
                kind: 'function',
                rangeNode: declarator,
                signature: normalizeSignature(`${keyword} ${this.slice(declarator, body)}`),
                exportType,
                modifiers: mergeModifiers(modifiers, functionModifiers(value)),
            });

            this.countLocals(body);
            return;
        }

        if (value && CLASS_VALUE_TYPES.has(value.type)) {
            this.visitClass(
                value,
                declarator,
                name,
                scope,
                exportType,
                modifiers,
                normalizeSignature(
                    `${keyword} ${this.slice(declarator, value.childForFieldName('body'))}`
                )
            );
            return;
        }

        this.emit(scope, {
            name,
            kind: 'variable',
            rangeNode: declarator,
            signature: normalizeSignature(`${keyword} ${this.slice(declarator, value)}`),
            exportType,
            modifiers,
        });

        if (value?.type === 'object') {
            this.visitObjectLiteral(value, { path: [...scope.path, name] });
        } else {
            this.countLocals(value);
        }
    }

    /** One level of object-literal methods: `const api = { get() {}, put: () => {} }`. */
    private visitObjectLiteral(object: Node, scope: Scope): void {
        for (const member of object.namedChildren) {
            if (this.isFull || !member) {
                return;
            }

            if (member.type === 'method_definition') {
                this.visitMethod(member, scope, []);
                continue;
            }

            if (member.type !== 'pair') {
                continue;
            }

            const key = member.childForFieldName('key');
            const value = member.childForFieldName('value');
            const name = propertyName(key);

            if (!name || !value || !FUNCTION_VALUE_TYPES.has(value.type)) {
                this.countLocals(value);
                continue;
            }

            const body = value.childForFieldName('body');

            this.emit(scope, {
                name,
                kind: 'method',
                rangeNode: member,
                signature: normalizeSignature(this.slice(member, body)),
                exportType: 'none',
                modifiers: functionModifiers(value),
            });

            this.countLocals(body);
        }
    }

    private visitModule(
        node: Node,
        scope: Scope,
        exportType: ExportType,
        inherited: SymbolModifier[]
    ): void {
        const nameNode = node.childForFieldName('name');

        if (!nameNode) {
            return;
        }

        // `namespace A.B` keeps its dotted name. `declare module 'x'` is named by
        // its decoded string wrapped in double quotes, so it cannot collide
        // with an identifier.
        const name =
            nameNode.type === 'string'
                ? `"${literalStringValue(nameNode) ?? ''}"`
                : nameNode.text;
        const body = node.childForFieldName('body');

        this.emit(scope, {
            name,
            kind: 'module',
            rangeNode: node,
            signature: buildSignature(this.context.source, node, body),
            exportType,
            modifiers: inherited,
        });

        if (body) {
            this.visitStatements(body, { path: [...scope.path, name] }, false);
        }
    }

    private visitAmbient(
        node: Node,
        scope: Scope,
        exportType: ExportType,
        inherited: SymbolModifier[]
    ): void {
        const modifiers = mergeModifiers(inherited, ['declare']);

        if (hasToken(node, 'global')) {
            const body = node.namedChildren.find((child) => child?.type === 'statement_block');

            this.emit(scope, {
                name: 'global',
                kind: 'module',
                rangeNode: node,
                signature: 'declare global',
                exportType: 'none',
                modifiers,
            });

            if (body) {
                this.visitStatements(body, { path: [...scope.path, 'global'] }, false);
            }

            return;
        }

        const inner = node.namedChildren.find((child) => child !== null && child.type !== 'comment');

        if (inner) {
            this.visitDeclaration(inner, scope, exportType, modifiers);
        }
    }

    // ---- CommonJS ---------------------------------------------------------

    /**
     * `exports.x = …`, `module.exports.x = …`, `module.exports = …` at program
     * scope, with bracket forms (`exports["x"]`, `module["exports"]`) and
     * chained assignments (`exports = module.exports = app`). Assignments to
     * a bare `exports` identifier only rebind the local and are ignored.
     */
    private visitCommonJsAssignment(assignment: Node, statement: Node): void {
        const targets: Node[] = [];
        let value: Node | null = assignment;

        while (value?.type === 'assignment_expression') {
            const left = value.childForFieldName('left');

            if (left) {
                targets.push(left);
            }

            value = value.childForFieldName('right');
        }

        if (!value) {
            return;
        }

        for (const target of targets) {
            if (isModuleExports(target)) {
                this.visitModuleExportsValue(value, statement);
                continue;
            }

            const access = memberAccess(target);

            if (access?.key != null && isExportsObject(access.object)) {
                this.emitCommonJsValue(access.key, value, target, statement, 'named');
            }
        }
    }

    private visitModuleExportsValue(value: Node, statement: Node): void {
        if (FUNCTION_VALUE_TYPES.has(value.type) || CLASS_VALUE_TYPES.has(value.type)) {
            this.emitCommonJsValue('default', value, value, statement, 'default');
            return;
        }

        const bindings: ModuleBinding[] = [];

        if (value.type === 'object') {
            for (const member of value.namedChildren) {
                if (!member) {
                    continue;
                }

                if (member.type === 'shorthand_property_identifier') {
                    bindings.push({ name: member.text, alias: member.text, isTypeOnly: false });
                } else if (member.type === 'method_definition') {
                    const name = exportedPropertyName(member.childForFieldName('name'));

                    if (name) {
                        this.emitCommonJsValue(name, member, member, member, 'named');
                    }
                } else if (member.type === 'pair') {
                    const keyNode = member.childForFieldName('key');
                    const key = exportedPropertyName(keyNode);
                    const pairValue = member.childForFieldName('value');

                    if (!keyNode || !key || !pairValue) {
                        continue;
                    }

                    if (pairValue.type === 'identifier' || pairValue.type === 'member_expression') {
                        // `{ alias: existing }` re-exports a binding declared elsewhere.
                        bindings.push({ name: expressionName(pairValue), alias: key, isTypeOnly: false });
                    } else {
                        // Functions and classes become symbols; any other value
                        // (`count: 42`, `result: make()`) is a variable, exactly
                        // like `exports.count = 42`. Its signature is the key alone.
                        this.emitCommonJsValue(key, pairValue, member, member, 'named', keyNode.endIndex);
                    }
                }
            }
        } else {
            bindings.push({ name: expressionName(value), alias: 'export=', isTypeOnly: false });
        }

        if (bindings.length > 0) {
            this.moduleReferences.push({
                kind: 'export',
                specifier: null,
                bindings,
                isTypeOnly: false,
                range: toSourceRange(statement),
            });
        }
    }

    private emitCommonJsValue(
        name: string,
        value: Node,
        signatureStartNode: Node,
        rangeNode: Node,
        exportType: ExportType,
        /** End of a variable's signature; defaults to the start of the value. */
        variableSignatureEnd?: number
    ): void {
        // `exports.x = existing` re-exports a binding declared elsewhere: record
        // the binding instead of a second, misleading symbol for the same value.
        if (value.type === 'identifier' || value.type === 'member_expression') {
            this.moduleReferences.push({
                kind: 'export',
                specifier: null,
                bindings: [{ name: expressionName(value), alias: name, isTypeOnly: false }],
                isTypeOnly: false,
                range: toSourceRange(rangeNode),
            });
            return;
        }

        const body = value.childForFieldName('body');
        const isFunction = FUNCTION_VALUE_TYPES.has(value.type) || value.type === 'method_definition';
        const isClass = CLASS_VALUE_TYPES.has(value.type);

        const signature = normalizeSignature(
            this.context.source.slice(
                signatureStartNode.startIndex,
                (isFunction || isClass) && body
                    ? body.startIndex
                    : variableSignatureEnd ?? value.startIndex
            )
        );

        if (isClass) {
            this.visitClass(value, rangeNode, name, ROOT_SCOPE, exportType, ['commonjs'], signature);
            return;
        }

        this.emit(ROOT_SCOPE, {
            name,
            kind: isFunction ? 'function' : 'variable',
            rangeNode,
            signature,
            exportType,
            modifiers: mergeModifiers(
                ['commonjs'],
                isFunction
                    ? value.type === 'method_definition'
                        ? collectModifiers(value, value.childForFieldName('name'))
                        : functionModifiers(value)
                    : []
            ),
        });

        this.countLocals(isFunction ? body : value);
    }
}

/**
 * Export name for an object-literal member. A computed key counts only when
 * it is a string literal (`["name"]`); `[key]` names nothing knowable.
 */
function exportedPropertyName(node: Node | null): string | null {
    if (!node) {
        return null;
    }

    if (node.type === 'computed_property_name') {
        const inner = node.namedChildren.filter(
            (child) => child !== null && child.type !== 'comment'
        );

        return inner.length === 1 ? literalStringValue(inner[0]!) : null;
    }

    return propertyName(node);
}

/** `module.exports`, `module["exports"]`, or `module[`exports`]`. */
function isModuleExports(node: Node): boolean {
    const access = memberAccess(node);

    return (
        access !== null &&
        access.key === 'exports' &&
        access.object.type === 'identifier' &&
        access.object.text === 'module'
    );
}

function isExportsObject(node: Node): boolean {
    return (node.type === 'identifier' && node.text === 'exports') || isModuleExports(node);
}

/** Identifiers bound by a destructuring pattern, in source order. */
function patternBindings(pattern: Node): string[] {
    const names: string[] = [];
    const stack: Node[] = [pattern];

    while (stack.length > 0) {
        const node = stack.pop()!;

        switch (node.type) {
            case 'identifier':
            case 'shorthand_property_identifier_pattern':
                names.push(node.text);
                continue;

            case 'pair_pattern': {
                const value = node.childForFieldName('value');

                if (value) {
                    stack.push(value);
                }

                continue;
            }

            case 'assignment_pattern':
            case 'object_assignment_pattern': {
                const left = node.childForFieldName('left');

                if (left) {
                    stack.push(left);
                }

                continue;
            }

            default:
                // object_pattern, array_pattern, rest_pattern: visit children
                // in reverse so the stack yields them in source order.
                for (let index = node.namedChildCount - 1; index >= 0; index--) {
                    const child = node.namedChild(index);

                    if (child && child.type !== 'comment') {
                        stack.push(child);
                    }
                }
        }
    }

    return names;
}

export function extractEcmascript(root: Node, context: ExtractionContext): ExtractionResult {
    return new EcmascriptExtractor(context).run(root);
}
