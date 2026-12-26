import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { Nodes } from 'mdast';

export type TextRange = { start: number; end: number };

const protectedNodes = new Set(['heading', 'code', 'inlineCode', 'html', 'definition', 'footnoteDefinition', 'footnoteReference', 'table', 'image', 'imageReference', 'link', 'linkReference']);

export function markdownProse(text: string): { prose: string[]; ranges: TextRange[]; protectedText: string[] } {
	// Rustdoc resolves item names without definitions.
	// Placeholder definitions let Markdown handle escapes, code spans and full reference labels.
	const labels = new Set(text.match(/\[(?:`[^`\[\]\r\n]+`|[\p{ID_Start}_:][\p{ID_Continue}:!@#<>,()-]*)\]/gu) ?? []);
	const prefix = [...labels].map(label => `${label}: #\n\n`).join('');
	const tree = fromMarkdown(prefix + text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
	const prose: string[] = [];
	const ranges: TextRange[] = [];
	const protectedText: string[] = [];
	function walk(node: Nodes): void {
		if (node.position?.start.offset === undefined || node.position.end.offset === undefined) return;
		const start = node.position.start.offset - prefix.length;
		const end = node.position.end.offset - prefix.length;
		if (start < 0) return;
		if (protectedNodes.has(node.type)) {
			protectedText.push(text.slice(start, end));
			return;
		}
		if (node.type === 'text') {
			// Splitting at line breaks keeps comment markers outside prose ranges.
			let offset = start;
			for (const line of text.slice(start, end).split('\n')) {
				if (line.trim() !== '') ranges.push({ start: offset, end: offset + line.length });
				offset += line.length + 1;
			}
			prose.push(...node.value.split('\n').filter(line => line.trim() !== ''));
		}
		if ('children' in node) for (const child of node.children) walk(child);
	}
	for (const node of tree.children) walk(node);
	return { prose, ranges, protectedText };
}
