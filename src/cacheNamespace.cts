import { resolve, sep } from 'node:path';

/**
 * Next.js keys an incremental-cache entry by its source route or a digest of the call, never by the app or the build,
 * so two applications on one Harper instance, or two builds of one, would otherwise share `nextjs_isr_cache` rows.
 *
 * The registry lives on a `Symbol.for` global: Next.js `require`s the handler natively, while Harper loads the plugin
 * through its own loader, so the two can hold separate copies of this module. The symbol is versioned with the shape
 * of what it holds, so copies from different plugin versions find no namespace (and cache nothing) rather than
 * misread each other's.
 */
export interface CacheNamespace {
	/** `<application>:`, prepended to every key. */
	prefix: string;
	/**
	 * The build being served (`<BUILD_ID>.<digest of its static file names>`, see `pageBuildKey.ts`), which scopes
	 * entries holding its rendered output; absent under `next dev`.
	 */
	buildKey?: string;
}

interface Registry {
	namespaces: Map<string, CacheNamespace & { owner: object }>;
	/** A handler's `serverDistDir` to its namespace, or null when it matches no app; Next.js builds a handler per request. */
	lookups: Map<string, CacheNamespace | null>;
}
const registryKey = Symbol.for('@harperfast/nextjs.cache-namespaces.v2');
const nativeGlobal = globalThis as unknown as Record<symbol, Registry>;
const registry = (nativeGlobal[registryKey] ??= { namespaces: new Map(), lookups: new Map() });

/** Returns the registration, which only `unregisterCacheNamespace` with the same value removes. */
export function registerCacheNamespace(appDirectory: string, applicationName: string, buildKey?: string | null): object {
	const owner = {};
	registry.namespaces.set(resolve(appDirectory) + sep, {
		prefix: `${applicationName}:`,
		...(buildKey ? { buildKey } : {}),
		owner,
	});
	registry.lookups.clear();
	return owner;
}

/** A later registration of the same directory, such as a retried load, is left in place. */
export function unregisterCacheNamespace(appDirectory: string, owner: object): void {
	const directory = resolve(appDirectory) + sep;
	if (registry.namespaces.get(directory)?.owner !== owner) return;
	registry.namespaces.delete(directory);
	registry.lookups.clear();
}

/**
 * Without `serverDistDir` (Next.js's middleware adapter passes none), the worker's only application, as in an isolated
 * application's worker. Undefined when it cannot be told: a key without a prefix would be every application's.
 */
export function cacheNamespaceFor(serverDistDir: string | undefined): CacheNamespace | undefined {
	const lookup = serverDistDir ?? '';
	let namespace = registry.lookups.get(lookup);
	if (namespace === undefined) {
		namespace = serverDistDir === undefined ? onlyNamespace() : longestMatch(resolve(serverDistDir));
		registry.lookups.set(lookup, namespace);
		// Outside Harper, as in `next build`, there is no cache to turn off.
		if (namespace === null && serverDistDir !== undefined && (globalThis as { databases?: unknown }).databases) {
			getLogger().warn?.(
				`[@harperfast/nextjs] ${serverDistDir} belongs to no application this worker serves, so its ISR and Data Cache are off`
			);
		}
	}
	return namespace ?? undefined;
}

function getLogger(): { warn?(...args: unknown[]): void } {
	return (globalThis as { logger?: { warn?(...args: unknown[]): void } }).logger ?? console;
}

function publicNamespace({ prefix, buildKey }: CacheNamespace): CacheNamespace {
	return buildKey === undefined ? { prefix } : { prefix, buildKey };
}

function onlyNamespace(): CacheNamespace | null {
	const distinct = new Map<string, CacheNamespace>();
	for (const namespace of registry.namespaces.values()) {
		distinct.set(`${namespace.prefix}\u0000${namespace.buildKey ?? ''}`, publicNamespace(namespace));
	}
	return distinct.size === 1 ? distinct.values().next().value! : null;
}

function longestMatch(serverDistDir: string): CacheNamespace | null {
	let match: CacheNamespace | null = null;
	let matchLength = -1;
	for (const [directory, namespace] of registry.namespaces) {
		if (directory.length > matchLength && serverDistDir.startsWith(directory)) {
			match = publicNamespace(namespace);
			matchLength = directory.length;
		}
	}
	return match;
}

export function resetCacheNamespacesForTesting(): void {
	registry.namespaces.clear();
	registry.lookups.clear();
}
