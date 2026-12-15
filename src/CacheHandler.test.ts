import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';

import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pageBuildKey } from './pageBuildKey.js';

import {
	cacheInvalidations,
	resetInvalidationStateForTesting,
	useTagsManifestModuleForTesting,
	type TagInvalidation,
} from './cacheInvalidation.cjs';

// Load the handler through `require`, the way Next.js loads it, rather than through ESM interop — a
// default import would bind to `module.exports` itself rather than the class.
const HarperCacheHandler = createRequire(import.meta.url)('./CacheHandler.cjs')
	.default as new (ctx?: { revalidatedTags?: string[]; serverDistDir?: string }) => {
	get(key: string, ctx: unknown): Promise<{ lastModified?: number } | null>;
	set(key: string, data: unknown, ctx: unknown): Promise<void>;
	revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void>;
};

const cacheNamespaces = createRequire(import.meta.url)('./cacheNamespace.cjs') as typeof import('./cacheNamespace.cjs');

const NEXT_CACHE_TAGS_HEADER = 'x-next-cache-tags';
const NEXT_16_MANIFEST = { tagsManifest: new Map(), areTagsStale: () => false };
const NEXT_15_MANIFEST = { tagsManifest: new Map(), isStale: () => false };

interface StoredRecord {
	data: unknown;
	tags?: string[];
	revalidate?: number;
	expire?: number;
	lastModified?: number;
}

/** Tombstone rows the worker would hydrate, and whether that scan is allowed to succeed. */
interface InvalidationStorage {
	tombstones?: Array<{ id: string } & Record<string, unknown>>;
	failSearch?: boolean;
}

const BUILD_ID = 'build-1';

function isSharedRecord(record: StoredRecord): boolean {
	return ['FETCH', 'IMAGE'].includes((record.data as { kind?: string } | undefined)?.kind as string);
}

/**
 * `records` are keyed as Next.js keys them, and stored the way the handler would: a page under the build that wrote
 * it, Data Cache entries under the app alone. Unless `application` is null, the worker serves that one application,
 * built as `BUILD_ID`.
 */
function installDatabases(
	records: Record<string, StoredRecord> = {},
	invalidation: InvalidationStorage = {},
	{ application = 'app' }: { application?: string | null } = {}
) {
	cacheNamespaces.resetCacheNamespacesForTesting();
	if (application !== null) {
		cacheNamespaces.registerCacheNamespace(`/srv/components/${application}`, application, BUILD_ID);
		records = Object.fromEntries(
			Object.entries(records).map(([key, record]) => [
				isSharedRecord(record) ? `${application}:${key}` : `${application}:${BUILD_ID}:${key}`,
				record,
			])
		);
	}
	const puts: Array<{ key: string; value: Record<string, unknown>; context?: { expiresAt?: number } }> = [];
	const invalidationPuts: Array<{ key: string; value: Record<string, unknown> }> = [];

	(globalThis as Record<string, unknown>).databases = {
		harperfast_nextjs: {
			nextjs_isr_cache: {
				expirationMS: 604_800_000,
				async get(key: string) {
					return records[key];
				},
				async put(key: string, value: Record<string, unknown>, context?: { expiresAt?: number }) {
					puts.push({ key, value, context });
					records[key] = { ...(value as unknown as StoredRecord), lastModified: Date.now() };
				},
				search() {
					return (async function* () {})();
				},
			},
			nextjs_use_cache: {
				expirationMS: 604_800_000,
				search() {
					return (async function* () {})();
				},
			},
			nextjs_cache_invalidation: {
				async put(key: string, value: Record<string, unknown>) {
					invalidationPuts.push({ key, value });
				},
				search() {
					if (invalidation.failSearch) {
						return (async function* () {
							throw new Error('storage unavailable');
						})();
					}
					const tombstones = invalidation.tombstones ?? [];
					return (async function* () {
						for (const row of tombstones) yield row;
					})();
				},
				async subscribe() {
					return { on() {} };
				},
			},
		},
	};

	return { puts, invalidationPuts };
}

/** Make reading the tombstones back fail, so this worker's view of them never becomes complete. */
function failTombstoneScan() {
	const { databases } = globalThis as unknown as { databases: Record<string, Record<string, { search(): unknown }>> };
	databases.harperfast_nextjs.nextjs_cache_invalidation.search = () => {
		throw new Error('scan failed');
	};
}

function invalidate(tag: string, fields: Omit<TagInvalidation, 'lapsesAt'>) {
	cacheInvalidations.set(tag, { lapsesAt: Number.MAX_SAFE_INTEGER, ...fields });
}

/** An APP_PAGE value, which Next 16 tag-checks through the header it wrote into the entry. */
function appPage(tags: string[]) {
	return { kind: 'APP_PAGE', headers: { [NEXT_CACHE_TAGS_HEADER]: tags.join(',') } };
}

function fetchValue() {
	return { kind: 'FETCH', data: { body: 'x' }, revalidate: 60 };
}

function pagesValue() {
	return { kind: 'PAGES' };
}

const pageCtx = { kind: 'APP_PAGE' } as never;
const fetchCtx = (tags: string[]) => ({ kind: 'FETCH', tags, softTags: [] }) as never;

describe('HarperCacheHandler per-entry cache lives', () => {
	beforeEach(() => {
		resetInvalidationStateForTesting();
		useTagsManifestModuleForTesting(NEXT_16_MANIFEST);
	});

	it('persists revalidate and expire from the set context', async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();

		await handler.set('/page', appPage([]) as never, {
			cacheControl: { revalidate: 300, expire: 3600 },
		} as never);

		assert.equal(puts.length, 1);
		assert.equal(puts[0].value.revalidate, 300);
		assert.equal(puts[0].value.expire, 3600);
	});

	it("sets the record's Harper expiry from Next's expire", async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();
		const before = Date.now();

		await handler.set('/short', appPage([]) as never, { cacheControl: { revalidate: 60, expire: 3600 } } as never);
		await handler.set('5f1c0d8e', fetchValue() as never, { fetchCache: true, tags: [], cacheControl: { revalidate: 60, expire: 2_592_000 } } as never);
		await handler.set('9a3e77b0', fetchValue() as never, { fetchCache: true, tags: [], cacheControl: { revalidate: 60 } } as never);

		const [short, weeks, none] = puts.map((put) => put.context?.expiresAt);
		assert.ok(short! >= before + 3_600_000 && short! <= Date.now() + 3_600_000);
		assert.ok(weeks! > Date.now() + 604_800_000, 'Data Cache entries are not cut to the 7-day table TTL');
		assert.ok(weeks! <= Date.now() + 31_536_000_000, 'no entry may outlive the year its tombstones are sized for');
		assert.equal(none, undefined);
	});

	it('keeps a rendered entry for its revalidate plus the table TTL, with or without an expire', async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();
		const DAY = 86_400_000;
		const before = Date.now();

		await handler.set('/isr', appPage([]) as never, { cacheControl: { revalidate: 60, expire: 31_536_000 } } as never);
		await handler.set('/route', { kind: 'APP_ROUTE', body: 'x' } as never, { cacheControl: { revalidate: 60, expire: 2_592_000 } } as never);
		// A long revalidate must outlive its stale window, or a busy page blocks on a render instead of serving stale.
		await handler.set('/monthly', appPage([]) as never, { cacheControl: { revalidate: 2_592_000, expire: 31_536_000 } } as never);
		await handler.set('/hourly', appPage([]) as never, { cacheControl: { revalidate: 60, expire: 3600 } } as never);
		// What Next 16 sends for a plain `export const revalidate` page: no `expire`.
		await handler.set('/plain', appPage([]) as never, { cacheControl: { revalidate: 2_592_000 } } as never);
		await handler.set('/static', appPage([]) as never, { cacheControl: { revalidate: false } } as never);
		const after = Date.now();

		const [isr, route, monthly, hourly, plain, staticPage] = puts.map((put) => put.context?.expiresAt);
		assert.equal(staticPage, undefined, 'a page that never revalidates is left to the table');
		for (const [name, at, keep] of [
			['isr', isr!, 7 * DAY + 60_000],
			['route', route!, 7 * DAY + 60_000],
			['monthly', monthly!, 37 * DAY],
			['plain', plain!, 37 * DAY],
		] as const) {
			assert.ok(at >= before + keep && at <= after + keep, `${name}: revalidate + 7 days`);
		}
		assert.ok(hourly! >= before + 3_600_000 && hourly! <= after + 3_600_000, 'a shorter expire is kept as it is');
		assert.equal(puts[0].value.expire, 31_536_000, 'the entry still stores its own expire for Next');
	});

	// An unbounded `expire` is left to the table's own expiration rather than pinned for the year the
	// Int column bounds it to. See entryExpiresAt.
	it("leaves an unbounded expire to the table's expiration, but still stores a usable life", async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();

		await handler.set('4c1d2e9f', fetchValue() as never, { fetchCache: true, tags: [], cacheControl: { revalidate: 60, expire: 0xfffffffe } } as never);

		assert.equal(puts[0].context?.expiresAt, undefined);
		assert.equal(puts[0].value.expire, 31_536_000, 'bounded to fit the Int column');
	});

	it('stores no revalidate when Next supplies false', async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();

		await handler.set('/page', appPage([]) as never, {
			cacheControl: { revalidate: false, expire: 3600 },
		} as never);

		assert.equal(puts[0].value.revalidate, undefined);
	});

	it('withholds an entry that is past its own expire', async () => {
		installDatabases({
			'/page': { data: appPage([]), expire: 60, lastModified: Date.now() - 120_000 },
		});
		const handler = new HarperCacheHandler();

		assert.equal(await handler.get('/page', pageCtx), null);
	});

	it('serves an entry still inside its expire window', async () => {
		installDatabases({
			'/page': { data: appPage([]), expire: 600, lastModified: Date.now() - 1000 },
		});
		const handler = new HarperCacheHandler();

		assert.notEqual(await handler.get('/page', pageCtx), null);
	});

	it('treats a row with no data as a miss rather than serving an empty value', async () => {
		installDatabases({ '/ghost': { data: undefined, lastModified: Date.now() } });
		const handler = new HarperCacheHandler();

		assert.equal(await handler.get('/ghost', pageCtx), null);
	});

	it('records revalidateTag durations in Next terms: stale now, expired later', async () => {
		const { invalidationPuts } = installDatabases();
		const handler = new HarperCacheHandler();
		const before = Date.now();

		await handler.revalidateTag('products', { expire: 60 });

		const [{ value }] = invalidationPuts;
		assert.ok((value.timestamp as number) < before + 1000, 'the invalidation is dated now, not when it expires');
		assert.ok((value.stale as number) >= before);
		assert.ok((value.expired as number) >= before + 60_000);
	});
});

describe('HarperCacheHandler on tag invalidation', () => {
	beforeEach(() => {
		resetInvalidationStateForTesting();
		useTagsManifestModuleForTesting(NEXT_16_MANIFEST);
	});

	it('hands a tag-stale APP_PAGE to Next 16 with its real age, which serves it while regenerating', async () => {
		installDatabases({
			'/page': { data: appPage(['products']), tags: ['products'], lastModified: 1000 },
		});
		invalidate('products', { stale: 2000, at: 2000 });
		const handler = new HarperCacheHandler();

		const result = await handler.get('/page', pageCtx);

		assert.equal(result?.lastModified, 1000, 'a blocking miss here is what an invalidation must not cause');
	});

	it('hands a tag-stale FETCH to Next 16, which tag-checks it against the request tags', async () => {
		installDatabases({
			'/data': { data: fetchValue(), tags: ['products'], lastModified: 1000 },
		});
		invalidate('products', { stale: 2000, at: 2000 });
		const handler = new HarperCacheHandler();

		assert.notEqual(await handler.get('/data', fetchCtx(['products'])), null);
	});

	it('treats every read as a miss until the tombstones have been read back', async () => {
		installDatabases({ '/page': { data: appPage(['products']), tags: ['products'], lastModified: 1000 } });
		failTombstoneScan();
		const handler = new HarperCacheHandler();

		const result = await handler.get('/page', pageCtx);

		assert.equal(result, null, 'an invalidated entry would otherwise be served as fresh');
	});

	it('withholds a tag-stale entry of a kind Next never tag-checks', async () => {
		installDatabases({ '/legacy': { data: pagesValue(), tags: ['products'], lastModified: 1000 } });
		invalidate('products', { stale: 2000, at: 2000 });
		const handler = new HarperCacheHandler();

		assert.equal(await handler.get('/legacy', pageCtx), null, 'Next would otherwise serve it as fresh');
	});

	it('withholds a tag-stale entry on Next 15, whose IncrementalCache does not serve tags stale', async () => {
		useTagsManifestModuleForTesting(NEXT_15_MANIFEST);
		installDatabases({
			'/page': { data: appPage(['products']), tags: ['products'], lastModified: 1000 },
		});
		invalidate('products', { stale: 2000, at: 2000 });
		const handler = new HarperCacheHandler();

		assert.equal(await handler.get('/page', pageCtx), null);
	});

	it('withholds a tag-expired entry', async () => {
		installDatabases({
			'/page': { data: appPage(['products']), tags: ['products'], lastModified: 1000 },
		});
		invalidate('products', { expired: 2000, at: 2000 });
		const handler = new HarperCacheHandler();

		assert.equal(await handler.get('/page', pageCtx), null);
	});

	it('withholds a FETCH whose page path was revalidated, through the soft tags', async () => {
		installDatabases({ '/data': { data: fetchValue(), tags: [], lastModified: 1000 } });
		invalidate('_N_T_/blog', { expired: 2000, at: 2000 });
		const handler = new HarperCacheHandler();

		const result = await handler.get('/data', { kind: 'FETCH', tags: [], softTags: ['_N_T_/blog'] } as never);

		assert.equal(result, null);
	});

	// revalidateTag(tag, 'max') on the fetch cache: an entry written after the invalidation read back
	// as null for the whole year, refetching from origin on every request.
	it('serves a FETCH written after a deferred-expiry invalidation', async () => {
		installDatabases();
		const handler = new HarperCacheHandler();
		await handler.revalidateTag(['posts'], { expire: 31_536_000 });
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handler.set('/f', fetchValue(), { fetchCache: true, tags: ['posts'], cacheControl: { revalidate: 60 } } as never);

		assert.notEqual(await handler.get('/f', fetchCtx(['posts'])), null);
	});

	it('withholds an entry whose tag was revalidated on demand for this request', async () => {
		installDatabases({
			'/page': { data: appPage(['products']), tags: ['products'], lastModified: 1000 },
		});
		const handler = new HarperCacheHandler({ revalidatedTags: ['products'] });

		assert.equal(await handler.get('/page', pageCtx), null, 'on-demand revalidation demands fresh content');
	});

	it('serves a valid entry untouched', async () => {
		installDatabases({
			'/page': { data: appPage(['products']), tags: ['products'], lastModified: 5000 },
		});
		invalidate('products', { expired: 1000, at: 1000 });
		const handler = new HarperCacheHandler();

		const result = await handler.get('/page', pageCtx);

		assert.equal(result?.lastModified, 5000);
	});
});

// What a read must do while the invalidation map is incomplete, and what failing closed must not cost.
describe('HarperCacheHandler reads before the tombstones are loaded', () => {
	beforeEach(() => {
		resetInvalidationStateForTesting();
		useTagsManifestModuleForTesting(NEXT_16_MANIFEST);
	});

	// A swallowed hydration failure leaves the invalidation map empty, which is indistinguishable from
	// "nothing is invalidated" — so the read has to withhold rather than hand Next a stale entry.
	it('does not serve an entry a stored tombstone invalidated', async () => {
		const now = Date.now();
		installDatabases(
			{ '/page': { data: appPage(['products']), tags: ['products'], lastModified: now - 10_000 } },
			{ tombstones: [{ id: 'products', timestamp: now - 5000 }], failSearch: true }
		);
		const handler = new HarperCacheHandler();

		assert.equal(
			await handler.get('/page', pageCtx),
			null,
			'the tombstone could not be read, so a miss is the only safe answer'
		);
	});

	// The same entry, withheld for the ordinary reason rather than because reads stayed closed.
	it('withholds the same entry once the tombstones load', async () => {
		const now = Date.now();
		installDatabases(
			{ '/page': { data: appPage(['products']), tags: ['products'], lastModified: now - 10_000 } },
			{ tombstones: [{ id: 'products', timestamp: now - 5000 }] }
		);
		const handler = new HarperCacheHandler();

		assert.equal(await handler.get('/page', pageCtx), null);
	});

	// Withholding cannot generalise into "miss everything": an entry nothing invalidated still serves.
	it('serves an uninvalidated entry when the scan succeeds', async () => {
		installDatabases({ '/page': { data: appPage([]), tags: [], lastModified: Date.now() } });
		const handler = new HarperCacheHandler();

		assert.notEqual(await handler.get('/page', pageCtx), null);
	});
});

describe('HarperCacheHandler keeps each application\'s entries apart', () => {
	// Next.js keys a page by its source route alone, so every app serving /isr asks for this same key.
	const ISR_KEY = '/route-cache/APP_PAGE/c38585bae9266f2d684c4cd533090fd2a7343508ef724dfe5c9c985af08154be/$/isr';
	const page = (html: string) => ({ ...appPage([]), html });
	const noApplication = { application: null };

	beforeEach(() => {
		resetInvalidationStateForTesting();
		useTagsManifestModuleForTesting(NEXT_16_MANIFEST);
	});
	afterEach(() => cacheNamespaces.resetCacheNamespacesForTesting());

	it("never serves a pull request preview's render to production, or the reverse", async () => {
		installDatabases({}, {}, noApplication);
		cacheNamespaces.registerCacheNamespace('/srv/components/shop', 'shop', 'b1');
		cacheNamespaces.registerCacheNamespace('/srv/components/shop-pr-7', 'shop-pr-7', 'b1');
		const production = new HarperCacheHandler({ serverDistDir: '/srv/components/shop/.next/server' });
		const preview = new HarperCacheHandler({ serverDistDir: '/srv/components/shop-pr-7/.next/server' });

		await preview.set(ISR_KEY, page('preview') as never, pageCtx);
		assert.equal(await production.get(ISR_KEY, pageCtx), null, "production must not serve the preview's render");

		await production.set(ISR_KEY, page('production') as never, pageCtx);
		const fromPreview = (await preview.get(ISR_KEY, pageCtx)) as { value: { html: string } } | null;
		const fromProduction = (await production.get(ISR_KEY, pageCtx)) as { value: { html: string } } | null;
		assert.equal(fromPreview?.value.html, 'preview');
		assert.equal(fromProduction?.value.html, 'production');
	});

	it('finds the application of an app nested in another, of any distDir, and of a directory given unnormalized', async () => {
		const { puts } = installDatabases({}, {}, noApplication);
		cacheNamespaces.registerCacheNamespace('/srv/components/outer/', 'outer', 'b1');
		cacheNamespaces.registerCacheNamespace('/srv/components/outer/inner', 'inner', 'b1');

		await new HarperCacheHandler({ serverDistDir: '/srv/components/outer/inner/build/server' }).set('/a', page('x') as never, pageCtx);
		await new HarperCacheHandler({ serverDistDir: '/srv/components/outer/./.next/server' }).set('/a', page('y') as never, pageCtx);

		assert.deepEqual(
			puts.map((put) => put.key),
			['inner:b1:/a', 'outer:b1:/a']
		);
	});

	it("uses the worker's only application when Next.js passes no serverDistDir", async () => {
		const { puts } = installDatabases({}, {}, noApplication);
		const shop = cacheNamespaces.registerCacheNamespace('/srv/components/shop', 'shop', 'b1');
		cacheNamespaces.registerCacheNamespace('/srv/components/shop-pr-7', 'shop-pr-7', 'b1');
		cacheNamespaces.unregisterCacheNamespace('/srv/components/shop', shop);

		await new HarperCacheHandler().set('/a', page('x') as never, pageCtx);

		assert.equal(puts[0].key, 'shop-pr-7:b1:/a');
	});

	it("leaves a retried load's registration when the earlier load fails afterwards", async () => {
		const { puts } = installDatabases({}, {}, noApplication);
		const failedLoad = cacheNamespaces.registerCacheNamespace('/srv/components/shop', 'shop', 'b1');
		cacheNamespaces.registerCacheNamespace('/srv/components/shop', 'shop', 'b1');
		cacheNamespaces.unregisterCacheNamespace('/srv/components/shop', failedLoad);

		await new HarperCacheHandler({ serverDistDir: '/srv/components/shop/.next/server' }).set('/a', page('x') as never, pageCtx);

		assert.equal(puts[0].key, 'shop:b1:/a');
	});

	it('caches nothing when it cannot tell the application, rather than share a key', async () => {
		const { puts } = installDatabases({}, {}, noApplication);
		const unknownDirectory = new HarperCacheHandler({ serverDistDir: '/elsewhere/.next/server' });
		cacheNamespaces.registerCacheNamespace('/srv/components/one', 'one', 'b1');
		cacheNamespaces.registerCacheNamespace('/srv/components/two', 'two', 'b1');
		const ambiguous = new HarperCacheHandler();

		for (const handler of [unknownDirectory, ambiguous]) {
			await handler.set('/a', page('x') as never, pageCtx);
			assert.equal(await handler.get('/a', pageCtx), null);
		}
		assert.equal(puts.length, 0);
	});

	it("keeps a long route's key under Harper's primary-key limit", async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();
		const longKey = `/route-cache/APP_PAGE/${'a'.repeat(64)}/$/${'segment/'.repeat(240)}`;

		await handler.set(longKey, page('x') as never, pageCtx);

		assert.ok(Buffer.byteLength(puts[0].key, 'utf8') <= 1500);
		assert.equal(((await handler.get(longKey, pageCtx)) as { value: { html: string } } | null)?.value.html, 'x');
	});
});

// HarperFast/nextjs#96: a page entry holds HTML that names the build's JS chunks, which the next build deletes.
describe('HarperCacheHandler keeps each build\'s rendered output apart', () => {
	const page = (html: string, tags: string[] = []) => ({ ...appPage(tags), html });
	const htmlOf = (entry: unknown) => (entry as { value?: { html?: string } } | null)?.value?.html;
	const deploy = (buildKey?: string) => cacheNamespaces.registerCacheNamespace('/srv/components/app', 'app', buildKey);
	const setPage = { cacheControl: { revalidate: 60, expire: 3600 } } as never;
	const setFetch = { fetchCache: true, tags: [] } as never;

	beforeEach(() => {
		resetInvalidationStateForTesting();
		useTagsManifestModuleForTesting(NEXT_16_MANIFEST);
	});
	afterEach(() => cacheNamespaces.resetCacheNamespacesForTesting());

	it("never serves the previous build's page shell to the next build", async () => {
		const { puts } = installDatabases();
		await new HarperCacheHandler().set('/index', page('build-1 shell') as never, setPage);

		deploy('build-2');
		const next = new HarperCacheHandler();

		assert.equal(await next.get('/index', pageCtx), null, "build-1's shell references chunks build-2 no longer has");
		await next.set('/index', page('build-2 shell') as never, setPage);
		assert.equal(htmlOf(await next.get('/index', pageCtx)), 'build-2 shell');
		assert.deepEqual(
			puts.map((put) => put.key),
			['app:build-1:/index', 'app:build-2:/index']
		);
	});

	it("never serves a page between builds that share a BUILD_ID but not their chunks, and shares it when they match", async () => {
		const root = await mkdtemp(join(tmpdir(), 'nextjs-cache-handler-'));
		try {
			const dist = async (name: string, chunk: string) => {
				await mkdir(join(root, name, '.next', 'static', 'chunks'), { recursive: true });
				await writeFile(join(root, name, '.next', 'static', 'chunks', chunk), '');
				return join(root, name, '.next');
			};
			const nodeA = await pageBuildKey(await dist('a', 'layout-46eb.js'), 'deployment-7');
			const nodeB = await pageBuildKey(await dist('b', 'layout-77aa.js'), 'deployment-7');
			const nodeC = await pageBuildKey(await dist('c', 'layout-46eb.js'), 'deployment-7');

			installDatabases();
			deploy(nodeA);
			await new HarperCacheHandler().set('/index', page('node A shell') as never, setPage);

			deploy(nodeB);
			assert.equal(await new HarperCacheHandler().get('/index', pageCtx), null, "node A's shell names a chunk node B lacks");
			deploy(nodeC);
			assert.equal(htmlOf(await new HarperCacheHandler().get('/index', pageCtx)), 'node A shell');
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('finds a build\'s own pages again after a rollback, and the newer build keeps its own', async () => {
		installDatabases();
		await new HarperCacheHandler().set('/index', page('build-1 shell') as never, setPage);
		deploy('build-2');
		await new HarperCacheHandler().set('/index', page('build-2 shell') as never, setPage);

		deploy(BUILD_ID);
		assert.equal(htmlOf(await new HarperCacheHandler().get('/index', pageCtx)), 'build-1 shell');
		deploy('build-2');
		assert.equal(htmlOf(await new HarperCacheHandler().get('/index', pageCtx)), 'build-2 shell');
	});

	it('scopes route handlers and Pages Router entries, including a redirect read back as PAGES', async () => {
		const { puts } = installDatabases();
		const handler = new HarperCacheHandler();
		await handler.set('/api/data', { kind: 'APP_ROUTE', body: 'x' } as never, setPage);
		await handler.set('/legacy', { kind: 'PAGES', html: 'x' } as never, setPage);
		await handler.set('/moved', { kind: 'REDIRECT', props: {} } as never, setPage);

		assert.deepEqual(
			puts.map((put) => put.key),
			['app:build-1:/api/data', 'app:build-1:/legacy', 'app:build-1:/moved']
		);
		assert.notEqual(await handler.get('/moved', { kind: 'PAGES', isFallback: false } as never), null);
		deploy('build-2');
		assert.equal(await new HarperCacheHandler().get('/moved', { kind: 'PAGES', isFallback: false } as never), null);
	});

	it('shares fetch() and unstable_cache data between builds', async () => {
		const { puts } = installDatabases();
		await new HarperCacheHandler().set('5f1c0d8e', fetchValue() as never, setFetch);

		deploy('build-2');

		assert.notEqual(await new HarperCacheHandler().get('5f1c0d8e', fetchCtx([])), null);
		assert.equal(puts[0].key, 'app:5f1c0d8e');
	});

	it("shares Next.js 14's Data Cache, which it reads with kindHint rather than kind", async () => {
		const { puts } = installDatabases();
		await new HarperCacheHandler().set('5f1c0d8e', fetchValue() as never, setFetch);

		deploy('build-2');

		assert.notEqual(await new HarperCacheHandler().get('5f1c0d8e', { kindHint: 'fetch', tags: [], softTags: [] } as never), null);
		assert.equal(puts[0].key, 'app:5f1c0d8e');
	});

	it('shares optimized images between builds', async () => {
		const { puts } = installDatabases();
		const image = { kind: 'IMAGE', etag: 'e', extension: 'webp', revalidate: 60 };
		await new HarperCacheHandler().set('img-key', image as never, { cacheControl: { revalidate: 60 } } as never);

		deploy('build-2');

		assert.notEqual(await new HarperCacheHandler().get('img-key', { kind: 'IMAGE', isFallback: false } as never), null);
		assert.equal(puts[0].key, 'app:img-key');
	});

	it('caches no pages without a build ID, as under next dev, but still caches data', async () => {
		const { puts } = installDatabases({}, {}, { application: null });
		deploy(undefined);
		const handler = new HarperCacheHandler();

		await handler.set('/index', page('dev') as never, setPage);
		await handler.set('5f1c0d8e', fetchValue() as never, setFetch);

		assert.deepEqual(
			puts.map((put) => put.key),
			['app:5f1c0d8e']
		);
		assert.equal(await handler.get('/index', pageCtx), null);
		assert.notEqual(await handler.get('5f1c0d8e', fetchCtx([])), null);
	});

	it("lets one build's revalidateTag reach another build's pages", async () => {
		installDatabases();
		await new HarperCacheHandler().set('/products', page('build-1', ['products']) as never, setPage);
		await new Promise((resolve) => setTimeout(resolve, 5));

		deploy('build-2');
		await new HarperCacheHandler().revalidateTag('products');
		deploy(BUILD_ID);

		assert.equal(await new HarperCacheHandler().get('/products', pageCtx), null, 'a rollback must not revive an invalidated page');
	});
});
