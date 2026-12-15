// Namespace import, not `import { flushDatabases }`. Harper loads components through a sandboxed VM
// loader where `harper` is a SyntheticModule built from a hardcoded allowlist (getHarperExports in
// harper's security/jsLoader.ts). `flushDatabases` is a documented package export but is not on that
// allowlist, so a named import fails at *link* time with "does not provide an export named
// 'flushDatabases'" — fatal, taking the whole plugin down. A namespace import always links; the
// property is simply undefined where it isn't exposed, which runNextBuild handles.
//
// It *is* defined under `applications.moduleLoader: native`, which bypasses the VM loader and resolves
// the real package. So this has to work both ways, not just on the default loader.
import * as harper from 'harper';
import type { Scope, Config, FilesOption } from 'harper';

import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { withBuildLock, type BuildInfoTable } from './buildLock.js';
import { reloadOnMissingAction } from './actionReload.js';
import { createNextHttpHandler, type NextRequestHandler } from './requestHandoff.js';
import { OLD_BUILD_SWEEP_DELAY_MS, oldBuildSweepEnabled, sweepOtherBuilds } from './buildSweep.js';
import { prebuiltBuildId } from './prebuilt.js';
import { pageBuildKey } from './pageBuildKey.js';

import type NextModule14 from 'next-14';
import type NextBuildModule14 from 'next-14/dist/cli/next-build.d.ts';

import type NextModule15 from 'next-15';
import type NextBuildModule15 from 'next-15/dist/cli/next-build.d.ts';

import type NextModule16 from 'next-16';
import type NextBuildModule16 from 'next-16/dist/cli/next-build.d.ts';

type Bundler = 'webpack' | 'turbopack';

interface NextPluginConfig extends Config {
	buildOnly: boolean;
	cacheDirectory?: string;
	bundler: Bundler;
	dev: boolean;
	// @ts-expect-error
	files?: FilesOption;
	port?: number;
	prebuilt: boolean;
	reloadOnMissingAction: boolean;
	runFirst: boolean;
	securePort?: number;
}

// Bringing this forward from extension since some validation is better than none.
// Eventually can remove when plugins have better option validation from core.
/**
 * Assert that a given option is a specific type, if it is defined.
 */
function assertType(name: string, option: unknown, expectedType: string): void {
	if (option && typeof option !== expectedType) {
		throw new Error(`${name} must be type ${expectedType}. Received: ${typeof option}`);
	}
}

/**
 * Validates and resolve plugin options with sensible defaults.
 */
function resolveConfig(scope: Scope): NextPluginConfig {
	const options = scope.options.getAll();
	if (options === null || Array.isArray(options) || typeof options !== 'object') {
		throw new Error('@harperfast/nextjs plugin options should be a regular object');
	}

	// Environment Variables take precedence
	switch (process.env.HARPER_NEXTJS_MODE) {
		case 'dev':
			options.dev = true;
			break;
		case 'build':
			options.buildOnly = true;
			options.dev = false;
			options.prebuilt = false;
			break;
		case 'prod':
			options.dev = false;
			break;
		default:
			break;
	}

	assertType('buildOnly', options.buildOnly, 'boolean');
	assertType('cacheDirectory', options.cacheDirectory, 'string');
	assertType('bundler', options.bundler, 'string');
	assertType('dev', options.dev, 'boolean');
	assertType('port', options.port, 'number');
	assertType('prebuilt', options.prebuilt, 'boolean');
	assertType('reloadOnMissingAction', options.reloadOnMissingAction, 'boolean');
	assertType('runFirst', options.runFirst, 'boolean');
	assertType('securePort', options.securePort, 'number');

	if (options.bundler && options.bundler !== 'webpack' && options.bundler !== 'turbopack') {
		throw new Error(`bundler must be "webpack" or "turbopack". Received: "${options.bundler}"`);
	}

	// TODO: Remove type casts when we have more proper plugin option validation from core
	return {
		buildOnly: (options.buildOnly as boolean) ?? false,
		cacheDirectory: options.cacheDirectory as string,
		// bundler default is set later in handleApplication() based on the detected Next.js version
		bundler: options.bundler as Bundler,
		dev: (options.dev as boolean) ?? false,
		// @ts-expect-error
		files: options.files,
		port: options.port as number,
		prebuilt: (options.prebuilt as boolean) ?? false,
		reloadOnMissingAction: (options.reloadOnMissingAction as boolean) ?? true,
		runFirst: (options.runFirst as boolean) ?? false,
		securePort: options.securePort as number,
	} satisfies NextPluginConfig;
}

function assertNextApp({ appName, directory, logger }: Scope): boolean {
	logger.debug?.(`Verifying ${directory} is a Next.js application`);

	// Couple options to check if its a Next.js project
	// 1. Check for Next.js config file (next.config.{js|mjs|ts})
	//    - This file is not required for a Next.js project
	// 2. Check package.json for Next.js dependency
	//    - It could be listed in `dependencies` or `devDependencies` (and maybe even `peerDependencies` or `optionalDependencies`)
	//    - Also not required. Users can use `npx next ...`
	// 3. Check for `.next` folder
	//    - This could be a reasonable fallback if we want to support pre-built Next.js apps

	// A combination of options 1 and 2 should be sufficient for our purposes.
	// Known Edge case: app does not have a config and are using `npx` (or something similar) to execute Next.js

	// Check for Next.js Config
	const configExists = ['js', 'mjs', 'ts'].some((ext) => existsSync(join(directory, `next.config.${ext}`)));

	// Check for dependency
	let dependencyExists = false;
	const packageJSONPath = join(directory, 'package.json');
	if (existsSync(packageJSONPath)) {
		const packageJSON = JSON.parse(readFileSync(packageJSONPath, 'utf8'));
		dependencyExists = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(
			(dependencyList) => packageJSON[dependencyList]?.['next']
		);
	}

	if (!configExists && !dependencyExists) {
		logger.fatal?.(
			`Failed to verify ${appName} application as a Next.js project. It is missing both a Next.js config file and the "next" dependency in package.json`
		);

		return false;
	}

	return true;
}

/**
 * Safely attempts to read the `.next/BUILD_ID`.
 *
 * Returns `null` if it does not exist (empty BUILD_ID file or file does not exist)
 */
function getBuildId(scope: Scope) {
	const buildIdPath = join(scope.directory, '.next', 'BUILD_ID');
	try {
		const buildId = readFileSync(buildIdPath, 'utf-8').trim();
		return buildId || null;
	} catch (error) {
		// Ignore ENOENT errors (.next/BUILD_ID does not exist)
		// @ts-expect-error
		if (error.code === 'ENOENT') {
			return null;
		}
		// Otherwise rethrow error
		throw error;
	}
}

const warnedNoChunks = new Set<string>();

function hasEntries(directory: string): boolean {
	try {
		return readdirSync(directory).length > 0;
	} catch {
		return false;
	}
}

/**
 * Undefined caches no rendered pages, as does any error reading the build. Under `next dev` a leftover BUILD_ID from an earlier production
 * build must not be used.
 */
async function getPageBuildKey(scope: Scope, config: NextPluginConfig): Promise<string | undefined> {
	if (config.dev) return undefined;
	try {
		const buildId = getBuildId(scope);
		if (buildId === null) return undefined;
		const distDirectory = join(scope.directory, '.next');
		// No chunks means static files are served from elsewhere (a CDN), so the digest adds nothing to BUILD_ID.
		if (!hasEntries(join(distDirectory, 'static', 'chunks')) && !warnedNoChunks.has(scope.directory)) {
			warnedNoChunks.add(scope.directory);
			scope.logger.warn?.(
				`${distDirectory}/static has no chunks, so rendered pages are keyed by BUILD_ID alone: builds that share a BUILD_ID but not their chunks will share pages`
			);
		}
		return await pageBuildKey(distDirectory, buildId);
	} catch (error) {
		scope.logger.warn?.("Could not identify the build's static files, so its rendered pages are not cached: ", error);
		return undefined;
	}
}

export async function handleApplication(scope: Scope) {
	scope.logger.debug?.(`Handling Next.js Application ${scope.appName} as ${scope.directory}`);
	const config = resolveConfig(scope);

	// TODO: delegate asserting the app to the Next.js build/server functions instead.
	if (!assertNextApp(scope)) {
		return;
	}

	// The original idea here was to use the file change detection mechanism to make rebuilds smarter.
	// Specifically, if the plugin detects application file changes, then it should rebuild immediately
	// and _then_ restart the threads. This would then let the user skip building after threads restart.
	// Unfortunately, with the time based mechanism below I don't think this is as deterministic and must
	// be thought through again. Additionally this was not as simple as originally thought. Unless the user
	// knows to finely tune the `files` option, what exactly should Harper watch automatically? Surely not
	// _everything_ in an application directory. Including things like `node_modules` would be impossible too.
	// So just leave this artifact here for a future feature improvement.

	// // If files for the next.js app change, we want to mark the build as stale and request a restart
	// // this way when the threads restart, and see the existing `.next/BUILD_ID` file, they will still rebuild the app.
	// async function entryHandler (entry: FileEntryEvent | DirectoryEntryEvent) {
	// 	scope.logger.debug?.(`Entry Handler called`, entry)
	// 	await databases.harperfast_nextjs.nextjs_build_info.put(scope.appName, { buildId: null, status: 'stale' });
	// 	scope.requestRestart();
	// }

	// if (config.files) {
	// 	// If the user specified files then use the default handler
	// 	scope.handleEntry(entryHandler);
	// } else {
	// 	// Otherwise define our own.
	// 	scope.handleEntry({
	// 		source: '**/*',
	// 		ignore: ['.next/**/*', 'node_modules/**/*']
	// 	}, entryHandler);
	// }

	const next = importNext(scope);

	// Set the bundler default based on the detected Next.js version if not explicitly configured.
	// Next.js v16 defaults to turbopack; v14 and v15 default to webpack.
	if (!config.bundler) {
		config.bundler = next.version >= 16 ? 'turbopack' : 'webpack';
	}

	if (config.bundler === 'turbopack' && next.version === 14) {
		scope.logger.error?.('Turbopack is not supported for Next.js v14. Falling back to webpack.');
		config.bundler = 'webpack';
	}

	scope.logger.debug?.(`Detected Next.js version: ${next.version}`);

	if (config.prebuilt) {
		// TODO: implement record check to skip-over following checks
		// get record by appName
		// - if it exists && within 500ms(?)
		//   - if success goto serve
		//   - if failure log and return early
		//   - if stale ??? (how do we get here?) (maybe with time-based we don't have stale anymore?)
		// - else continue with below logic
		//   - if valid, write success record and goto serve
		//   - if invalid, throw without recording it

		// Throws on a missing build, so Harper fails the deploy rather than certifying a release that 404s. It records
		// nothing then: the row may still describe the release that is serving.
		const buildId = prebuiltBuildId(scope.directory);
		await databases.harperfast_nextjs.nextjs_build_info.put(scope.appName, { buildId, status: 'success' });
	} else if (!config.dev) {
		// If not prebuilt mode and not dev mode, then proceed to building
		try {
			await build(scope, config, next);

			// In build only we can exit and return early here.
			if (config.buildOnly) {
				scope.logger.info?.('buildOnly mode is enabled, exiting');
				// TODO: should harper expose a like `scope.shutdown()` method or something that "safely" exits?
				process.exit(0);
			}
		} catch (error) {
			// if build fails for any reason
			// mark record as failure, log error, and return
			await databases.harperfast_nextjs.nextjs_build_info.put(scope.appName, { buildId: null, status: 'failure' });
			scope.logger.error?.(`Error building Next.js application ${scope.appName}: `, error);
			return;
		}
	}

	// Opt-in (see oldBuildSweepEnabled). `next dev` has no BUILD_ID, and its entries are not a build's to clear.
	if (!config.dev && oldBuildSweepEnabled()) scheduleOldBuildSweep(scope);

	// Finally, serve the application
	await serve(scope, config, next);
}

type WorkerServer = { workerIndex?: number } | undefined;

/**
 * Clear out "use cache" entries left by earlier builds (see sweepOtherBuilds), once per node — on worker
 * 0 — and only after a rolling restart has had time to reach the other nodes. Where the worker index is
 * not exposed every worker sweeps: repeated work, but deleting an already-deleted entry is harmless.
 */
function scheduleOldBuildSweep(scope: Scope) {
	const buildId = getBuildId(scope);
	if (buildId === null) return;
	const workerIndex =
		(harper as unknown as { server?: WorkerServer }).server?.workerIndex ??
		(globalThis as { server?: WorkerServer }).server?.workerIndex;
	if (workerIndex !== undefined && workerIndex !== 0) return;
	setTimeout(() => {
		sweepOtherBuilds(buildId).catch((error) => {
			scope.logger.error?.('Failed to delete "use cache" entries from earlier builds; they are left to expire: ', error);
		});
	}, OLD_BUILD_SWEEP_DELAY_MS).unref();
}

async function build(scope: Scope, config: NextPluginConfig, next: NextPackage) {
	// Serialize builds across Harper worker threads (see buildLock.ts). `withBuildLock` decides whether
	// this worker builds, reuses a fresh build, or waits for a sibling; it only invokes `runBuild` (and
	// only on the one worker that wins the claim) when a build is actually needed.
	await withBuildLock(scope, {
		getBuildId: () => getBuildId(scope),
		runBuild: () => runNextBuild(scope, config, next),
		table: (harper.databases as unknown as Record<string, Record<string, BuildInfoTable> | undefined>)
			.harperfast_nextjs?.nextjs_build_info,
	});
}

/** Runs `next build` for the detected Next.js version and returns the resulting BUILD_ID. */
async function runNextBuild(scope: Scope, config: NextPluginConfig, next: NextPackage): Promise<string> {
	// Next.js generates static pages using child processes and only a single process can open the
	// RocksDB databases, so force child processes to start Harper in read-only mode. Flush first
	// so child processes can see all committed data. Unset after the build so the server process
	// itself is not permanently locked into read-only mode.
	//
	// The flush is best-effort in both directions: it isn't reachable on every Harper build (see the
	// import comment), and it can fail on a transient storage error. Read-only children still open the
	// databases and replay the on-disk WAL, so a missing flush only risks them not seeing the most
	// recent writes — worth a warning, not worth failing the build. Nothing here may throw: this runs
	// before the try/finally below, so an escaping error would leave HARPER_READONLY set on a thread
	// that goes on serving requests.
	const prevHarperReadonly = process.env.HARPER_READONLY;
	process.env.HARPER_READONLY = 'true';
	if (harper.flushDatabases) {
		try {
			await harper.flushDatabases();
		} catch (error) {
			scope.logger.warn?.('Failed to flush databases before build; static pages may not see the most recent writes: ', error);
		}
	} else {
		scope.logger.warn?.(
			'harper.flushDatabases is unavailable, so the pre-build flush was skipped and statically generated pages ' +
				'may not see recently written data. Harper only exposes it to components under the native module ' +
				'loader; set `applications.moduleLoader: native` in harperdb-config.yaml to enable the flush, at the ' +
				'cost of per-application tagged logging and config.'
		);
	}

	// --expose-internals is set in Harper's worker execArgv but is not allowed in NODE_OPTIONS.
	// Next.js reads process.execArgv to forward flags to its own child workers via NODE_OPTIONS,
	// which causes Node to reject the build worker. Strip it before building and restore after.
	const exposeInternalsIdx = process.execArgv.indexOf('--expose-internals');
	if (exposeInternalsIdx !== -1) process.execArgv.splice(exposeInternalsIdx, 1);

	try {
		switch (next.version) {
			case 14:
				await next.build(
					{
						lint: false,
						mangling: true,
						experimentalDebugMemoryUsage: false,
						experimentalBuildMode: 'default',
					},
					scope.directory
				);
				break;
			case 15:
				await next.build(
					{
						lint: false,
						mangling: true,
						...(config.bundler === 'turbopack' && { turbopack: true }),
						experimentalDebugMemoryUsage: false,
						experimentalBuildMode: 'default',
					},
					scope.directory
				);
				break;
			case 16:
				await next.build(
					{
						mangling: true,
						...(config.bundler === 'webpack' && { webpack: true }),
						experimentalDebugMemoryUsage: false,
						experimentalBuildMode: 'default',
					},
					scope.directory
				);
				break;
		}

		// Read BUILD_ID directly (not via getBuildId) so a build that completed without one throws and is
		// recorded as a failure. Trim it so it matches getBuildId() in the lock's fresh-build check.
		const buildIdPath = join(scope.directory, '.next', 'BUILD_ID');
		return readFileSync(buildIdPath, 'utf-8').trim();
	} finally {
		if (prevHarperReadonly === undefined) {
			delete process.env.HARPER_READONLY;
		} else {
			process.env.HARPER_READONLY = prevHarperReadonly;
		}
		if (exposeInternalsIdx !== -1) process.execArgv.splice(exposeInternalsIdx, 0, '--expose-internals');
	}
}

/** The app's `basePath` from the build, or `undefined` (reload disabled) when the manifest can't be read. */
function readBasePath(scope: Scope): string | undefined {
	try {
		const manifest = JSON.parse(readFileSync(join(scope.directory, '.next', 'routes-manifest.json'), 'utf8'));
		return typeof manifest.basePath === 'string' ? manifest.basePath : '';
	} catch (error) {
		scope.logger.warn?.('Could not read basePath from .next/routes-manifest.json; pages will not reload when a server action is missing: ', error);
		return undefined;
	}
}

async function serve(scope: Scope, config: NextPluginConfig, next: NextPackage) {
	scope.logger.debug?.(`Serving Next.js application at ${scope.directory}`);
	const cacheBindings = !config.dev
		? createRequire(import.meta.url)('./versionedCache.cjs') as typeof import('./versionedCache.cjs')
		: undefined;
	cacheBindings?.markProductionCache(join(scope.directory, '.next', 'server'));
	const cacheBinding = await cacheBindings?.bindVersionedCache(scope.directory, config.cacheDirectory);
	if (cacheBinding) scope.logger.debug?.(`Using Next.js versioned cache at ${cacheBinding.cacheDirectory}`);

	let app;
	switch (next.version) {
		case 14:
			app = next.server({ dir: scope.directory, dev: config.dev });
			break;
		case 15:
			app = next.server({ dir: scope.directory, dev: config.dev, ...(config.bundler === 'turbopack' && { turbopack: true }) });
			break;
		case 16:
			app = next.server({ dir: scope.directory, dev: config.dev, ...(config.bundler === 'webpack' && { webpack: true }) });
			break;
	}

	const cacheNamespaces = createRequire(import.meta.url)('./cacheNamespace.cjs') as typeof import('./cacheNamespace.cjs');
	const pageKey = await getPageBuildKey(scope, config);
	const cacheNamespace = cacheNamespaces.registerCacheNamespace(scope.directory, scope.appName, pageKey);
	let nextConfig: { basePath?: string; cacheHandler?: string; distDir?: string } | undefined;
	try {
		await app.prepare();
		type Renderer = { getServer(): Promise<{ nextConfig: NonNullable<typeof nextConfig> }> };
		const prepared = app as unknown as { server?: Renderer; renderServer?: Renderer };
		const renderer = next.version === 14 ? prepared.renderServer! : prepared.server!;
		nextConfig = typeof renderer?.getServer === 'function' ? (await renderer.getServer()).nextConfig : undefined;
		if (cacheBindings) {
			if (nextConfig) cacheBindings.assertVersionedCacheConfig(scope.directory, nextConfig, cacheBinding);
			else if (cacheBinding) throw new Error(`Cannot verify versioned cache configuration for Next.js ${next.version}: unsupported server shape`);
			if (cacheBinding) await cacheBindings.assertVersionedCacheBuild(cacheBinding);
		}

		// The key was read before Next loaded its build: a `.next` replaced in between would key pages to the wrong build.
		const distDir = nextConfig?.distDir;
		let uncachedReason: string | undefined;
		if (!config.dev && distDir !== undefined && resolve(scope.directory, distDir) !== resolve(scope.directory, '.next')) {
			uncachedReason = `its distDir is ${distDir}, and rendered pages are keyed from .next only`;
		} else if (pageKey !== undefined && (await getPageBuildKey(scope, config)) !== pageKey) {
			uncachedReason = `.next changed while Next.js loaded it, so the build it serves is not the one its key (${pageKey}) was read from`;
		}
		if (uncachedReason) {
			scope.logger.warn?.(`Rendered pages of ${scope.appName} are not cached: ${uncachedReason}`);
			if (pageKey !== undefined) cacheNamespaces.registerCacheNamespace(scope.directory, scope.appName, undefined);
		}
	} catch (error) {
		cacheNamespaces.unregisterCacheNamespace(scope.directory, cacheNamespace);
		await app.close().catch(() => {});
		throw error;
	}

	const requestHandler = app.getRequestHandler() as NextRequestHandler;
	const missingActionBasePath =
		config.reloadOnMissingAction && !config.dev && next.version === 16 ? readBasePath(scope) : undefined;
	const nextHandler: NextRequestHandler =
		missingActionBasePath !== undefined
			? (request, response, parsedUrl) => {
					reloadOnMissingAction(request, response, missingActionBasePath);
					return requestHandler(request, response, parsedUrl);
				}
			: requestHandler;

	scope.server?.http?.(
		createNextHttpHandler(nextHandler, {
			basePath: nextConfig?.basePath ?? '',
			harperVersion: await runningHarperVersion(scope),
			logger: scope.logger,
		}),
		{ runFirst: config.runFirst, port: config.port, securePort: config.securePort }
	);

	// Early Next.js versions don't have an upgrade handler
	if (config.dev && app.getUpgradeHandler) {
		const upgradeHandler = app.getUpgradeHandler();
		scope.server?.upgrade?.(
			async (request, socket, head, next) => {
				if (request.url === '/_next/webpack-hmr') {
					// Next.js v13+ upgradeHandler implementations return promises
					await upgradeHandler(request._nodeRequest, socket, head);
					request.__harperRequestUpgraded = true;
					return await next(request, socket, head);
				}

				return next(request, socket, head);
			},
			// Okay to set `runFirst: true` here since this has a strict match on `/_next/webpack-hmr`
			{ runFirst: true, port: config.port, securePort: config.securePort }
		);
	}
}

async function runningHarperVersion(scope: Scope): Promise<string | undefined> {
	try {
		// `registration_info` needs no permission.
		return (await scope.server?.operation({ operation: 'registration_info' }, undefined, false))?.version;
	} catch (error) {
		scope.logger.debug?.('Could not read the running Harper version: ', error);
		return undefined;
	}
}

interface Next14 {
	version: 14;
	server: typeof NextModule14.default;
	build: typeof NextBuildModule14.nextBuild;
}

interface Next15 {
	version: 15;
	server: typeof NextModule15.default;
	build: typeof NextBuildModule15.nextBuild;
}

interface Next16 {
	version: 16;
	server: typeof NextModule16.default;
	build: typeof NextBuildModule16.nextBuild;
}

type NextPackage = Next14 | Next15 | Next16;

// This function imports the Next.js version specified by the application
function importNext(scope: Scope): NextPackage {
	const require = createRequire(join(scope.directory, 'package.json'));
	const nextPackage = require('next/package.json');
	const version = parseInt(nextPackage.version.split('.')[0], 10);
	if (version !== 14 && version !== 15 && version !== 16) {
		throw new Error(
			`Unsupported Next.js version detected: ${nextPackage.version}. The \`@harperfast/nextjs\` plugin only supports Next.js versions: 14, 15, 16`
		);
	}
	// The default export is the `createServer` function
	const server = require('next');
	// Use the `nextBuild` method
	const build = require('next/dist/cli/next-build.js').nextBuild;
	return { server, build, version };
}
