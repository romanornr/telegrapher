import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { extractComments, findComments } from './extract.ts';
import { codeIssues, scopedRewriteIssues } from './comments.ts';

const rust = (body: string) => extractComments('x.rs', body);

test('all five vendored grammars parse their languages and exclude string markers', () => {
	for (const [path, source] of [
		['x.go', 'package x\nvar s = `// not a comment`\n// Explains the choice.\nfunc x() {}'],
		['x.ts', 'const s = `// not a comment`;\n// Explains the choice.\nfunction x() {}'],
		['x.tsx', 'const s = <div>{"// not a comment"}</div>;\n// Explains the choice.\nfunction x() {}'],
		['x.js', 'const s = /\/\//;\n// Explains the choice.\nfunction x() {}'],
		['x.rs', 'const S: &str = r###"// not a comment /* neither */"###;\n// Explains the choice.\nfn x() {}'],
	]) {
		const result = extractComments(path, source);
		assert.equal(result.parseError, false, path);
		assert.deepEqual(result.comments.map(block => block.text), [['Explains the choice.']], path);
	}
});

test('Rust doc markers, blank inner docs, ordinary markers and nested blocks retain their kind', () => {
	const source = '//! Crate docs.\n//!\n//! More docs.\n/*! Inner block. */\n/// Outer docs.\n/** Outer block. */\n//// Ordinary.\n/*** Ordinary block. */\n/**/\n/* Outer /* nested */ remains. */\nfn x() {}';
	const result = rust(source);
	assert.equal(result.parseError, false);
	assert.deepEqual(result.comments.map(block => block.kind), ['doc_inner', 'doc_inner', 'doc_outer', 'doc_outer', 'line', 'block', 'block']);
	assert.deepEqual(result.comments[0]?.text, ['Crate docs.', '', 'More docs.']);
	assert.equal(result.comments[0]?.endLine, 3);
	assert.deepEqual(result.comments.at(-1)?.text, ['Outer /* nested */ remains.']);
	assert.ok(result.exclusions.some(exclusion => exclusion.reason === 'empty comment'));
});

test('Rust block markers stay distinct from Unicode and preserve later comments', () => {
	const source = [
		'const RAW: &str = r###"/* 这是个字符串 */"###;',
		'/*个人 note. */',
		'/*‡ Footnote. */',
		'/* 这是个注释; one. */',
		'/// 描述 🦀.',
		'fn example() {}',
	].join('\r\n');
	const result = rust(source);
	assert.equal(result.parseError, false);
	assert.deepEqual(result.comments.map(block => [block.kind, block.text[0]]), [
		['block', '个人 note.'], ['block', '‡ Footnote.'], ['block', '这是个注释; one.'], ['doc_outer', '描述 🦀.'],
	]);
	for (const block of result.comments) {
		assert.equal(source.slice(block.startIndex, block.endIndex), block.raw);
		assert.equal(block.sourceMap.map(index => source[index]).join(''), block.text[0]);
	}
});

test('Rust nesting handles adjacent slashes without changing real line comments or strings', () => {
	const source = 'const S: &str = "//*";\n//* Ordinary.\n/* a //* b */ c */\n/* a /* b *//* c */ d */\nfn f() {}';
	const result = rust(source);
	assert.equal(result.parseError, false);
	assert.deepEqual(result.comments.map(block => block.raw), ['//* Ordinary.', '/* a //* b */ c */', '/* a /* b *//* c */ d */']);
});

test('a Rust BOM and CRLF do not split comments or extend source ranges', () => {
	const source = '\uFEFF//! Crate docs.\r\n//! More details.\r\n// Ordinary.\r\nfn f() {}';
	const result = rust(source);
	assert.deepEqual(result.comments.map(block => [block.line, block.endLine, block.raw]), [[1, 2, '//! Crate docs.\r\n//! More details.'], [3, 3, '// Ordinary.']]);
	assert.deepEqual(result.comments[0].proseRanges.map(({ start, end }) => source.slice(start, end)), ['Crate docs.', 'More details.']);
});

test('Rust detects unfinished block comments even when the parser only returns an opening token', () => {
	for (const source of ['/* unfinished', 'fn f() {\n/** unfinished\n}', '/* outer /* nested */']) {
		assert.ok(rust(source).commentError, source);
	}
	assert.equal(rust('const TEXT: &str = r"/*";\nfn f() {').commentError, false);
});

test('Rustdoc keeps punctuation after every line marker, including image syntax', () => {
	const source = 'mod api {\r\n    ///Diagram.\r\n    ///![Flow](flow.svg)\r\n    pub struct Flow;\r\n}';
	const [block] = rust(source).comments;
	assert.deepEqual(block.text, ['Diagram.', '![Flow](flow.svg)']);
	assert.deepEqual(block.protectedText, ['![Flow](flow.svg)']);
	assert.equal(block.sourceMap[9], source.indexOf('!'));
});

test('indented Rust block docs retain list markers and relative code indentation', () => {
	const source = ['impl Api {', '    /**', '    Returns 🦀.', '', '    * Callers just wait; then retry.', '', '          wait();', '    */', '    fn wait() {}', '}'].join('\r\n');
	const [block] = rust(source).comments;
	assert.deepEqual(block.text, ['Returns 🦀.', '', '* Callers just wait; then retry.', '', '      wait();']);
	assert.deepEqual(block.prose, ['Returns 🦀.', 'Callers just wait; then retry.']);
	assert.ok(block.protectedText.some(value => value.includes('wait();')));
	assert.deepEqual(block.proseRanges.map(({ start, end }) => source.slice(start, end)), block.prose);
	assert.deepEqual(codeIssues(block).map(issue => issue.rule), ['semicolon', 'not_telegraphic']);
});

test('Rust attributes are code and lint reasons stay outside prose', () => {
	const result = rust('#![allow(dead_code, reason = "just the reason")]\n// Explains the choice.\n#[expect(unused, reason = "really just a reason")]\nfn x() {}');
	assert.equal(result.parseError, false);
	assert.equal(result.comments.length, 1);
	assert.equal(result.comments[0]?.overview, false);
	assert.deepEqual(result.comments[0]?.text, ['Explains the choice.']);
});

test('only Rust doc assignments count as unsupported attribute documentation', () => {
	const result = rust([
		'#![doc = include_str!("README.md")]',
		'#[doc /* explanation */ = "Details."]',
		'#[cfg_attr(unix, cfg_attr(test, doc = r"Details."))]',
		'#[cfg_attr(feature = "log", custom(doc = "setting"))]',
		'#[cfg_attr(doc = "mode", allow(unused))]',
		'#[custom(doc = true)]',
		'#[allow(unused, reason = "doc = ignored")]',
		'fn f() {}',
	].join('\n'));
	assert.equal(result.parseError, false);
	assert.deepEqual(result.exclusions.filter(item => item.reason === 'attribute-based documentation is not supported').map(item => item.line), [1, 2, 3]);
	assert.deepEqual(result.comments, []);
});

test('Rust docs and provenance split, trailing comments and directives are explicit exclusions', () => {
	const result = rust('/// Documents x.\n// Origin follows Vale coalesce.\nfn x() {} // Trailing.\n//@ compile-flags: --test\n// Explains a choice.\nfn y() {}\n#[doc = "Attribute documentation."]\nfn z() {}');
	assert.deepEqual(result.comments.map(block => block.kind), ['doc_outer', 'line', 'line']);
	assert.deepEqual(result.exclusions.map(exclusion => exclusion.reason), ['trailing comment', 'tool directive', 'attribute-based documentation is not supported']);
});

test('Rust compiler test annotations and tidy directives stay out of neighboring prose', () => {
	const result = rust('//[one,two]~^ ERROR expected name\n// ignore-tidy-linelength\n// compile-flags: --test\n// error-pattern: missing\n// Explains why.\nfn f() {}');
	assert.deepEqual(result.exclusions, [{ line: 1, endLine: 4, reason: 'tool directive' }]);
	assert.deepEqual(result.comments.map(block => block.text), [['Explains why.']]);
});

test('grouping requires equal kind, column and containing syntax', () => {
	const result = rust('fn x() {\n // First.\n  // Second.\n}\nfn y() {\n // Third.\n}');
	assert.deepEqual(result.comments.map(block => block.text), [['First.'], ['Second.'], ['Third.']]);
	assert.notEqual(result.comments[0]?.attachment, result.comments[2]?.attachment);
});

test('Rustdoc checks only prose and maps UTF-16 ranges through CRLF and markers', () => {
	const source = ['/// # Safety; just', '///', '/// The é🦀 caller just waits; then retries.', '///', '/// ```rust,no_run', '/// # let hidden = "just; really";', '/// ```', '///', '///     just; indented_code()', '///', '/// <div>just; HTML</div>', '///', '/// | just | really |', '/// | ---- | ------ |', '/// | a;   | b;     |', '///', '/// [target]: https://example.com/just;really', '/// [^note]: just; really', '///', '/// Uses [`Vec::len`] and [the target](https://example.com/just;really).', 'fn x() {}'].join('\r\n');
	const result = rust(source);
	assert.equal(result.parseError, false);
	const block = result.comments[0];
	assert.ok(block);
	assert.deepEqual(codeIssues(block, 'telegram').map(issue => [issue.rule, issue.severity]), [['semicolon', 'warning'], ['not_telegraphic', 'warning']]);
	assert.equal(block.prose.filter(line => line.includes('just')).length, 1);
	assert.ok(block.proseRanges.some(range => source.slice(range.start, range.end) === 'The é🦀 caller just waits; then retries.'));
	assert.equal(block.sourceMap.length, block.text.join('\n').length);
	for (let i = 0; i < block.sourceMap.length; i++) if (block.text.join('\n')[i] !== '\n') assert.equal(source[block.sourceMap[i]], block.text.join('\n')[i]);
	const changed = rust(source.replace('rust,no_run', 'rust,ignore')).comments[0];
	assert.ok(changed);
	assert.ok(scopedRewriteIssues(changed, block, new Set()).some(issue => issue.rule === 'protected_changed'));
});

test('Rustdoc protects intra-doc links without definitions and maps surrounding prose', () => {
	const source = '/// 🦀 Use [Vec], [`Self::send()`] or [the sender][crate::Sender].\r\n/// Callers just wait.\r\nfn send() {}';
	const [block] = rust(source).comments;
	assert.deepEqual(block.protectedText, ['[Vec]', '[`Self::send()`]', '[the sender][crate::Sender]']);
	assert.ok(block.proseRanges.some(range => source.slice(range.start, range.end).startsWith('🦀 Use ')));
	assert.equal(block.prose.join(' ').includes('Sender'), false);
	assert.equal(block.sourceMap[block.text.join('\n').indexOf('just')], source.indexOf('just'));
	for (const change of [source.replace('[Vec]', '[String]'), source.replace('[`Self::send()`]', '`Self::send()`'), source.replace('crate::Sender', 'crate::Other')]) {
		const [after] = rust(change).comments;
		assert.ok(scopedRewriteIssues(after, block, new Set()).some(issue => issue.rule === 'protected_changed'), change);
	}
	const [reworded] = rust(source.replace('just wait', 'wait')).comments;
	assert.deepEqual(scopedRewriteIssues(reworded, block, new Set()), []);
});

test('Rustdoc distinguishes escaped text, Markdown entities and indented examples from links', () => {
	const source = '///Use Vec&lt;T&gt;, \\[just] and [Vec].\n///\n///    just();\nfn f() {}';
	const [block] = rust(source).comments;
	assert.deepEqual(block.protectedText, ['[Vec]', '    just();']);
	assert.ok(block.prose.includes('Use Vec<T>, [just] and '));
	assert.deepEqual(codeIssues(block).map(issue => issue.rule), ['not_telegraphic']);
});

test('Rustdoc compares Markdown structure and keeps inner and outer documentation distinct', () => {
	const [before] = rust('/// # Safety\n/// See [guide](guide.md).\nfn f() {}').comments;
	for (const text of ['/// ## Safety\n/// See [guide](guide.md).', '/// # Safety\n/// See `[guide](guide.md)`.']) {
		const [after] = rust(text + '\nfn f() {}').comments;
		assert.ok(scopedRewriteIssues(after, before, new Set()).some(issue => issue.rule === 'protected_changed'), text);
	}
	const [inner] = rust('//! Describes module.\nfn f() {}').comments;
	for (const marker of ['///', '//']) {
		const [after] = rust(marker + ' Describes module.\nfn f() {}').comments;
		assert.ok(scopedRewriteIssues(after, inner, new Set()).some(issue => issue.rule === 'protected_changed'), marker);
	}
	const [equivalent] = rust('/*! Describes module. */\nfn f() {}').comments;
	assert.deepEqual(scopedRewriteIssues(equivalent, inner, new Set()), []);
});

test('SAFETY inside a Rustdoc example does not change prose checks', () => {
	const [block] = rust('/// Callers just wait.\n///\n/// ```text\n/// SAFETY: sample label\n/// ```\nfn f() {}').comments;
	assert.equal(block.safety, false);
	assert.deepEqual(codeIssues(block).map(issue => issue.rule), ['not_telegraphic']);
});

test('Rust SAFETY labels must stay at the start of their original line', () => {
	const [before] = rust('// SAFETY: Nodes remain pinned.\nunsafe impl Sync for Nodes {}').comments;
	for (const text of ['// Reason SAFETY: Nodes remain pinned.', '// Reason follows.\n// SAFETY: Nodes remain pinned.']) {
		const [after] = rust(text + '\nunsafe impl Sync for Nodes {}').comments;
		const rules = scopedRewriteIssues(after, before, new Set()).map(issue => issue.rule);
		assert.ok(rules.includes('protected_changed'), text);
		assert.ok(rules.includes('safety_rewrite'), text);
	}
});

test('SAFETY preserves articles, connectors, length and shape, with advisory prose only', () => {
	const source = 'fn x() {\n// SAFETY: the length was checked above, so the read stays in bounds.\n// The caller can still own the buffer.\n// Every allocation remains alive.\n// A final precondition also holds.\nunsafe { read(); }\n}';
	const [block] = findComments('x.rs', source);
	assert.ok(block?.safety);
	assert.deepEqual(codeIssues(block, 'telegram'), []);
	const [changed] = findComments('x.rs', source.replace('SAFETY:', 'Reason:'));
	assert.ok(changed);
	assert.ok(scopedRewriteIssues(changed, block, new Set()).some(issue => issue.rule === 'safety_rewrite'));
});

test('vendored grammar checksums and licences match their manifest', () => {
	const manifest: unknown = JSON.parse(readFileSync(new URL('../../vendor/grammars/manifest.json', import.meta.url), 'utf8'));
	assert.ok(Array.isArray(manifest));
	assert.equal(manifest.length, 5);
	for (const entry of manifest) {
		assert.equal(typeof entry.file, 'string');
		assert.match(entry.commit, /^[a-f0-9]{40}$/);
		assert.equal(createHash('sha256').update(readFileSync(new URL(`../../vendor/grammars/${entry.file}`, import.meta.url))).digest('hex'), entry.sha256);
		assert.match(readFileSync(new URL(`../../vendor/grammars/${entry.licenseFile}`, import.meta.url), 'utf8'), /MIT|Permission is hereby granted/);
	}
});
