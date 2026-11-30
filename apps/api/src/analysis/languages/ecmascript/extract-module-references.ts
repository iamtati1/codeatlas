
import type { Node } from 'web-tree-sitter';
import { toSourceRange } from '../../source-range.js';
import type { ModuleBinding, ModuleReference } from '../../types.js';
import { hasToken, literalStringValue } from './node-utils.js';

const EXPRESSION_PLACEHOLDER = '<expression>';

/** `import …` statements, including TypeScript `import x = require('y')`. */
export function buildImportReference(statement: Node): ModuleReference {
    const isTypeOnly = hasToken(statement, 'type');
    const bindings: ModuleBinding[] = [];
    let specifier = literalStringValue(statement.childForFieldName('source'));
    let kind: ModuleReference['kind'] = 'import';

    for (const child of statement.namedChildren) {
        if (!child) {
            continue;
        }

        if (child.type === 'import_clause') {
            bindings.push(...importClauseBindings(child, isTypeOnly));
        }

        if (child.type === 'import_require_clause') {
            kind = 'require';
            specifier = literalStringValue(child.childForFieldName('source'));

            const alias = child.namedChildren.find(
                (node) => node?.type === 'identifier'
            );

            if (alias) {
                bindings.push({ name: '*', alias: alias.text, isTypeOnly });
            }
        }
    }

    return {
        kind,
        specifier,
        bindings,
        isTypeOnly,
        range: toSourceRange(statement),
    };
}

function importClauseBindings(
    clause: Node,
    isTypeOnly: boolean
): ModuleBinding[] {
    const bindings: ModuleBinding[] = [];

    for (const child of clause.namedChildren) {
        if (!child) {
            continue;
        }

        if (child.type === 'identifier') {
            bindings.push({ name: 'default', alias: child.text, isTypeOnly });
        } else if (child.type === 'namespace_import') {
            const alias = child.namedChildren.find(
                (node) => node?.type === 'identifier'
            );

            if (alias) {
                bindings.push({ name: '*', alias: alias.text, isTypeOnly });
            }
        } else if (child.type === 'named_imports') {
            bindings.push(...specifierBindings(child, 'import_specifier', isTypeOnly));
        }
    }

    return bindings;
}

function specifierBindings(
    list: Node,
    specifierType: 'import_specifier' | 'export_specifier',
    statementIsTypeOnly: boolean
): ModuleBinding[] {
    const bindings: ModuleBinding[] = [];

    for (const specifier of list.namedChildren) {
        if (!specifier || specifier.type !== specifierType) {
            continue;
        }

        const nameNode = specifier.childForFieldName('name');

        if (!nameNode) {
            continue;
        }

        const name = literalStringValue(nameNode) ?? nameNode.text;
        const aliasNode = specifier.childForFieldName('alias');
        const alias = aliasNode
            ? literalStringValue(aliasNode) ?? aliasNode.text
            : name;

        bindings.push({
            name,
            alias,
            isTypeOnly: statementIsTypeOnly || hasToken(specifier, 'type'),
        });
    }

    return bindings;
}

/**
 * Export statements that do not export a declaration:
 * `export { a }`, `export { a } from 'm'`, `export * from 'm'`,
 * `export * as ns from 'm'`, `export default expr`, and `export = x`.
 * Returns null for forms that are not module exports (`export as namespace X`).
 */
export function buildExportReference(statement: Node): ModuleReference | null {
    const range = toSourceRange(statement);
    const isTypeOnly = hasToken(statement, 'type') || hasTypeKeywordError(statement);
    const source = statement.childForFieldName('source');
    const specifier = literalStringValue(source);

    const value = statement.childForFieldName('value');

    if (value && hasToken(statement, 'default')) {
        return {
            kind: 'export',
            specifier: null,
            bindings: [
                { name: expressionName(value), alias: 'default', isTypeOnly: false },
            ],
            isTypeOnly: false,
            range,
        };
    }

    const exportClause = statement.namedChildren.find(
        (child) => child?.type === 'export_clause'
    );

    if (exportClause) {
        return {
            kind: source ? 'reexport' : 'export',
            specifier,
            bindings: specifierBindings(exportClause, 'export_specifier', isTypeOnly),
            isTypeOnly,
            range,
        };
    }

    const namespaceExport = statement.namedChildren.find(
        (child) => child?.type === 'namespace_export'
    );

    if (namespaceExport) {
        const aliasNode = namespaceExport.namedChildren.find(
            (child) => child !== null && child.type !== 'comment'
        );

        return {
            kind: 'reexport',
            specifier,
            bindings: aliasNode
                ? [
                      {
                          name: '*',
                          alias: literalStringValue(aliasNode) ?? aliasNode.text,
                          isTypeOnly,
                      },
                  ]
                : [],
            isTypeOnly,
            range,
        };
    }

    if (source) {
        return { kind: 'export_all', specifier, bindings: [], isTypeOnly, range };
    }

    if (hasToken(statement, '=')) {
        const target = statement.namedChildren.find(
            (child) => child !== null && child.type !== 'comment'
        );

        return {
            kind: 'export',
            specifier: null,
            bindings: target
                ? [{ name: expressionName(target), alias: 'export=', isTypeOnly: false }]
                : [],
            isTypeOnly: false,
            range,
        };
    }

    return null;
}

/** `require('m')` calls and dynamic `import('m')` expressions anywhere in the file. */
export function collectCallReferences(root: Node): ModuleReference[] {
    const references: ModuleReference[] = [];

    for (const call of root.descendantsOfType('call_expression')) {
        if (!call) {
            continue;
        }

        const callee = call.childForFieldName('function');
        let kind: ModuleReference['kind'];

        if (callee?.type === 'import') {
            kind = 'dynamic_import';
        } else if (callee?.type === 'identifier' && callee.text === 'require') {
            kind = 'require';
        } else {
            continue;
        }

        const firstArgument = call
            .childForFieldName('arguments')
            ?.namedChildren.find((child) => child !== null && child.type !== 'comment');

        if (!firstArgument) {
            continue;
        }

        references.push({
            kind,
            specifier: literalStringValue(firstArgument),
            bindings: kind === 'require' ? requireBindings(call) : [],
            isTypeOnly: kind === 'dynamic_import' && isInTypePosition(call),
            range: toSourceRange(call),
        });
    }

    return references;
}

/**
 * Node types whose subtrees contain only types. TypeScript parses
 * `typeof import('m')` and `import('m').T` as call expressions inside them.
 * Types never contain value expressions, so any such ancestor is decisive.
 */
const TYPE_CONTEXT_TYPES = new Set([
    'type_annotation',
    'opting_type_annotation',
    'omitting_type_annotation',
    'type_query',
    'type_alias_declaration',
    'type_arguments',
    'type_parameters',
    'interface_declaration',
    'extends_type_clause',
    'implements_clause',
]);

function isInTypePosition(node: Node): boolean {
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
        if (TYPE_CONTEXT_TYPES.has(ancestor.type)) {
            return true;
        }
    }

    return false;
}

function requireBindings(call: Node): ModuleBinding[] {
    const declarator = call.parent;

    if (
        declarator?.type !== 'variable_declarator' ||
        declarator.childForFieldName('value')?.id !== call.id
    ) {
        return [];
    }

    const pattern = declarator.childForFieldName('name');

    if (pattern?.type === 'identifier') {
        return [{ name: '*', alias: pattern.text, isTypeOnly: false }];
    }

    if (pattern?.type !== 'object_pattern') {
        return [];
    }

    const bindings: ModuleBinding[] = [];

    for (const property of pattern.namedChildren) {
        if (property?.type === 'shorthand_property_identifier_pattern') {
            bindings.push({ name: property.text, alias: property.text, isTypeOnly: false });
        } else if (property?.type === 'pair_pattern') {
            const key = property.childForFieldName('key');
            const value = property.childForFieldName('value');

            if (key && value?.type === 'identifier') {
                bindings.push({
                    name: literalStringValue(key) ?? key.text,
                    alias: value.text,
                    isTypeOnly: false,
                });
            }
        }
    }

    return bindings;
}

/**
 * tree-sitter-typescript 0.23.2 predates `export type * from 'm'` (TS 5.0)
 * and parses the `type` keyword as an ERROR node. Keep the type-only flag
 * instead of reporting a value re-export; the file still reports a syntax
 * error in its diagnostics.
 */
function hasTypeKeywordError(statement: Node): boolean {
    return statement.namedChildren.some(
        (child) => child?.type === 'ERROR' && child.text === 'type'
    );
}

export function expressionName(node: Node): string {
    return node.type === 'identifier' || node.type === 'member_expression'
        ? node.text
        : EXPRESSION_PLACEHOLDER;
}
