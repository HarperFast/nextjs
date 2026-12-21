import type { APIRequestContext } from '@playwright/test';
import type { HarperContext } from '@harperfast/integration-testing';
import { fixture } from './fixture.ts';

const { test, expect } = fixture('next-16-caching');

interface ISRCacheRecord {
	id: string;
	lastModified: number;
}

function authHeader(harper: HarperContext): string {
	return `Basic ${Buffer.from(`${harper.admin.username}:${harper.admin.password}`).toString('base64')}`;
}

// Stored ids end with the Next.js key, after the application and, for a rendered entry, its build. Next.js
// response-cache keys are opaque: a route's row is the one whose key is, or ends with `/$` plus, the pathname in
// `normalizePagePath` form (`/` becomes `/index`).
function isCacheKeyForRoute(id: string, pathname: string): boolean {
	const normalized = pathname === '/' ? '/index' : pathname;
	const key = id.slice(id.indexOf(':') + 1);
	return key === normalized || key.endsWith(`/$${normalized}`);
}

// `search_value: '*'` is an unconditional full scan. The table also holds `unstable_cache` fetch
// rows and every other cached route, so callers must filter.
async function getISRCacheRecords(
	request: APIRequestContext,
	harper: HarperContext,
	pathname: string
): Promise<ISRCacheRecord[]> {
	const response = await request.post(harper.operationsAPIURL, {
		headers: { 'Content-Type': 'application/json', 'Authorization': authHeader(harper) },
		data: {
			operation: 'search_by_value',
			database: 'harperfast_nextjs',
			table: 'nextjs_isr_cache',
			search_attribute: 'id',
			search_value: '*',
			get_attributes: ['id', 'lastModified'],
		},
	});

	expect(response.status()).toBe(200);

	const records: ISRCacheRecord[] = await response.json();
	return records.filter((record) => isCacheKeyForRoute(record.id, pathname));
}

test('ISR page serves cached response and revalidates after expiry', async ({ page, harper }) => {
	const url = `${harper.httpURL}/isr`;

	// Warm the cache. The very first render after boot may be a MISS or STALE
	// depending on whether Next.js prerendered the page at build time. We do an
	// initial throw-away request to ensure the page is in the cache before we
	// start asserting behaviour.
	await page.goto(url);

	// ── First cached request ──────────────────────────────────────────────────
	const response1 = await page.goto(url);
	const timestamp1 = await page.getByTestId('timestamp').innerText();

	// Should be a cache HIT (served from the Harper-backed ISR cache).
	expect(response1!.headers()['x-nextjs-cache']).toBe('HIT');

	// ── Second request within revalidation window ─────────────────────────────
	const response2 = await page.goto(url);
	const timestamp2 = await page.getByTestId('timestamp').innerText();

	expect(response2!.headers()['x-nextjs-cache']).toBe('HIT');
	// Content must be identical — the cached page has not been regenerated.
	expect(timestamp1).toBe(timestamp2);

	// ── Wait for the revalidation window to expire (revalidate = 2s) ──────────
	await page.waitForTimeout(2500);

	// ── Stale request ─────────────────────────────────────────────────────────
	// Next.js serves the stale cached page while triggering a background regen.
	const response3 = await page.goto(url);
	const timestamp3 = await page.getByTestId('timestamp').innerText();

	expect(response3!.headers()['x-nextjs-cache']).toBe('STALE');
	// Still the old content while revalidation is in flight.
	expect(timestamp2).toBe(timestamp3);

	// ── Revalidated request ───────────────────────────────────────────────────
	// Background revalidation should have completed; next hit is the fresh page.
	const response4 = await page.goto(url);
	const timestamp4 = await page.getByTestId('timestamp').innerText();

	expect(response4!.headers()['x-nextjs-cache']).toBe('HIT');
	// Content must have changed — the page was regenerated with a new timestamp.
	expect(timestamp3).not.toBe(timestamp4);
});

test('ISR cache record is persisted in Harper', async ({ request, harper }) => {
	// Hit the ISR page so Next.js writes to the cache handler.
	await request.get(`${harper.httpURL}/isr`);
	// Second request ensures the cache is populated (first may be a build-time miss).
	await request.get(`${harper.httpURL}/isr`);

	const records = await getISRCacheRecords(request, harper, '/isr');
	expect(records).toHaveLength(1);

	// lastModified should be a recent Unix timestamp in milliseconds.
	expect(typeof records[0].lastModified).toBe('number');
	expect(records[0].lastModified).toBeGreaterThan(Date.now() - 60_000);
});

test('ISR cache record is updated after revalidation', async ({ request, harper }) => {
	const isrURL = `${harper.httpURL}/isr`;

	// Warm the cache.
	await request.get(isrURL);
	await request.get(isrURL);

	// Capture the initial lastModified timestamp from the DB.
	const before = await getISRCacheRecords(request, harper, '/isr');
	expect(before).toHaveLength(1);
	const lastModifiedBefore = before[0].lastModified;

	// Wait past the revalidation window and trigger a stale response (which
	// kicks off background regeneration).
	await request.get(isrURL); // ensure we have a fresh HIT first
	await new Promise((resolve) => setTimeout(resolve, 2500));
	await request.get(isrURL); // STALE — triggers background regen
	// Give Next.js a moment to complete background regeneration and write to the cache.
	await new Promise((resolve) => setTimeout(resolve, 500));

	// Query again.
	const after = await getISRCacheRecords(request, harper, '/isr');
	expect(after).toHaveLength(1);

	// The record's lastModified timestamp must have advanced.
	expect(after[0].lastModified).toBeGreaterThan(lastModifiedBefore);
});

test('a rendered row is kept for its revalidate plus the table\'s 7 days', async ({ request, harper }) => {
	const SEVEN_DAYS_MS = 604_800_000;
	const REVALIDATE_MS = 2_592_000_000;
	await request.get(`${harper.httpURL}/long-lived`);

	// A read does not extend a Harper row, so the expiry set on write has to cover the page's whole stale window
	// (see the build key paragraph in src/DESIGN.md). The table's own expiration would drop it after 7 days.
	await expect(async () => {
		const response = await request.get(`${harper.httpURL}/IsrRows/`, { headers: { Authorization: authHeader(harper) } });
		expect(response.status()).toBe(200);
		const rows: Array<{ id: string; lastModified: number; expiresAt: number }> = await response.json();
		const row = rows.find(({ id }) => isCacheKeyForRoute(id, '/long-lived'));
		expect(row).toBeDefined();
		const kept = row!.expiresAt - row!.lastModified;
		expect(Math.abs(kept - (REVALIDATE_MS + SEVEN_DAYS_MS))).toBeLessThan(60_000);
	}).toPass({ timeout: 15_000 });
});

test('revalidateTag records the invalidation and regenerates the entry', async ({ request, harper, page }) => {
	const taggedURL = `${harper.httpURL}/tagged`;
	const revalidateURL = `${harper.httpURL}/api/revalidate?tag=test-tag`;

	// Warm the cache.
	await page.goto(taggedURL);
	const nonceBefore = await page.getByTestId('nonce').innerText();

	// Sanity: a second hit returns the cached value (same nonce).
	await page.goto(taggedURL);
	const nonceCached = await page.getByTestId('nonce').innerText();
	expect(nonceCached).toBe(nonceBefore);

	// Trigger revalidateTag('test-tag') via the route handler.
	const revalidateResponse = await request.post(revalidateURL);
	expect(revalidateResponse.status()).toBe(200);

	// The tombstone is what every worker and node compares entries against, so it must outlive every
	// entry it invalidates — those live at most the table's 7 days from their last write.
	// nextjs_cache_invalidation is keyed by the tag itself, so an exact match is correct here.
	const tombstones = await request.post(harper.operationsAPIURL, {
		headers: { 'Content-Type': 'application/json', 'Authorization': authHeader(harper) },
		data: {
			operation: 'search_by_value',
			database: 'harperfast_nextjs',
			table: 'nextjs_cache_invalidation',
			search_attribute: 'id',
			search_value: 'test-tag',
			get_attributes: ['id', 'timestamp', 'expired', 'lapsesAt'],
		},
	});
	const [tombstone] = await tombstones.json();
	expect(tombstone, 'the invalidation left no tombstone').toBeTruthy();
	expect(tombstone.expired).toBe(tombstone.timestamp);
	expect(tombstone.lapsesAt).toBeGreaterThan(tombstone.timestamp + 604_800_000);

	// revalidateTag(tag) with no profile expires the tag, so the entry is regenerated. Polled because the
	// next request can land on a worker the replicated tombstone has not reached yet.
	await expect(async () => {
		await page.goto(taggedURL);
		expect(await page.getByTestId('nonce').innerText()).not.toBe(nonceBefore);
	}).toPass({ timeout: 15_000 });
});

// revalidateTag(tag, 'max'): stale now, expired a year out. Next 16 serves the page stale while it
// regenerates, and the regenerated page is a HIT again — rather than the pre-fix behaviour, where the
// expiry was stored as the stale time and every entry stayed stale (or, for fetches, missing) for a year.
test('revalidateTag with a profile serves the page stale, then a fresh HIT', async ({ request, harper, page }) => {
	const taggedURL = `${harper.httpURL}/tagged`;

	await page.goto(taggedURL);
	const warmed = await page.goto(taggedURL);
	expect(warmed!.headers()['x-nextjs-cache']).toBe('HIT');
	const nonceBefore = await page.getByTestId('nonce').innerText();

	const revalidateResponse = await request.post(`${harper.httpURL}/api/revalidate?tag=test-tag&profile=max`);
	expect(revalidateResponse.status()).toBe(200);

	// Served stale, not expired: somewhere before the new content appears, the old page is served with a
	// STALE header rather than blocking on a render.
	let servedStale = false;
	let regenerated = '';
	await expect(async () => {
		const response = await page.goto(taggedURL);
		regenerated = await page.getByTestId('nonce').innerText();
		if (response!.headers()['x-nextjs-cache'] === 'STALE' && regenerated === nonceBefore) servedStale = true;
		expect(regenerated).not.toBe(nonceBefore);
	}).toPass({ timeout: 15_000 });
	expect(servedStale, 'the page was never served stale while it regenerated').toBe(true);

	await expect(async () => {
		const response = await page.goto(taggedURL);
		expect(response!.headers()['x-nextjs-cache']).toBe('HIT');
		expect(await page.getByTestId('nonce').innerText()).toBe(regenerated);
	}).toPass({ timeout: 15_000 });
});
