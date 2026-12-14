// --- variable card ---
import * as vscode from 'vscode';
import type { GraphNode } from './graphBuilder';
import type { VariableSite, VariableSites } from './types';
import { byPosition, findOccurrences, isMutation, textSites, uniqueLines, type Occurrence } from './variableSites';

/** A language server still indexing can sit on a request; the card falls back rather than hang. */
const PROVIDER_TIMEOUT_MS = 3000;

function withTimeout<T>(work: Thenable<T | undefined>): Promise<T | undefined> {
  return Promise.race([
    Promise.resolve(work).catch(() => undefined),
    new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), PROVIDER_TIMEOUT_MS)),
  ]);
}

function site(doc: vscode.TextDocument, line: number): VariableSite {
  return { file: doc.uri.fsPath, line: line + 1, text: doc.lineAt(line).text.trim() };
}

/** The first definition the server names, as a file and 0-based line. */
async function definitionOf(doc: vscode.TextDocument, at: Occurrence): Promise<VariableSite | undefined> {
  const answer = await withTimeout(vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
    'vscode.executeDefinitionProvider', doc.uri, new vscode.Position(at.line, at.character)));
  const first = answer?.[0];
  if (!first) {
    return undefined;
  }
  const uri = 'targetUri' in first ? first.targetUri : first.uri;
  const range = 'targetUri' in first ? (first.targetSelectionRange ?? first.targetRange) : first.range;
  const target = uri.toString() === doc.uri.toString() ? doc : await vscode.workspace.openTextDocument(uri);
  return site(target, range.start.line);
}

/** Write-kind highlights of the mention, or undefined when the server classifies nothing as a write. */
async function writeHighlights(doc: vscode.TextDocument, at: Occurrence): Promise<Occurrence[] | undefined> {
  const answer = await withTimeout(vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
    'vscode.executeDocumentHighlights', doc.uri, new vscode.Position(at.line, at.character)));
  const writes = (answer ?? []).filter(highlight => highlight.kind === vscode.DocumentHighlightKind.Write);
  // Some servers return only Text-kind highlights: that says nothing about writes, so fall back.
  return writes.length ? writes.map(highlight => ({ line: highlight.range.start.line, character: highlight.range.start.character })) : undefined;
}

/**
 * Where `name` is defined and modified inside `node`, without running anything.
 *
 * Asks the language server first (definition + write highlights), then adds in-place mutations
 * (`x.append(...)`, `x[i] = ...`) by text, since no server reports those as writes. When the server
 * has no answer at all, the whole result comes from a text search and says so.
 */
export async function findVariableSites(node: GraphNode, name: string): Promise<VariableSites> {
  const base = { nodeId: node.id, name };
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.file(node.file));
  } catch (error) {
    return { ...base, modified: [], via: 'text search', error: `Could not open ${node.file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const lines = Array.from({ length: doc.lineCount }, (_, line) => doc.lineAt(line).text);
  const from = Math.max(0, node.line - 1);
  const to = Math.min(doc.lineCount - 1, Math.max(from, node.endLine - 1));
  const python = doc.languageId === 'python' || node.file.endsWith('.py');
  const mentions = findOccurrences(lines, name, from, to, python);
  const text = textSites(lines, name, from, to, python);
  if (!mentions.length) {
    return { ...base, modified: [], via: 'text search' };
  }

  const anchor = text.defined ?? mentions[0];
  const [defined, writes] = await Promise.all([definitionOf(doc, anchor), writeHighlights(doc, anchor)]);
  if (!defined && !writes) {
    // The server answered nothing: not installed, still starting, or no support for this language.
    return {
      ...base,
      ...(text.defined ? { defined: site(doc, text.defined.line) } : {}),
      modified: text.modified.map(at => site(doc, at.line)),
      via: 'text search',
    };
  }

  const inBody = (at: Occurrence) => at.line >= from && at.line <= to;
  const mutations = mentions.filter(at => isMutation(lines[at.line], at.character, name));
  const definedHere = defined && defined.file === doc.uri.fsPath ? defined.line - 1 : undefined;
  const modified = uniqueLines([...(writes ?? text.modified).filter(inBody), ...mutations].sort(byPosition))
    // The definition line is listed as "defined", not again as a modification.
    .filter(at => at.line !== definedHere);
  return {
    ...base,
    ...(defined ? { defined } : text.defined ? { defined: site(doc, text.defined.line) } : {}),
    modified: modified.map(at => site(doc, at.line)),
    via: 'language server',
  };
}
// --- end variable card ---
