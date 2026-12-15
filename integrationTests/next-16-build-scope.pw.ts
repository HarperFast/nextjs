import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { startFixture, type FixtureInstance } from './fixture.ts';

// HarperFast/nextjs#96: a rebuilt app read the previous build's PPR shell back from nextjs_isr_cache. Its <head>
// named JS chunks the new build had deleted, so the page never hydrated.
const FIXTURE = 'next-16-ppr';
const PAGE = '/build-scope';

function componentDir(node: FixtureInstance) {
	return join(node.harper.dataRootDir, 'components', FIXTURE);
}

function buildId(node: FixtureInstance) {
	return readFileSync(join(componentDir(node), '.next', 'BUILD_ID'), 'utf8').trim();
}

async function isrRowIds(node: FixtureInstance): Promise<string[]> {
	const { admin, operationsAPIURL } = node.harper;
	const response = await fetch(operationsAPIURL, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: `Basic ${Buffer.from(`${admin.username}:${admin.password}`).toString('base64')}`,
		},
		body: JSON.stringify({
			operation: 'search_by_value',
			database: 'harperfast_nextjs',
			table: 'nextjs_isr_cache',
			search_attribute: 'id',
			search_value: '*',
			get_attributes: ['id'],
		}),
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as Array<{ id: string }>).map((row) => row.id).filter((id) => id.includes(PAGE));
}

/**
 * Whether a row of the build with this BUILD_ID holds this page. Rows are keyed `<app>:<BUILD_ID>.<digest>:<key>`, and
 * Next 16.3.8+ wraps the path as `/route-cache/APP_PAGE/<sha>/$<path>`.
 */
function hasPageRow(ids: string[], build: string): boolean {
	return ids.some((id) => new RegExp(`^${FIXTURE}:${build}\\.[0-9a-f]{16}:/`).test(id) && id.endsWith(PAGE));
}

async function getPage(node: FixtureInstance) {
	const response = await fetch(`${node.harper.httpURL}${PAGE}`);
	return { status: response.status, postponed: response.headers.get('x-nextjs-postponed'), html: await response.text() };
}

test.describe.configure({ timeout: 360_000 });

test("a rebuilt app serves its own page shell, never the previous build's", async () => {
	const node = await startFixture(FIXTURE);
	try {
		const before = buildId(node);
		const first = await getPage(node);
		expect(first.status).toBe(200);
		expect(first.postponed).toBe('1');
		expect(first.html).toContain('BUILD_MARK_A');
		// The shell must actually be in the shared cache, or the rebuild below would prove nothing.
		await expect.poll(async () => (await isrRowIds(node)).length).toBeGreaterThan(0);

		// A deploy: new source, no `.next` from the last build, same database.
		await node.restart(() => {
			rmSync(join(componentDir(node), '.next'), { recursive: true, force: true });
			const mark = join(componentDir(node), 'app', 'build-scope', 'build-mark.js');
			writeFileSync(mark, readFileSync(mark, 'utf8').replace('BUILD_MARK_A', 'BUILD_MARK_B'));
		});
		const after = buildId(node);
		expect(after).not.toBe(before);

		const rebuilt = await getPage(node);
		expect(rebuilt.status).toBe(200);
		expect(rebuilt.html).toContain('BUILD_MARK_B');
		expect(rebuilt.html).not.toContain('BUILD_MARK_A');

		const chunks = [...new Set(rebuilt.html.match(/\/_next\/static\/[^"'\s]+\.js/g) ?? [])];
		expect(chunks.length).toBeGreaterThan(0);
		for (const chunk of chunks) {
			const response = await fetch(`${node.harper.httpURL}${chunk}`);
			await response.arrayBuffer();
			expect.soft(response.status, chunk).toBe(200);
			expect.soft(response.headers.get('content-type'), chunk).toMatch(/javascript/);
		}

		// The new build keeps its own row; the old build's row is left to expire (cleanup is #94's sweep work).
		await expect.poll(async () => hasPageRow(await isrRowIds(node), after)).toBe(true);
		expect(hasPageRow(await isrRowIds(node), before)).toBe(true);
	} finally {
		await node.stop();
	}
});
