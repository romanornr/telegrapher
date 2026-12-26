import { extname } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Parser, Language, type Node } from 'web-tree-sitter';
import { codeKey, safetyLabel, type CommentBlock } from './comments.ts';
import { markdownProse } from './markdown.ts';

// The language table adapts Vale's newLanguage using node-type lists and directive regexes instead of queries.
// https://github.com/vale-cli/vale/blob/cfb21a4ce87238bcfb44b90e8e0db9e0e91d6c09/internal/lint/code/lang.go
const languages = [
	{ name: 'go', extensions: ['.go'], nodes: ['comment'], directive: /^\/\/(?:nolint|line |extern |export |[a-z0-9]+:[a-z0-9])/ },
	{ name: 'typescript', extensions: ['.ts', '.mts', '.cts'], nodes: ['comment'], directive: /^\/[/*]\s*(?:oxlint|eslint|@ts-|#region|#endregion)/ },
	{ name: 'tsx', extensions: ['.tsx'], nodes: ['comment'], directive: /^\/[/*]\s*(?:oxlint|eslint|@ts-|#region|#endregion)/ },
	{ name: 'javascript', extensions: ['.js', '.jsx', '.mjs', '.cjs'], nodes: ['comment'], directive: /^\/[/*]\s*(?:oxlint|eslint|@ts-|#region|#endregion)/ },
	{ name: 'rust', extensions: ['.rs'], nodes: ['line_comment', 'block_comment'], directive: /^\/\/(?:@|(?:\[[\w,-]+\])?~| ?ignore-tidy-| (?:compile-flags|error-pattern):)/ },
];
const grammars = new Map<string, Language | Error>();
let initializationError: string | null = null;
try { await Parser.init(); } catch (error) { initializationError = error instanceof Error ? error.message : String(error); }

// Demand loading follows Neovim's language.add. Failures also stay cached until process restart.
// The public loadSync API keeps extraction synchronous after the shared runtime initializes.
// https://github.com/neovim/neovim/blob/f505b0636e0e0010f0bc13de0cd6d0978033ccb3/runtime/lua/vim/treesitter/language.lua
function grammarFor(name: string): Language {
	let grammar = grammars.get(name);
	if (grammar === undefined) {
		try {
			if (initializationError !== null) throw new Error(initializationError);
			const path = fileURLToPath(new URL(`../../vendor/grammars/tree-sitter-${name}.wasm`, import.meta.url));
			grammar = Language.loadSync(new WebAssembly.Module(readFileSync(path)));
		} catch (error) {
			grammar = new Error(`Cannot load ${name} grammar: ${error instanceof Error ? error.message : String(error)}`);
		}
		grammars.set(name, grammar);
	}
	if (grammar instanceof Error) throw grammar;
	return grammar;
}

export function supported(path: string): boolean {
	return languages.some(language => language.extensions.includes(extname(path)));
}
export type Exclusion = { line: number; endLine: number; reason: string };
export type ParseWarning = { line: number; endLine: number; reason: string };
export type Extraction = { comments: CommentBlock[]; exclusions: Exclusion[]; parseError: boolean; commentError: boolean; warnings: ParseWarning[] };

function kindOf(node: Node, rust: boolean, trailing: boolean): CommentBlock['kind'] {
	if (trailing) return 'trailing';
	const raw = node.text;
	if (rust) {
		if (node.childForFieldName('inner')) return 'doc_inner';
		if (node.childForFieldName('outer')) return 'doc_outer';
	} else if (/^\/\*\*(?!\/)/.test(raw)) return 'doc';
	return raw.startsWith('//') ? 'line' : 'block';
}

// Adapt rustc's beautify_doc_string and unindent_doc_fragments to record offsets while stripping margins.
// https://github.com/rust-lang/rust/blob/4fe83d837d4fb63f0c49e9bf5c74ea07cb8ced25/compiler/rustc_ast/src/util/comments.rs#L35-L126
// https://github.com/rust-lang/rust/blob/4fe83d837d4fb63f0c49e9bf5c74ea07cb8ced25/compiler/rustc_resolve/src/rustdoc.rs#L104-L169
function rustdocMargins(lines: string[], marker: number, lineComment: boolean): number[] {
	const starts = lines.map((line, index) => lineComment ? line.indexOf('/') + marker : index === 0 ? marker : 0);
	if (!lineComment) {
		const body = lines.slice(1).filter(line => line.trim() !== '');
		const gutter = /^[ \t]*\*(?=[ *\r]|$)/.exec(body[0] ?? '')?.[0];
		if (gutter && body.every(line => line.startsWith(gutter))) starts.fill(gutter.length, 1);
	}
	let indent = Infinity;
	for (const [index, line] of lines.entries()) {
		const body = line.slice(starts[index]);
		if (body.trim() !== '') indent = Math.min(indent, body.search(/[^ \t]/));
	}
	return Number.isFinite(indent) ? starts.map(start => start + indent) : starts;
}

function clean(raw: string, start: number, docOffset?: number): { text: string[]; sourceMap: number[] } {
	const text: string[] = [];
	const sourceMap: number[] = [];
	let offset = 0;
	const lineComment = raw.startsWith('//');
	const rawLines = (lineComment ? raw : raw.replace(/\*\/$/, '')).split('\n');
	const margins = docOffset === undefined ? undefined : rustdocMargins(rawLines, docOffset, lineComment);
	for (const [index, original] of rawLines.entries()) {
		let right = original.replace(/\r$/, '').length;
		const prefix = lineComment ? /^\s*\/\/+(?:!)? ?/ : index === 0 ? /^\/\*(?:[*!])? ?/ : /^\s*\*(?!\/) ?/;
		const left = margins?.[index] ?? prefix.exec(original)?.[0].length ?? 0;
		while (right > left && /\s/.test(original[right - 1] ?? '')) right--;
		if (text.length > 0) sourceMap.push(start + offset - 1);
		text.push(original.slice(left, Math.max(left, right)));
		for (let i = left; i < right; i++) sourceMap.push(start + offset + i);
		offset += original.length + 1;
	}
	while (text[0] === '') { text.shift(); sourceMap.splice(0, 1); }
	while (text.at(-1) === '') { text.pop(); sourceMap.pop(); }
	return { text, sourceMap };
}

// Only arguments after cfg_attr's condition declare attributes.
function hasDocAssignment(node: Node): boolean {
	const tokens = node.children.filter(child => !child.isExtra);
	return tokens.some((name, index) => {
		if (index > 0 && tokens[index - 1].type !== ',') return false;
		const next = tokens[index + 1];
		if (name.text === 'doc') return next?.type === '=';
		return name.text === 'cfg_attr' && next?.type === 'token_tree' && hasDocAssignment(next);
	});
}

// Tree-sitter Rust truncates block comment characters to eight bits.
// Mask lookalikes for !, * and / without changing UTF-16 offsets.
function rustInput(content: string): string {
	if (!content.includes('/*')) return content;
	return content.replace(/[^\x00-\xff]/gu, char => {
		const byte = (char.codePointAt(0) ?? 0) & 0xff;
		if (byte !== 0x21 && byte !== 0x2a && byte !== 0x2f) return char;
		return char.length === 1 ? '\u0100' : '\u{10000}';
	});
}

// Tree-sitter Rust misses nested openers after consecutive slashes.
// Start only at parsed blocks to preserve strings and line comments.
function nestedBlockInput(input: string, root: Node): string {
	const tokens = /\*\/|\/+\*?/g;
	let result = '';
	let copied = 0;
	for (const node of root.descendantsOfType('block_comment')) {
		if (node.startIndex < tokens.lastIndex || !node.text.includes('//*')) continue;
		tokens.lastIndex = node.startIndex;
		let depth = 0;
		for (let match; (match = tokens.exec(input));) {
			const token = match[0];
			if (token === '*/') {
				if (--depth === 0) break;
			} else if (token.endsWith('*')) {
				depth++;
				if (token.length === 2) continue;
				result += input.slice(copied, match.index) + '/*'.padStart(token.length);
				copied = tokens.lastIndex;
			}
		}
		if (depth > 0) break;
	}
	return result + input.slice(copied);
}

export function extractComments(path: string, content: string): Extraction {
	const language = languages.find(language => language.extensions.includes(extname(path)));
	if (!language) throw new Error(`Unsupported language: ${path}`);
	const rust = language.name === 'rust';
	const grammar = grammarFor(language.name);
	const parser = new Parser();
	try {
		parser.setLanguage(grammar);
		const input = rust ? rustInput(content) : content;
		let tree = parser.parse(input);
		try {
			if (tree && rust && input.includes('//*')) {
				const adjusted = nestedBlockInput(input, tree.rootNode);
				if (input !== adjusted) {
					const corrected = parser.parse(adjusted);
					tree.delete();
					tree = corrected;
				}
			}
			if (!tree) throw new Error(`Parser produced no tree for ${path}`);
			const lines = content.split('\n');
			const following: string[][] = [];
			const keys: string[][] = [];
			following[lines.length] = [];
			keys[lines.length] = [];
			for (let index = lines.length - 1; index >= 0; index--) {
				const line = lines[index];
				following[index] = line.trim() === '' ? following[index + 1] : [line, ...following[index + 1]].slice(0, 12);
				const key = codeKey([line]);
				keys[index] = key.length === 0 ? keys[index + 1] : [...key, ...keys[index + 1]].slice(0, 40);
			}
			const firstCode = tree.rootNode.namedChildren.find(node => !language.nodes.includes(node.type) && !['package_clause', 'shebang', 'hash_bang_line'].includes(node.type));
			const nodes = tree.rootNode.descendantsOfType(language.nodes).filter(node => !node.parent || !language.nodes.includes(node.parent.type));
			// Grouping adapts Vale's coalesce, requiring the same Rust kind and containing syntax.
			// https://github.com/vale-cli/vale/blob/cfb21a4ce87238bcfb44b90e8e0db9e0e91d6c09/internal/lint/code/comments.go
			const groups: { node: Node; end: number; kind: CommentBlock['kind']; attachment: string; column: number; reason: string | null; endRow: number }[] = [];
			for (const node of nodes) {
				const raw = content.slice(node.startIndex, node.endIndex).replace(/\r?\n$|\r$/, '');
				const end = node.startIndex + raw.length;
				const endRow = node.startPosition.row + raw.split('\n').length - 1;
				const before = (lines[node.startPosition.row] ?? '').slice(0, node.startPosition.column);
				const column = before.replace(/^\uFEFF/, '').length;
				const trailing = before.trim() !== '';
				const kind = kindOf(node, rust, trailing);
				const reason = trailing ? 'trailing comment' : language.directive.test(raw) ? 'tool directive' : /Licensed under|SPDX-License-Identifier/.test(raw) ? 'licence notice' : null;
				const attachment = `${node.parent?.type ?? 'root'}:${node.parent?.startIndex ?? 0}`;
				const previous = groups.at(-1);
				if (previous && raw.startsWith('//') && previous.node.text.startsWith('//') && kind !== 'trailing' && previous.kind === kind && previous.attachment === attachment && previous.column === column && previous.reason === reason && previous.endRow + 1 === node.startPosition.row) { previous.end = end; previous.endRow = endRow; }
				else groups.push({ node, end, kind, attachment, column, reason, endRow });
			}
			const comments: CommentBlock[] = [];
			const exclusions: Exclusion[] = [];
			for (const group of groups) {
				const start = group.node.startIndex;
				const raw = content.slice(start, group.end);
				const line = group.node.startPosition.row + 1;
				const endLine = line + raw.split('\n').length - 1;
				const doc = rust ? group.node.childForFieldName('doc') : null;
				const cleaned = clean(raw, start, doc ? doc.startIndex - start : undefined);
				const reason = group.reason ?? (cleaned.text.length === 0 ? 'empty comment' : null);
				if (reason) { exclusions.push({ line, endLine, reason }); continue; }
				const rustdoc = group.kind === 'doc_outer' || group.kind === 'doc_inner';
				const markdown = rustdoc ? markdownProse(cleaned.text.join('\n')) : { prose: cleaned.text, ranges: [], protectedText: [] };
				const proseRanges = markdown.ranges.map(range => ({ start: cleaned.sourceMap[range.start] ?? start, end: (cleaned.sourceMap[range.end - 1] ?? start) + 1 }));
				const safety = rust && safetyLabel(cleaned.text, { rustdoc, sourceMap: cleaned.sourceMap, proseRanges }) !== undefined;
				const seenCode = firstCode !== undefined && firstCode.startIndex < start;
				// Match Rust comments across edits to outer attributes.
				// Keep cfg gates to distinguish identical items on different targets.
				let codeLine = endLine;
				if (rust && keys[endLine][0]?.startsWith('#[')) {
					let next = group.node.nextNamedSibling;
					while (next && (next.type === 'attribute_item' || language.nodes.includes(next.type))) {
						if (next.type === 'attribute_item' && next.firstNamedChild?.firstNamedChild?.text === 'cfg') break;
						next = next.nextNamedSibling;
					}
					if (next) codeLine = next.startPosition.row;
				}

				comments.push({ path, line, endLine, kind: group.kind, overview: !seenCode, goName: language.name === 'go' ? /^(?:func (?:\([^)]*\) )?|type |const |var )([\p{L}_][\p{L}\p{N}_]*)/u.exec(lines[endLine]?.trim() ?? '')?.[1] ?? null : null,
					text: cleaned.text, size: endLine - line + 1, codeAfter: following[endLine].join('\n'), codeKey: keys[codeLine], folder: path.split('/').at(-2) ?? '',
					raw, startIndex: start, endIndex: group.end, sourceMap: cleaned.sourceMap, attachment: group.attachment, rustdoc, safety,
					prose: markdown.prose, proseRanges, protectedText: markdown.protectedText });
			}
			if (rust) for (const attribute of tree.rootNode.descendantsOfType('attribute')) {
				const node = attribute.parent;
				if (node && hasDocAssignment(attribute)) exclusions.push({ line: node.startPosition.row + 1, endLine: node.endPosition.row + 1, reason: 'attribute-based documentation is not supported' });
			}
			const errors: Node[] = [];
			if (tree.rootNode.hasError) {
				const pending = [tree.rootNode];
				while (pending.length > 0) {
					const node = pending.pop();
					if (!node) break;
					if (node.isError || node.isMissing) errors.push(node);
					for (const child of node.children) if (child.hasError || child.isMissing) pending.push(child);
				}
			}
			const commentError = errors.some(error =>
				(rust && error.children.some(child => child.type === '/*')) ||
				nodes.some(node => error.startIndex < node.endIndex && error.endIndex > node.startIndex)
			) || (rust && tree.rootNode.hasError && nodes.some(node => node.hasError));
			const warnings = errors.map(node => ({ line: node.startPosition.row + 1, endLine: node.endPosition.row + 1, reason: 'Source syntax recovered outside comment ranges' }));
			return { comments, exclusions, parseError: tree.rootNode.hasError, commentError, warnings };
		} finally {
			tree?.delete();
		}
	} finally {
		parser.delete();
	}
}

export function findComments(path: string, content: string): CommentBlock[] {
	return extractComments(path, content).comments;
}
