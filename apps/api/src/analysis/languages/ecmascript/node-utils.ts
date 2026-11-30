
import type { Language, Node } from 'web-tree-sitter';
import type { SymbolModifier } from '../../types.js';

export const FUNCTION_VALUE_TYPES = new Set([
    'arrow_function',
    'function_expression',
    'generator_function',
]);

export const CLASS_VALUE_TYPES = new Set(['class']);

/** Nested declarations counted (not emitted) inside function bodies. */
const LOCAL_DECLARATION_TYPES = [
    'function_declaration',
    'generator_function_declaration',
    'class_declaration',
    'abstract_class_declaration',
];

const MODIFIER_TOKENS: Readonly<Record<string, SymbolModifier>> = {
    async: 'async',
    '*': 'generator',
    static: 'static',
    abstract: 'abstract',
    readonly: 'readonly',
    declare: 'declare',
    override: 'override',
    get: 'get',
    set: 'set',
};

const localDeclarationTypesByLanguage = new WeakMap<Language, string[]>();

export function fieldText(node: Node, fieldName: string): string | null {
    return node.childForFieldName(fieldName)?.text ?? null;
}

export function hasToken(node: Node, token: string): boolean {
    return node.children.some(
        (child) => child !== null && !child.isNamed && child.type === token
    );
}

/**
 * The decoded value of a string literal, or of a template literal without
 * substitutions, as the JavaScript runtime would see it: `"./a\x2fb"` →
 * `./a/b`. Returns null for any other node, including templates with
 * `${…}` substitutions.
 */
export function literalStringValue(node: Node | null): string | null {
    if (!node) {
        return null;
    }

    if (node.type === 'string') {
        return decodeStringBody(unquote(node.text), false);
    }

    if (
        node.type === 'template_string' &&
        !node.namedChildren.some(
            (child) => child?.type === 'template_substitution'
        )
    ) {
        return decodeStringBody(unquote(node.text), true);
    }

    return null;
}

/** Strips the opening quote, and the closing quote when present (it may be missing in broken code). */
function unquote(text: string): string {
    const quote = text[0];

    return text.length >= 2 && text[text.length - 1] === quote
        ? text.slice(1, -1)
        : text.slice(1);
}

const ESCAPE_PATTERN =
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|[\n\r\u2028\u2029])|([0-3][0-7]{0,2}|[4-7][0-7]?)|([^]))/g;

const SINGLE_CHARACTER_ESCAPES: Readonly<Record<string, string>> = {
    n: '\n',
    t: '\t',
    r: '\r',
    b: '\b',
    f: '\f',
    v: '\v',
};

/**
 * Applies ECMAScript string escape rules: `\n`-style escapes, `\xHH`,
 * `\uHHHH`, `\u{H…}`, legacy octal escapes, and line continuations.
 * Template literals additionally normalise CRLF to LF. An escape that
 * cannot be decoded is kept as written.
 */
export function decodeStringBody(body: string, isTemplate: boolean): string {
    const text = isTemplate ? body.replace(/\r\n?/g, '\n') : body;

    return text.replace(
        ESCAPE_PATTERN,
        (match, braced, unicode, hex, lineContinuation, octal, single) => {
            if (braced !== undefined) {
                const codePoint = Number.parseInt(braced, 16);
                return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
            }

            if (unicode !== undefined || hex !== undefined) {
                return String.fromCharCode(Number.parseInt(unicode ?? hex, 16));
            }

            if (lineContinuation !== undefined) {
                return '';
            }

            if (octal !== undefined) {
                return String.fromCharCode(Number.parseInt(octal, 8));
            }

            return SINGLE_CHARACTER_ESCAPES[single] ?? single;
        }
    );
}

/**
 * Member name for symbol naming. String keys and computed keys holding a
 * single string literal are decoded (`'get-all'`, `["get-all"]` → `get-all`).
 * Other names keep their source spelling: `foo`, `#foo`, `1e3`,
 * `[Symbol.iterator]`.
 */
export function propertyName(node: Node | null): string | null {
    if (!node) {
        return null;
    }

    if (node.type === 'string') {
        return literalStringValue(node);
    }

    if (node.type === 'computed_property_name') {
        const inner = node.namedChildren.filter(
            (child) => child !== null && child.type !== 'comment'
        );

        if (inner.length === 1) {
            const literal = literalStringValue(inner[0]!);

            if (literal !== null) {
                return literal;
            }
        }
    }

    return node.text;
}

/**
 * The object and key of `object.key` or `object["key"]`. The key is null for
 * a computed subscript that is not a string literal (`object[name]`).
 */
export function memberAccess(
    node: Node
): { object: Node; key: string | null } | null {
    const object = node.childForFieldName('object');

    if (!object) {
        return null;
    }

    if (node.type === 'member_expression') {
        const property = node.childForFieldName('property');
        return property ? { object, key: property.text } : null;
    }

    if (node.type === 'subscript_expression') {
        return {
            object,
            key: literalStringValue(node.childForFieldName('index')),
        };
    }

    return null;
}

/**
 * Modifier keywords that appear as children of a declaration before
 * `stopAt` (normally the name or parameter list).
 */
export function collectModifiers(
    node: Node,
    stopAt: Node | null
): SymbolModifier[] {
    const modifiers: SymbolModifier[] = [];

    for (const child of node.children) {
        if (!child || (stopAt && child.id === stopAt.id)) {
            break;
        }

        if (child.type === 'accessibility_modifier') {
            const accessibility = child.text as SymbolModifier;

            if (
                accessibility === 'private' ||
                accessibility === 'protected' ||
                accessibility === 'public'
            ) {
                modifiers.push(accessibility);
            }

            continue;
        }

        if (child.type === 'override_modifier') {
            modifiers.push('override');
            continue;
        }

        const modifier = child.isNamed ? undefined : MODIFIER_TOKENS[child.type];

        if (modifier && !modifiers.includes(modifier)) {
            modifiers.push(modifier);
        }
    }

    return modifiers;
}

export function functionModifiers(node: Node): SymbolModifier[] {
    const modifiers = collectModifiers(
        node,
        node.childForFieldName('parameters') ??
            node.childForFieldName('parameter')
    );

    if (
        (node.type === 'generator_function' ||
            node.type === 'generator_function_declaration') &&
        !modifiers.includes('generator')
    ) {
        modifiers.push('generator');
    }

    return modifiers;
}

export function countLocalDeclarations(node: Node | null): number {
    if (!node) {
        return 0;
    }

    const language = node.tree.language;
    let types = localDeclarationTypesByLanguage.get(language);

    if (!types) {
        // Only ask for node types the grammar defines (the JavaScript
        // grammar has no abstract_class_declaration).
        types = LOCAL_DECLARATION_TYPES.filter(
            (type) => language.idForNodeType(type, true) !== null
        );
        localDeclarationTypesByLanguage.set(language, types);
    }

    return node.descendantsOfType(types).length;
}

export function mergeModifiers(
    ...groups: readonly SymbolModifier[][]
): SymbolModifier[] {
    const merged: SymbolModifier[] = [];

    for (const group of groups) {
        for (const modifier of group) {
            if (!merged.includes(modifier)) {
                merged.push(modifier);
            }
        }
    }

    return merged;
}
