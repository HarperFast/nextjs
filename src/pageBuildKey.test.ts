import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { pageBuildKey, readPageBuildKey, uncachedPagesReason } from './pageBuildKey.js';

describe('pageBuildKey', () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'nextjs-page-build-key-'));
	});
	afterEach(async () => {
		if (root) await rm(root, { recursive: true, force: true });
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

describe('readPageBuildKey', () => {
	let root: string;
	let warnings: unknown[][];
	const logger = { warn: (...args: unknown[]) => void warnings.push(args) };
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'nextjs-read-page-build-key-'));
		warnings = [];
	});
	afterEach(async () => {
		if (root) await rm(root, { recursive: true, force: true });
	});

	async function dist(files: string[]): Promise<string> {
		const directory = join(root, '.next');
		await mkdir(directory, { recursive: true });
		for (const file of files) {
			await mkdir(dirname(join(directory, file)), { recursive: true });
			await writeFile(join(directory, file), 'x');
		}
		return directory;
	}

	it('keys a build that has chunks by its BUILD_ID and static files, without a warning', async () => {
		const directory = await dist(['static/chunks/main-9b45.js']);
		assert.strictEqual(await readPageBuildKey(directory, () => 'b1', logger), await pageBuildKey(directory, 'b1'));
		assert.deepStrictEqual(warnings, []);
	});

	it('gives no key, and so caches no pages, when there is no BUILD_ID', async () => {
		assert.strictEqual(await readPageBuildKey(await dist(['static/chunks/main-9b45.js']), () => null, logger), undefined);
		assert.deepStrictEqual(warnings, []);
	});

	it('still keys a build with no chunks, and warns once that BUILD_ID alone tells its builds apart', async () => {
		const directory = await dist(['static/media/font-1a2b.woff2']);
		const key = await readPageBuildKey(directory, () => 'b1', logger);
		assert.match(key ?? '', /^b1\.[0-9a-f]{16}$/);
		assert.strictEqual(await readPageBuildKey(directory, () => 'b1', logger), key);
		assert.strictEqual(warnings.length, 1);
		assert.match(String(warnings[0][0]), /has no chunks/);
	});

	it('gives no key rather than throwing when the static files cannot be listed', async () => {
		// `static` as a file: listing it fails with ENOTDIR, where a missing directory is an empty listing.
		const directory = await dist(['static']);
		assert.strictEqual(await readPageBuildKey(directory, () => 'b1', logger), undefined);
		assert.match(String(warnings.at(-1)?.[0]), /Could not identify the build's static files/);
	});

	it('gives no key rather than throwing when the BUILD_ID cannot be read', async () => {
		const unreadable = () => {
			throw new Error('EACCES');
		};
		assert.strictEqual(await readPageBuildKey(await dist(['static/chunks/main-9b45.js']), unreadable, logger), undefined);
		assert.match(String(warnings.at(-1)?.[0]), /Could not identify the build's static files/);
	});
});

describe('uncachedPagesReason', () => {
	const app = join(tmpdir(), 'app');
	const neverReread = async (): Promise<string | undefined> => assert.fail('the key must not be read again');

	it('finds nothing wrong when Next.js loaded .next and the key reads the same afterwards', async () => {
		for (const distDir of [undefined, '.next', './.next', join(app, '.next')]) {
			assert.strictEqual(await uncachedPagesReason(app, distDir, 'b1.0123456789abcdef', async () => 'b1.0123456789abcdef'), undefined);
		}
	});

	it('names a distDir other than .next, whose build the key was not read from', async () => {
		for (const distDir of ['build', '.next/standalone', join(tmpdir(), 'other', '.next')]) {
			assert.match((await uncachedPagesReason(app, distDir, 'b1.0123456789abcdef', neverReread)) ?? '', /its distDir is /);
		}
		// Without a key there is nothing to turn off, but the reason is still reported.
		assert.match((await uncachedPagesReason(app, 'build', undefined, neverReread)) ?? '', /its distDir is build/);
	});

	it('names a .next that changed while Next.js loaded it', async () => {
		assert.match(
			(await uncachedPagesReason(app, '.next', 'b1.0123456789abcdef', async () => 'b2.fedcba9876543210')) ?? '',
			/\.next changed while Next\.js loaded it.*b1\.0123456789abcdef/
		);
		assert.match((await uncachedPagesReason(app, '.next', 'b1.0123456789abcdef', async () => undefined)) ?? '', /\.next changed/);
	});

	it('does not read the key again when there was none to compare, as when the build has no BUILD_ID', async () => {
		assert.strictEqual(await uncachedPagesReason(app, '.next', undefined, neverReread), undefined);
	});
});
