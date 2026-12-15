import type {
	CacheHandler,
	CacheHandlerContext,
	CacheHandlerValue,
} from 'next/dist/server/lib/incremental-cache/index.d.ts';

import type {
	IncrementalCacheValue,
	GetIncrementalFetchCacheContext,
	GetIncrementalResponseCacheContext,
	SetIncrementalFetchCacheContext,
	SetIncrementalResponseCacheContext,
} from 'next/dist/server/response-cache/index.d.ts';

import type { databases as DatabasesType } from 'harper';

import { cacheNamespaceFor, type CacheNamespace } from './cacheNamespace.cjs';
import { toStorageKey } from './storageKey.cjs';
import {
	DEFAULT_CACHE_TTL_MS,
	entryExpiresAt,
	initializeInvalidationSubscription,
	MAX_ENTRY_LIFETIME_MS,
	nextServesStaleTags,
	recordInvalidation,
	tagState,
	toStoredLife,
} from './cacheInvalidation.cjs';

const NEXT_CACHE_TAGS_HEADER = 'x-next-cache-tags';

// Kinds for which Next 16's IncrementalCache itself checks the tags manifest and serves a tag-stale entry
// stale-while-revalidate. For any other kind, or on Next 14/15, an invalidated entry has to be withheld,
// because Next would otherwise serve it as fresh.
const TAG_AWARE_KINDS = new Set(['APP_PAGE', 'APP_ROUTE', 'FETCH']);

// `databases` is a Harper-provided global. Access it lazily so that loading this module from a
// non-Harper context (e.g. a turbopack build worker that resolves the cacheHandler path) does not pull
// in the harper runtime — which would register native worker hooks a second time and crash with
// "Worker creator already registered".
function getDatabases(): typeof DatabasesType | undefined {
	return (globalThis as { databases?: typeof DatabasesType }).databases;
}

function extractTags(
	data: IncrementalCacheValue | null,
	ctx: SetIncrementalFetchCacheContext | SetIncrementalResponseCacheContext
): string[] {
	if (!data) return [];

	// FETCH entries carry tags via ctx.tags (set context) and data.tags.
	if ('fetchCache' in ctx && ctx.fetchCache && 'tags' in ctx && ctx.tags) {
		return ctx.tags;
	}

	// APP_PAGE / APP_ROUTE / PAGES carry tags via the NEXT_CACHE_TAGS_HEADER
	// header that Next.js writes into the cached value.
	const headers = (data as { headers?: Record<string, unknown> }).headers;
	const tagsHeader = headers?.[NEXT_CACHE_TAGS_HEADER];
	if (typeof tagsHeader === 'string' && tagsHeader.length > 0) {
		return tagsHeader
			.split(',')
			.map((tag) => tag.trim())
			.filter(Boolean);
	}

	const dataTags = (data as { tags?: unknown }).tags;
	if (Array.isArray(dataTags)) {
		return dataTags.filter((tag): tag is string => typeof tag === 'string');
	}

	return [];
}

function canServeStale(data: unknown): boolean {
	const value = data as { kind?: string; headers?: Record<string, unknown> } | null;
	if (!value?.kind || !TAG_AWARE_KINDS.has(value.kind) || !nextServesStaleTags()) return false;
	// FETCH entries are tag-checked against the request's own tags; pages only through the header Next
	// wrote into the entry.
	return value.kind === 'FETCH' || typeof value.headers?.[NEXT_CACHE_TAGS_HEADER] === 'string';
}

// Entries Next stores apart from rendered output: `fetch()` / `unstable_cache` data, and (Next 16, with
// `images.customCacheHandler`) optimized images. They are shared by every build of an app, which is what
// a replicated Data Cache is for, and stock Next keeps them across rebuilds too.
const SHARED_KINDS = new Set(['FETCH', 'IMAGE']);

// Next 14 marks Data Cache reads with `kindHint: 'fetch'` rather than `kind`. An unrecognized shape counts as build
// output: a wrong guess then costs a render rather than serving another build's page.
function readsBuildOutput(ctx: unknown): boolean {
	const { kind, kindHint } = (ctx ?? {}) as { kind?: unknown; kindHint?: unknown };
	return !(SHARED_KINDS.has(kind as string) || kindHint === 'fetch');
}

// `set` carries no kind: Next marks Data Cache writes `fetchCache: true`, the flag it splits its own route and fetch
// storage on, and an image only by its value.
function writesBuildOutput(data: unknown, ctx: unknown): boolean {
	if ((ctx as { fetchCache?: unknown } | undefined)?.fetchCache === true) return false;
	return !SHARED_KINDS.has((data as { kind?: string } | null)?.kind as string);
}

// Undefined for build output with no build to scope it to: such an entry is not cached rather than shared between
// builds.
function storageKeyFor(namespace: CacheNamespace, key: string, buildOutput: boolean): string | undefined {
	if (!buildOutput) return toStorageKey(namespace.prefix + key);
	if (namespace.buildPrefix === undefined) return undefined;
	return toStorageKey(namespace.buildPrefix + key);
}

function isExpired(record: { lastModified?: number; expire?: number }): boolean {
	if (typeof record.expire !== 'number' || record.expire <= 0) return false;
	const lastModified = record.lastModified ?? 0;
	return lastModified + record.expire * 1000 < Date.now();
}

export default class HarperCacheHandler implements CacheHandler {
	private revalidatedTags: string[];
	// Tags are not prefixed or scoped to a build: they name data, and applications and builds sharing the data share
	// its invalidations.
	private namespace: CacheNamespace | undefined;

	constructor(ctx?: CacheHandlerContext) {
		this.revalidatedTags = ctx?.revalidatedTags ?? [];
		this.namespace = cacheNamespaceFor(ctx?.serverDistDir);
		void initializeInvalidationSubscription();
	}

	async get(
		key: string,
		ctx: GetIncrementalFetchCacheContext | GetIncrementalResponseCacheContext
	): Promise<CacheHandlerValue | null> {
		const databases = getDatabases();
		if (!databases || this.namespace === undefined) return null;
		const storageKey = storageKeyFor(this.namespace, key, readsBuildOutput(ctx));
		if (storageKey === undefined) return null;
		// A worker that has not read the tombstones back cannot tell an invalidated entry from a fresh one.
		if (!(await initializeInvalidationSubscription())) return null;

		const table = databases.harperfast_nextjs.nextjs_isr_cache;
		const record = await table.get(storageKey);
		if (!record || record.data === undefined) return null;

		// Past its own `expire` the entry is no longer usable at all, regardless of tags.
		if (isExpired(record as { lastModified?: number; expire?: number })) return null;

		const recordTags = Array.isArray(record.tags) ? (record.tags as string[]) : [];
		const ctxTags = [
			...('tags' in ctx && Array.isArray(ctx.tags) ? ctx.tags : []),
			...('softTags' in ctx && Array.isArray(ctx.softTags) ? ctx.softTags : []),
		];
		const tags = [...recordTags, ...ctxTags];

		// An on-demand revalidation for this request is an explicit demand for fresh content.
		if (tags.some((tag) => this.revalidatedTags.includes(tag))) return null;

		const state = tagState(tags, record.lastModified ?? 0);
		if (state === 'expired') return null;
		// Where Next serves a tag-stale entry stale-while-revalidate on its own, hand it over with its real
		// age: a miss here would cost a full blocking render.
		if (state === 'stale' && !canServeStale(record.data)) return null;

		return {
			value: record.data as IncrementalCacheValue | null,
			lastModified: record.lastModified,
		};
	}

	async set(
		key: string,
		data: IncrementalCacheValue | null,
		ctx: SetIncrementalFetchCacheContext | SetIncrementalResponseCacheContext
	): Promise<void> {
		const databases = getDatabases();
		if (!databases || this.namespace === undefined) return;
		const buildOutput = writesBuildOutput(data, ctx);
		const storageKey = storageKeyFor(this.namespace, key, buildOutput);
		if (storageKey === undefined) return;

		const table = databases.harperfast_nextjs.nextjs_isr_cache;
		const tags = extractTags(data, ctx);

		// Persisted so the entry's own `expire` is enforced on every node. See `toStoredLife` for why the
		// values are bounded: a rejected write here is silent — the entry simply never lands.
		const cacheControl = 'cacheControl' in ctx ? ctx.cacheControl : undefined;
		const revalidate = toStoredLife(typeof cacheControl?.revalidate === 'number' ? cacheControl.revalidate : undefined);
		const expire = toStoredLife(cacheControl?.expire);

		const now = Date.now();
		// The raw `expire`, not the stored one: see `entryExpiresAt` on why an unbounded life is left to
		// the table's own expiration rather than pinned for the year `toStoredLife` bounds it to.
		let expiresAt = entryExpiresAt(now, cacheControl?.expire, now);
		// Reads don't extend a row; only a revalidation rewrites it. So a rendered row lives for its `revalidate` plus the
		// table's expiration: long enough to be served stale while it revalidates, even past the table's 7 days, and
		// no longer, since the next deploy orphans it. Next 16 sends no `expire` for a plain `revalidate` page (its
		// `expireTime` only reaches the response header), so this applies whether or not one is set.
		if (buildOutput) {
			const keptUntil = Math.min(now + (revalidate ?? 0) * 1000 + DEFAULT_CACHE_TTL_MS, now + MAX_ENTRY_LIFETIME_MS);
			if (expiresAt !== undefined) expiresAt = Math.min(expiresAt, keptUntil);
			else if (revalidate) expiresAt = keptUntil;
		}
		await table.put(
			storageKey,
			{ data, tags, revalidate, expire },
			expiresAt === undefined ? undefined : ({ expiresAt } as never)
		);
	}

	async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
		const tagList = typeof tags === 'string' ? [tags] : tags;
		await recordInvalidation(tagList, durations);
	}

	resetRequestCache(): void {}
}
