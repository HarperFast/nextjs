import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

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
