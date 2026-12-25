/** What a source file imports, calls and sends, read off its syntax. */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';

const ROOT = process.cwd();

export interface SourceFile {
  /** From the repository root, with `/`. */
  readonly path: string;
  /**
   * The modules it takes values from, statically or not, as repository paths
   * without an extension, and `module#name` for each name it imports.
   */
  readonly modules: ReadonlySet<string>;
  /** The names it calls: `f` of `f()` and of `a.f()`. */
  readonly calls: ReadonlySet<string>;
  /** It uses the global `fetch` for more than the application's own routes. */
  readonly fetches: boolean;
}

function filesUnder(directory: string): string[] {
  return readdirSync(join(ROOT, directory), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx|mjs)$/.test(entry.name))
    .filter((entry) => !entry.name.endsWith('.d.mts') && !entry.name.endsWith('.d.ts'))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter((path) => !path.includes('/dist/')); // built from the files read here
}

/** `./x` and `@/x` as paths from the root; a package keeps its name. */
function moduleName(specifier: string, from: string): string {
  if (specifier.startsWith('@/')) return specifier.slice(2);
  if (!specifier.startsWith('.')) return specifier;
  return relative(ROOT, resolve(ROOT, from, '..', specifier)).replaceAll('\\', '/');
}

/** A request to the application itself: `fetch('/api/…')`. */
function isOwnRoute(argument: ts.Expression | undefined): boolean {
  if (!argument) return false;
  if (ts.isStringLiteralLike(argument)) return argument.text.startsWith('/');
  return ts.isTemplateExpression(argument) && argument.head.text.startsWith('/');
}

/** Whether this `fetch` is the global one used as a value, or called with another address. */
function isGlobalFetch(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return ts.isIdentifier(parent.expression) && parent.expression.text === 'globalThis';
  }
  if (ts.isCallExpression(parent)) {
    return parent.expression === node ? !isOwnRoute(parent.arguments[0]) : true;
  }
  return (
    (ts.isBinaryExpression(parent) && parent.right === node) ||
    ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.initializer === node) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
    ts.isShorthandPropertyAssignment(parent)
  );
}

/** What `text` does, as the file at `path`. */
export function readSource(path: string, text: string): SourceFile {
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const modules = new Set<string>();
  const calls = new Set<string>();
  let fetches = false;
  const add = (specifier: ts.Expression | undefined) => {
    if (specifier && ts.isStringLiteralLike(specifier))
      modules.add(moduleName(specifier.text, path));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typesOnly =
        clause?.isTypeOnly ||
        (clause &&
          !clause.name &&
          named &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every(({ isTypeOnly }) => isTypeOnly));
      if (typesOnly) return;
      add(node.moduleSpecifier);
      if (named && ts.isNamedImports(named)) {
        const from = moduleName((node.moduleSpecifier as ts.StringLiteral).text, path);
        for (const { name, propertyName, isTypeOnly } of named.elements) {
          if (!isTypeOnly) modules.add(`${from}#${(propertyName ?? name).text}`);
        }
      }
      return;
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) add(node.moduleSpecifier);
    if (ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
      if (ts.isIdentifier(callee)) calls.add(callee.text);
      if (ts.isIdentifier(callee) && callee.text === 'require') add(node.arguments[0]);
      if (ts.isPropertyAccessExpression(callee)) calls.add(callee.name.text);
    }
    if (ts.isIdentifier(node) && node.text === 'fetch' && isGlobalFetch(node)) fetches = true;
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { path, modules, calls, fetches };
}

export function readSources(directories: readonly string[]): SourceFile[] {
  return directories
    .flatMap(filesUnder)
    .sort()
    .map((path) => readSource(path, readFileSync(join(ROOT, path), 'utf8')));
}
