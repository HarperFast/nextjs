import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Names the build whose rendered pages a handler may read from `nextjs_isr_cache` (#96): `<BUILD_ID>.<digest>`.
 *
 * A cached page names the build's static files: JS chunks, CSS, fonts. It only works where those exact files are
 * served. `BUILD_ID` alone does not promise that, because `generateBuildId` can give two different builds one ID, as
 * when nodes that each run `next build` derive it from a shared deployment ID or commit. So the key also carries a
 * digest of the relative path of every file under `<distDirectory>/static`. Next.js names those files by content hash,
 * so builds with the same files get the same key and share pages, and any difference in the files separates them.
 *
 * Only names are read, never contents, so this costs one directory walk. A build with no `static` directory (assets
 * removed from the server after upload to a CDN, say) is keyed by its `BUILD_ID` and an empty listing.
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
