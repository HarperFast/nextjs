import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

interface WarnLogger {
	warn?(...args: unknown[]): void;
}

const warnedNoChunks = new Set<string>();

/**
 * The key of the build in `distDirectory`. Undefined, which caches no rendered pages, when the build has no BUILD_ID
 * or cannot be read.
 */
export async function readPageBuildKey(
	distDirectory: string,
	readBuildId: () => string | null,
	logger: WarnLogger
): Promise<string | undefined> {
	try {
		const buildId = readBuildId();
		if (buildId === null) return undefined;
		// No chunks means static files are served from elsewhere (a CDN), so the digest adds nothing to BUILD_ID.
		if (!hasEntries(join(distDirectory, 'static', 'chunks')) && !warnedNoChunks.has(distDirectory)) {
			warnedNoChunks.add(distDirectory);
			logger.warn?.(
				`${distDirectory}/static has no chunks, so rendered pages are keyed by BUILD_ID alone: builds that share a BUILD_ID but not their chunks will share pages`
			);
		}
		return await pageBuildKey(distDirectory, buildId);
	} catch (error) {
		logger.warn?.("Could not identify the build's static files, so its rendered pages are not cached: ", error);
		return undefined;
	}
}

/**
 * Why rendered pages cannot be keyed to the build Next.js loaded, or undefined when they can. `pageKey` was read
 * from `.next` before Next.js loaded its build: a `.next` replaced in between, or a build loaded from another
 * `distDir`, is not the build the key names.
 */
export async function uncachedPagesReason(
	appDirectory: string,
	distDir: string | undefined,
	pageKey: string | undefined,
	rereadPageKey: () => Promise<string | undefined>
): Promise<string | undefined> {
	if (distDir !== undefined && resolve(appDirectory, distDir) !== resolve(appDirectory, '.next')) {
		return `its distDir is ${distDir}, and rendered pages are keyed from .next only`;
	}
	if (pageKey !== undefined && (await rereadPageKey()) !== pageKey) {
		return `.next changed while Next.js loaded it, so the build it serves is not the one its key (${pageKey}) was read from`;
	}
	return undefined;
}

function hasEntries(directory: string): boolean {
	try {
		return readdirSync(directory).length > 0;
	} catch {
		return false;
	}
}

/**
 * `<BUILD_ID>.<digest of the file names under static/>`; why names and not `BUILD_ID` alone is in src/DESIGN.md.
 * Next.js names static files by content hash, so names are read, never contents. A build with no `static` directory
 * (assets moved to a CDN, say) is keyed by its `BUILD_ID` and an empty listing.
 */
export async function pageBuildKey(distDirectory: string, buildId: string): Promise<string> {
	const digest = createHash('sha256');
	for (const file of await listFiles(join(distDirectory, 'static'))) digest.update(`${file}\0`);
	return `${buildId}.${digest.digest('hex').slice(0, 16)}`;
}

/** Every non-directory entry under `directory`, as `/`-separated paths relative to it, in code-unit order. */
async function listFiles(directory: string): Promise<string[]> {
	const files: string[] = [];
	const walk = async (absolute: string, relative: string) => {
		let entries;
		try {
			entries = await readdir(absolute, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT' && relative === '') return;
			throw error;
		}
		for (const entry of entries) {
			const path = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) await walk(join(absolute, entry.name), path);
			else files.push(path);
		}
	};
	await walk(directory, '');
	// Not localeCompare: the order must not depend on the node's locale.
	return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
