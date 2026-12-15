import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { pageBuildKey } from './pageBuildKey.js';

describe('pageBuildKey', () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'nextjs-page-build-key-'));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	/** A `.next` holding `files` (paths relative to `.next/static`, each with `content`). */
	async function build(name: string, files: string[], content = 'x'): Promise<string> {
		const dist = join(root, name, '.next');
		for (const file of files) {
			const path = join(dist, 'static', file);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, content);
		}
		await mkdir(dist, { recursive: true });
		return dist;
	}

	const CHUNKS = ['chunks/webpack-93ed.js', 'chunks/main-app-9b45.js', 'chunks/app/layout-46eb.js', 'css/d689.css'];

	it('starts with the BUILD_ID, so an operator can tell which build a row belongs to', async () => {
		const key = await pageBuildKey(await build('a', CHUNKS), 'zKHwy7s1w9EbabhUxw3WI');
		assert.match(key, /^zKHwy7s1w9EbabhUxw3WI\.[0-9a-f]{16}$/);
	});

	it('is the same for two copies of one build, as on nodes deployed with one prebuilt .next', async () => {
		assert.strictEqual(await pageBuildKey(await build('a', CHUNKS), 'b1'), await pageBuildKey(await build('b', CHUNKS), 'b1'));
	});

	it('differs when one BUILD_ID names builds with different chunks (#96 between nodes)', async () => {
		const renamed = CHUNKS.map((file) => file.replace('layout-46eb', 'layout-77aa'));
		assert.notStrictEqual(await pageBuildKey(await build('a', CHUNKS), 'shared-id'), await pageBuildKey(await build('b', renamed), 'shared-id'));
	});

	it('differs when the chunks match but the BUILD_ID does not', async () => {
		const dist = await build('a', CHUNKS);
		assert.notStrictEqual(await pageBuildKey(dist, 'b1'), await pageBuildKey(dist, 'b2'));
	});

	it('reads names only: file contents do not change it', async () => {
		assert.strictEqual(await pageBuildKey(await build('a', CHUNKS, 'one'), 'b1'), await pageBuildKey(await build('b', CHUNKS, 'two'), 'b1'));
	});

	it('does not depend on the order files were written in', async () => {
		assert.strictEqual(await pageBuildKey(await build('a', CHUNKS), 'b1'), await pageBuildKey(await build('b', [...CHUNKS].reverse()), 'b1'));
	});

	it('does not run names together: ab + c is not a + bc', async () => {
		assert.notStrictEqual(await pageBuildKey(await build('a', ['ab', 'c']), 'b1'), await pageBuildKey(await build('b', ['a', 'bc']), 'b1'));
	});

	it('falls back to the BUILD_ID and an empty listing when there is no static directory', async () => {
		const a = await pageBuildKey(await build('a', []), 'b1');
		const b = await pageBuildKey(await build('b', []), 'b1');
		assert.match(a, /^b1\.[0-9a-f]{16}$/);
		assert.strictEqual(a, b);
		assert.notStrictEqual(a, await pageBuildKey(await build('c', CHUNKS), 'b1'));
	});
});
