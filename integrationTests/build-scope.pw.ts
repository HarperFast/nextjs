import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { startFixture, type FixtureInstance } from './fixture.ts';

// HarperFast/nextjs#96: a rebuilt app read the previous build's page back from nextjs_isr_cache. Its <head> named JS
// chunks the new build had deleted, so the page never hydrated.
const PAGE = '/build-scope';

// Each major tells the handler a page from data in its own way (see `readsBuildOutput` in src/CacheHandler.cts), so
// each is run for real. Only the Next 16 fixture prerenders a partial shell.
//
// A Next 14 server in the process that ran `next build` reads an empty prerender manifest (`NEXT_PHASE` is left at the
// build phase), renders every page dynamically and caches none. Its builds are therefore served by a second start,
// in `prebuilt` mode: the build record may not have reached disk when the first is killed, and without it a plain
// restart builds again.
const FIXTURES = [
	{ name: 'next-14-caching', partialPrerender: false, cachesOnlyAfterRestart: true },
	{ name: 'next-15-caching', partialPrerender: false, cachesOnlyAfterRestart: false },
	{ name: 'next-16-ppr', partialPrerender: true, cachesOnlyAfterRestart: false },
];

interface PageRow {
	id: string;
	lastModified: number;
}

function componentDir(node: FixtureInstance, fixture: string) {
	return join(node.harper.dataRootDir, 'components', fixture);
}

function buildId(node: FixtureInstance, fixture: string) {
	return readFileSync(join(componentDir(node, fixture), '.next', 'BUILD_ID'), 'utf8').trim();
}

async function pageRows(node: FixtureInstance): Promise<PageRow[]> {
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
			get_attributes: ['id', 'lastModified'],
		}),
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as PageRow[]).filter((row) => row.id.endsWith(PAGE));
}

/**
 * The row of the build with this BUILD_ID that holds the page. Rows are keyed `<app>:<BUILD_ID>.<digest>:<key>`, and
 * Next 16.3.8+ wraps the path as `/route-cache/APP_PAGE/<sha>/$<path>`.
 */
function pageRowOf(rows: PageRow[], fixture: string, build: string): PageRow | undefined {
	return rows.find((row) => new RegExp(`^${fixture}:${build}\\.[0-9a-f]{16}:/`).test(row.id));
}

async function getPage(node: FixtureInstance) {
	const response = await fetch(`${node.harper.httpURL}${PAGE}`);
	return { status: response.status, postponed: response.headers.get('x-nextjs-postponed'), html: await response.text() };
}

async function expectPageOfBuild(node: FixtureInstance, mark: string, otherMark: string) {
	const page = await getPage(node);
	expect(page.status).toBe(200);
	expect(page.html).toContain(mark);
	expect(page.html).not.toContain(otherMark);

	const chunks = [...new Set(page.html.match(/\/_next\/static\/[^"'\s]+\.js/g) ?? [])];
	expect(chunks.length).toBeGreaterThan(0);
	for (const chunk of chunks) {
		const response = await fetch(`${node.harper.httpURL}${chunk}`);
		await response.arrayBuffer();
		expect.soft(response.status, chunk).toBe(200);
		expect.soft(response.headers.get('content-type'), chunk).toMatch(/javascript/);
	}
}

test.describe.configure({ timeout: 480_000 });

for (const { name: fixture, partialPrerender, cachesOnlyAfterRestart } of FIXTURES) {
	test(`${fixture}: a rebuilt app serves its own page, and a rollback finds its own again`, async () => {
		const node = await startFixture(fixture);
		try {
			const directory = componentDir(node, fixture);
			const config = join(directory, 'config.yaml');
			const buildingConfig = readFileSync(config, 'utf8');
			const servePrebuilt = () => writeFileSync(config, `${buildingConfig}\n  prebuilt: true\n`);
			if (cachesOnlyAfterRestart) await node.restart(servePrebuilt);
			const mark = join(directory, 'app', 'build-scope', 'build-mark.js');
			const sourceA = readFileSync(mark, 'utf8');
			const savedBuildA = join(node.harper.dataRootDir, 'build-scope-build-a');

			const buildA = buildId(node, fixture);
			const first = await getPage(node);
			expect(first.status).toBe(200);
			if (partialPrerender) expect(first.postponed).toBe('1');
			expect(first.html).toContain('BUILD_MARK_A');
			// The page must actually be in the shared cache, or the rebuild below would prove nothing.
			await expect.poll(async () => pageRowOf(await pageRows(node), fixture, buildA)).toBeDefined();
			const rowA = pageRowOf(await pageRows(node), fixture, buildA)!;

			await node.restart(() => {
				renameSync(join(directory, '.next'), savedBuildA);
				writeFileSync(mark, sourceA.replace('BUILD_MARK_A', 'BUILD_MARK_B'));
				writeFileSync(config, buildingConfig);
			});
			const buildB = buildId(node, fixture);
			expect(buildB).not.toBe(buildA);
			if (cachesOnlyAfterRestart) await node.restart(servePrebuilt);
			expect(buildId(node, fixture)).toBe(buildB);

			await expectPageOfBuild(node, 'BUILD_MARK_B', 'BUILD_MARK_A');

			// Nothing deletes the old build's row: it lapses with its expiry.
			await expect.poll(async () => pageRowOf(await pageRows(node), fixture, buildB)).toBeDefined();
			expect(pageRowOf(await pageRows(node), fixture, buildA)).toEqual(rowA);
			const rowB = pageRowOf(await pageRows(node), fixture, buildB)!;

			// A rollback redeploys build A's own output. `prebuilt` keeps the plugin from building the old source
			// again, which would be a third build rather than a return to the first.
			await node.restart(() => {
				rmSync(join(directory, '.next'), { recursive: true, force: true });
				renameSync(savedBuildA, join(directory, '.next'));
				writeFileSync(mark, sourceA);
				servePrebuilt();
			});
			expect(buildId(node, fixture)).toBe(buildA);

			await expectPageOfBuild(node, 'BUILD_MARK_A', 'BUILD_MARK_B');

			const rows = await pageRows(node);
			expect(pageRowOf(rows, fixture, buildA)).toEqual(rowA);
			expect(pageRowOf(rows, fixture, buildB)).toEqual(rowB);
		} finally {
			await node.stop();
		}
	});
}
