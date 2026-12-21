import { readFile, realpath, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import ts from 'typescript';
import type { Candidate, FileMeasures } from '../types.ts';

type Ranked = Omit<Candidate, 'issues'>;
type RankedFunction = Ranked['functions'][number];

const skippedDirectory = /(?:^|\/)(?:__generated__|generated|node_modules|vendor|dist|build|coverage|test|tests|__tests__|__mocks__)(?:\/|$)/i;
const skippedSuffix = /\.(?:d|test|spec|generated|gen)\.(?:[cm]?ts|tsx)$/i;
const generatedMarker = /@generated\b|\b(?:auto[- ]?generated|generated (?:by|from|file|code)|do not edit)\b/i;
const ioModule = /^(?:node:)?(?:fs|fs-extra|net|http|https|http2|tls|dns|dgram|child_process|cluster|worker_threads|readline|repl|tty|timers|process|crypto|sqlite|node-fetch|undici|axios|got)(?:\/|$)/;
const ambientEffects = new Set([
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'localStorage', 'sessionStorage', 'indexedDB',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'console', 'process', 'document',
]);
const ambientMembers = new Set(['Math.random', 'Date.now', 'performance.now', 'crypto.randomUUID', 'crypto.getRandomValues']);
const globalObjects = new Set(['globalThis', 'global', 'window', 'self']);

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function eligiblePath(file: string, exclude: string[]): boolean {
  return /\.(?:[cm]?ts|tsx)$/.test(file)
    && !/[\\:]/.test(file)
    && !Array.from(file).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    && file.split('/').every(part => part && part !== '.' && part !== '..')
    && !skippedDirectory.test(file)
    && !skippedSuffix.test(file)
    && !exclude.some(pattern => posix.matchesGlob(file, pattern));
}

async function readSource(root: string, file: string): Promise<string | undefined> {
  try {
    const expected = join(root, file);
    const actual = await realpath(expected);
    // Do not rank paths that lead through symlinks, including links to another repo.
    if (actual !== expected || !(await stat(actual)).isFile()) return undefined;
    return await readFile(actual, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].some(code => code === error.code)) {
      return undefined; // The checked out sources may have moved since the analysis.
    }
    throw error;
  }
}

function generated(source: ts.SourceFile): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, source.languageVariant, source.text);
  for (let kind = scanner.scan(); kind >= ts.SyntaxKind.FirstTriviaToken && kind <= ts.SyntaxKind.LastTriviaToken; kind = scanner.scan()) {
    if ((kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia)
      && generatedMarker.test(scanner.getTokenText())) return true;
  }
  return false;
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)
    || ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

function ambientPath(expression: ts.Expression, checker: ts.TypeChecker): string[] | undefined {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    return checker.resolveName(node.text, node, ts.SymbolFlags.Value, true) ? undefined : [node.text];
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const part = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
    const base = part === undefined ? undefined : ambientPath(node.expression, checker);
    if (base && part !== undefined) return [...base, part];
  }
  return undefined;
}

function effectPath(parts: string[] | undefined): string[] {
  return parts?.[0] && globalObjects.has(parts[0]) ? parts.slice(1) : parts ?? [];
}

// A file-level heuristic, not a proof of purity: referenced local modules are not traversed.
function usesEffects(source: ts.SourceFile, checker: ts.TypeChecker): boolean {
  function visit(node: ts.Node): true | undefined {
    if (ts.isTypeNode(node)) return undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
      if (!typeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)
        && ioModule.test(node.moduleSpecifier.text)) return true;
    }
    if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteralLike(node.moduleReference.expression) && ioModule.test(node.moduleReference.expression.text)) return true;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const path = effectPath(ambientPath(node.expression, checker)).join('.');
      if (path === 'Date' && (ts.isCallExpression(node) || !node.arguments?.length)) return true;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || path === 'require') {
        const specifier = node.arguments?.[0];
        if (!specifier || !ts.isStringLiteralLike(specifier) || ioModule.test(specifier.text)) return true;
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const parts = effectPath(ambientPath(node, checker));
      if ((parts[0] && ambientEffects.has(parts[0])) || ambientMembers.has(parts.join('.'))) return true;
    }
    if (ts.isIdentifier(node) && ambientEffects.has(node.text)) {
      const parent = node.parent;
      if (!(ts.isPropertyAccessExpression(parent) && parent.name === node)) {
        const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
        if (!symbol) return true;
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const parts = ambientPath(node.initializer, checker);
      for (const binding of node.name.elements) {
        const key = binding.propertyName ?? binding.name;
        if (parts && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
          const path = effectPath([...parts, key.text]);
          if ((path[0] && ambientEffects.has(path[0])) || ambientMembers.has(path.join('.'))) return true;
        }
      }
    }
    return ts.forEachChild(node, visit);
  }
  return visit(source) === true;
}

function inlineFunction(expression: ts.Expression | undefined): ts.Expression | undefined {
  if (!expression) return undefined;
  const node = unwrap(expression);
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node : undefined;
}

function exportedFunctions(source: ts.SourceFile): RankedFunction[] {
  const declarations = new Map<string, ts.Node>();
  const exported = new Map<string, ts.Node>();
  for (const stmt of source.statements) {
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExport = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(stmt) && stmt.body) {
      if (stmt.name) declarations.set(stmt.name.text, stmt);
      const name = isDefault ? 'default' : stmt.name?.text;
      if (isExport && name) exported.set(name, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !inlineFunction(decl.initializer)) continue;
        declarations.set(decl.name.text, decl);
        if (isExport) exported.set(decl.name.text, decl);
      }
    }
  }
  for (const stmt of source.statements) {
    if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && !stmt.moduleSpecifier
      && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        const decl = declarations.get((spec.propertyName ?? spec.name).text);
        if (!spec.isTypeOnly && decl) exported.set(spec.name.text, decl);
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expression = unwrap(stmt.expression);
      const decl = ts.isIdentifier(expression) ? declarations.get(expression.text) : inlineFunction(expression);
      if (decl) exported.set('default', decl);
    }
  }
  return Array.from(exported, ([name, node]): RankedFunction => ({ name, lines: [
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    source.getLineAndCharacterOfPosition(node.getEnd() - 1).line + 1,
  ] })).sort((a, b) => a.lines[0] - b.lines[0] || byName(a.name, b.name));
}

function inspect(file: string, text: string): RankedFunction[] {
  // A compiler host containing only this file lets the checker recognize lexical
  // bindings (including injected dependencies) without reading imports or tsconfig.
  const name = `/${file}`;
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  if (generated(source)) return [];
  const functions = exportedFunctions(source);
  if (!functions.length) return [];
  const program = ts.createProgram([name], { noLib: true, noResolve: true, types: [] }, {
    getSourceFile: path => path === name ? source : undefined,
    getDefaultLibFileName: () => '', getCurrentDirectory: () => '/', getCanonicalFileName: path => path,
    useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', writeFile: () => undefined,
    fileExists: path => path === name, readFile: path => path === name ? text : undefined,
  });
  return program.getSyntacticDiagnostics(source).length || usesEffects(source, program.getTypeChecker()) ? [] : functions;
}

export async function rankCandidates(repoPath: string, measures: FileMeasures[], exclude: string[]): Promise<Ranked[]> {
  const eligible = measures.filter(({ file, uncoveredLines, cognitiveComplexity }) =>
    Number.isFinite(uncoveredLines) && uncoveredLines > 0 && Number.isFinite(cognitiveComplexity)
    && cognitiveComplexity >= 0 && eligiblePath(file, exclude));
  if (!eligible.length) return [];
  const root = await realpath(repoPath);
  const candidates: { candidate: Ranked; score: number }[] = [];
  for (const measure of eligible) {
    const text = await readSource(root, measure.file);
    if (text === undefined) continue;
    const functions = inspect(measure.file, text);
    if (!functions.length) continue;
    candidates.push({ candidate: { ...measure, functions },
      score: measure.uncoveredLines * Math.log2(1 + measure.cognitiveComplexity) });
  }
  return candidates.sort((a, b) => b.score - a.score || byName(a.candidate.file, b.candidate.file)).map(({ candidate }) => candidate);
}
