# @harperfast/nextjs

A [Harper Plugin](https://docs.harperdb.io/docs/reference/components/plugins) for running Next.js apps with Harper.

![NPM Version](https://img.shields.io/npm/v/%40harperfast%2Fnextjs)

> [!NOTE]
> This package currently supports **Next.js v14, v15, and v16** only.

> [!IMPORTANT]
> Requires **Harper v5** to run. **Static generation that reads Harper data at build time requires Harper v5.1 or newer** — it depends on the `HARPER_READONLY` build mode and `flushDatabases`, which do not exist in Harper v5.0.x. On Harper v5.0.x the build ignores read-only mode and fails when the build process cannot acquire the RocksDB lock held by the running instance.

## Usage

> [!NOTE]
> This guide assumes you're already familiar with [Harper Components](https://docs.harperdb.io/docs/reference/components). Please review the documentation, or check out the Harper [Next.js Example](https://github.com/HarperFast/nextjs-example) for more information.

1. Install:

```sh
npm install @harperfast/nextjs
```

2. Wrap your Next.js config with `withHarper()`. All Next.js config formats are supported:

```js
// next.config.js (CommonJS)
const { withHarper } = require('@harperfast/nextjs');

module.exports = withHarper({
	// your existing Next.js config
});
```

```js
// next.config.mjs (ESM)
import { withHarper } from '@harperfast/nextjs';

export default withHarper({
	// your existing Next.js config
});
```

```ts
// next.config.ts (TypeScript)
import { withHarper } from '@harperfast/nextjs';

export default withHarper({
	// your existing Next.js config
});
```

3. Add to `config.yaml`:

```yaml
'@harperfast/nextjs':
  package: '@harperfast/nextjs'
```

> [!WARNING]
> **Declare `rest` (and any `jsResource`) *before* this plugin.** The plugin registers an HTTP handler that claims every path, so anything declared after it is shadowed by Next.js:
>
> ```yaml
> rest: true            # must come first
>
> graphqlSchema:
>   files: 'schema.graphql'
> jsResource:
>   files: 'resources.js'
>
> '@harperfast/nextjs':  # last, so it only handles what is left
>   package: '@harperfast/nextjs'
> ```
>
> Declared after the plugin, `GET /MyTable/123` returns Next.js's 404 and `GET /MyResource/` returns its 308 trailing-slash redirect, with nothing in the logs to say why. Ordering it first costs nothing — Next.js still serves every application route.

4. Run your app with Harper v5:

```sh
harper run nextjs-app
```

5. Within any server-side code paths, you can use [Harper Globals](https://docs.harperdb.io/docs/reference/globals) after importing the `harper` package:

> Just make sure you are using `withHarper()` or that you've added the `harper` (or `harper-pro`) package to the `serverExternalPackages` list in the Next.js config.

```js
// app/actions.js
'use server';

import 'harper';

export async function listDogs() {
	const dogs = [];
	for await (const dog of tables.Dog.search()) {
		dogs.push({ id: dog.id, name: dog.name });
	}
	return dogs;
}
```

```js
// app/dogs/[id]/page.jsx
import { getDog, listDogs } from '@/app/actions';

export async function generateStaticParams() {
	const dogs = await listDogs();
	return dogs;
}

export default async function Dog({ params }) {
	const dog = await getDog(params.id);

	return (
		<section>
			<h1>{dog.name}</h1>
			<p>Breed: {dog.get('breed')}</p>
			<p>Woof!</p>
		</section>
	);
}
```

## `withHarper()`

`withHarper(config?: NextConfig): NextConfig`

A configuration helper that wraps your Next.js config. It automatically adds `harper` and `harper-pro` to `serverExternalPackages` so Harper's native dependencies are treated correctly by the bundler.

**Example:**

```js
// next.config.js
const { withHarper } = require('@harperfast/nextjs');

module.exports = withHarper({
	// Any valid Next.js configuration options
});
```

## Options

All plugin options are configured in `config.yaml` under the `@harperfast/nextjs` key. All options are optional.

### `bundler: 'webpack' | 'turbopack'`

Selects the bundler used for building and serving the Next.js application. The default depends on the detected Next.js version:

- **Next.js v16**: defaults to `turbopack` (matching the Next.js v16 default)
- **Next.js v15**: defaults to `webpack` (matching the Next.js v15 default)
- **Next.js v14**: always uses `webpack` (turbopack is not supported)

```yaml
'@harperfast/nextjs':
  package: '@harperfast/nextjs'
  bundler: webpack
```

### `dev: boolean`

Enables Next.js development mode with hot module replacement (HMR). Defaults to `false`.

> [!NOTE]
> Dev mode for Next.js relies on WebSockets. If you encounter an `Invalid WebSocket frame:` error, disable any other WebSocket services running on the same port.

### `prebuilt: boolean`

When enabled, the plugin will look for an existing `.next` directory and skip the build step. Defaults to `false`.

### `buildOnly: boolean`

Build the Next.js application and then exit (including shutting down Harper). Defaults to `false`.

### `cacheDirectory: string`

Root for the opt-in [versioned filesystem cache](#versioned-filesystem-cache), outside the component directory. Defaults to `<harper-root>/.nextjs-cache` for the standard `<harper-root>/components/<app>` layout. Set an absolute path for other layouts or a separate volume; relative paths resolve from the app directory and must still point outside it. A directory that contains the app, or one inside the `components/` directory Harper loads applications from, is rejected.

### `port: number`

Specify a custom HTTP port for the Next.js server. Defaults to the Harper default port (`9926`).

### `securePort: number`

Specify a custom HTTPS port for the Next.js server. Defaults to the Harper default secure port.

### `runFirst: boolean`

When enabled, the Next.js request handler runs before any other Harper HTTP middleware. Useful for scenarios where Next.js handles authentication directly. Note that enabling this will conflict with Harper's REST API on the same port — consider using a dedicated `port` to avoid conflicts. Defaults to `false`.

### `reloadOnMissingAction: boolean`

After a deploy, a page loaded from the previous build can call a server action the new build doesn't have. Next.js answers that request with an error, and its client throws `UnrecognizedActionError`. With this option, the plugin turns that response into a full page load of the current page, so the user lands on the new build. The action does not run, and any unsaved state on the page is lost, so the user has to repeat it. To stop a loop, a cookie makes the next missing action within 30 seconds return the error to the app instead of reloading again. That only works when the browser accepts cookies: with cookies blocked, an action that runs on page load and always misses reloads the page repeatedly. Two action calls already in flight can each cause a reload. Applies to Next.js 16 in production only. Defaults to `true`.

> [!WARNING]
> When a deploy upgrades an app from Next.js 15 to 16, a tab still running the Next.js 15 client treats the reload response as a successful action that returned `undefined`. Code after `await action()` runs once before the page reloads, even though the action never ran. If that code discards data, set this option to `false` for the upgrade deploy.

Set it to `false` if your app handles `UnrecognizedActionError` itself:

```yaml
'@harperfast/nextjs':
  package: '@harperfast/nextjs'
  reloadOnMissingAction: false
```

<!--
The `files` option is now optional with plugins. This make configuration simpler in general. The plugin doesn't currently have any special file handling too. If the app changes, harper needs to be restarted. This is common behavior for applications. The default file handler mechanism in core will alert. In the future,
### `files: string`

Glob pattern specifying which files Harper should watch for changes. Example: `'/app/*'`.
-->

## Partial Prerendering (PPR)

[Partial Prerendering](https://nextjs.org/docs/app/getting-started/caching#prerendering) works with no plugin options. The plugin serves requests through Next.js's own request handler, so Harper sends the prerendered static shell first and streams the dynamic parts in as they resolve. This holds over HTTP/1.1 and HTTP/2, with or without compression.

PPR needs Next.js 16, where it is enabled by `cacheComponents`. Stable Next.js 14 and 15 releases reject the older `experimental.ppr` flag, which only works on their canary builds.

```js
// next.config.mjs
import { withHarper, cacheHandlerPath } from '@harperfast/nextjs';

export default withHarper(
	{
		cacheComponents: true,
		cacheHandler: cacheHandlerPath(import.meta.dirname),
	},
	{ useCache: true, configDir: import.meta.dirname }
);
```

Only `cacheComponents: true` is required. The `cacheHandler` and [`useCache`](#usecache) settings are optional. They store regenerated pages and `'use cache'` entries in Harper, so every worker and node shares them. Without them, Next.js keeps those entries on each node's disk and in each worker's memory. See [Caching](#caching-work-in-progress).

Wrap dynamic content in `<Suspense>`. Everything outside it becomes the static shell:

```js
// app/product/page.js
import { Suspense } from 'react';
import { cookies } from 'next/headers';

async function Cart() {
	const cart = (await cookies()).get('cart')?.value ?? 'empty';
	return <p>Cart: {cart}</p>;
}

export default function ProductPage() {
	return (
		<main>
			<h1>Product</h1>
			<Suspense fallback={<p>Loading cart…</p>}>
				<Cart />
			</Suspense>
		</main>
	);
}
```

A response that served a static shell carries the `x-nextjs-postponed: 1` header.

## Serving under a `urlPath`

Harper's `urlPath` option mounts the application at a path prefix:

```yaml
'@harperfast/nextjs':
  package: '@harperfast/nextjs'
  urlPath: /shop
```

Set the Next.js [`basePath`](https://nextjs.org/docs/app/api-reference/config/next-config-js/basePath) to the same value. Next.js then generates its links and `/_next/*` asset URLs under the prefix, and the plugin passes requests straight through for Next.js to strip its own `basePath`.

Without a matching `basePath`, a request under the mount still reaches the right page or route handler, because the plugin hands Next.js the path relative to the mount through Harper's `Request.withNodeAdapter()`. That needs Harper 5.3.0 or later (5.3.3 or later on Node.js 26.11+); on an older Harper the plugin logs a warning and the mounted application does not route. Everything Next.js generates is still relative to the root, outside the mount: asset URLs, links, and redirects (including its trailing-slash redirect). Client-side assets do not load and navigation leaves the mount, so `basePath` is the supported setup.

## Pull request previews

A Next.js app can run as a Harper [pull request preview](https://docs.harper.fast/learn/developers/deploying-from-ci#per-pr-previews): each PR gets an isolated copy of the app on the cluster, at its own host. That guide covers setting previews up; this section covers what a Next.js app needs on top of it. It needs Harper 5.4 or later and `@harperfast/nextjs` 2.5.2 or later.

**Build in CI and deploy the build.** Building on the cluster fails ([#57](https://github.com/HarperFast/nextjs/issues/57), [#58](https://github.com/HarperFast/nextjs/issues/58)), so set `prebuilt: true` and deploy the app directory together with its `.next` folder, leaving out `.next/cache`. The preview workflow must not run `next build` itself, since it holds the cluster's identity token: build each PR from a separate `pull_request` workflow, upload the app with its `.next` as an artifact, and have the preview job wait for that build, download it, and deploy the directory with HarperFast/deploy-action's `path` and `by_ref: false`. Deploying by reference ships no `.next`, and the preview's deploy fails with `Prebuilt mode is enabled, but <app>/.next does not exist`. `.next` is a hidden folder, so `actions/upload-artifact` needs `include-hidden-files: true`; then leave `.git`, `.env*`, `node_modules` and `.next/cache` out of the artifact, and check out with `persist-credentials: false`, since anyone who can read the repository can download it. [HarperFast/nextjs-example](https://github.com/HarperFast/nextjs-example) has both workflows.

**Read Harper data through the globals.** In server code, use the `tables` and `databases` globals rather than `import { tables } from 'harper'`. Turbopack resolves an external `harper` import through a link it writes into `.next/node_modules`, which points at the build machine's `node_modules` and does not survive a CI build ([#51](https://github.com/HarperFast/nextjs/issues/51)). Before Harper 5.4.2, a bundled `harper` import in a branched preview also reached the cluster's own databases instead of the preview's branch.

**Data mode.** By default each preview runs on its own branch of the cluster's databases, including the `harperfast_nextjs` cache tables, so its cache entries, `revalidateTag()` and `revalidatePath()` stay in the preview. With `dataMode=shared`, the preview and production use the same tables:

- The Harper-backed handler stores each application's ISR and Data Cache entries under its name, so neither serves the other's pages or `fetch()` results. Before 2.5.2 they shared entries for the same route, and production could serve a preview's render. Through Next.js 16.4, `'use cache'` entries were already apart: their keys carry the build ID, which differs unless both run the same build or a custom `generateBuildId` gives two builds one ID. From 16.5 a production Turbopack build keys them by a function ID and code hash instead. Those change with every build unless it reuses an earlier build's `.next/cache`, so a preview that runs production's build, or one built from production's cache, can share production's entries for unchanged code.
- Tag invalidations are shared, because tags name data, and the data is shared. A preview's `revalidateTag()` or `revalidatePath()` also expires production's entries with that tag or path, which costs production one render, and the other way round.
- The preview's row in `nextjs_build_info` stays after the preview is dropped.

On a branched preview, the `harperfast_nextjs` tables are branched only if they exist when the preview loads, which they do once production has run with this plugin on the cluster. Otherwise the preview's first load creates them in the cluster's databases, shared as with `dataMode=shared` until the preview next loads, on a redeploy or a restart.

**Server actions.** Next.js aborts a server action whose `Origin` does not match the request's host (`Invalid Server Actions request`). A proxy in front of a self-managed cluster must pass the preview's host through in `Host` or `X-Forwarded-Host`.

**`basePath`.** A preview serves the app at the root of its own host, and `basePath` still applies there: with `basePath: '/shop'`, open the preview at `/shop`. The URL the deploy prints and comments on the PR is the host's root.

**Cache directories.** The Next.js default cache and the Harper-backed cache handler below need no cleanup: the first lives in the preview's `.next/cache`, which dropping the preview removes, and the second in the database. The [versioned filesystem cache](#versioned-filesystem-cache) writes outside the app's directory and is never swept, so every preview, and every build of it, leaves a directory behind ([#75](https://github.com/HarperFast/nextjs/issues/75)). Don't use it for previews.

**Not supported:** Harper's uWS HTTP mode ([#86](https://github.com/HarperFast/nextjs/issues/86)).

## Versioned filesystem cache

To keep Next.js's incremental render and data caches on disk while isolating deployments, use `versionedCacheHandlerPath()` in `next.config.mjs` or `next.config.ts`:

```js
import { withHarper, versionedCacheHandlerPath } from '@harperfast/nextjs';

export default withHarper({
	cacheHandler: versionedCacheHandlerPath(import.meta.dirname),
});
```

For CommonJS configs, use `require('@harperfast/nextjs')` and pass `__dirname` instead. This is opt-in and replaces the incremental `cacheHandler`; choose it or the Harper-backed handler below. It does not register the separate `cacheHandlers` interface used by `'use cache'`.

Each production worker captures its build identity before serving. Runtime HTML, RSC, route-handler bodies, Pages Router JSON, and fetch-cache writes go to a directory outside the replaceable component tree. For `~/harper/components/my-app`, the default is:

```text
~/harper/.nextjs-cache/<app-path-hash>/<build-artifact-hash>/
```

The identity includes `BUILD_ID` and a digest of the build artifacts, so changing an artifact still separates its cache when `generateBuildId` returns the same ID. Startup reads those files asynchronously twice, before and after Next prepares; its I/O cost grows with build size. The build and runtime configuration must both select this handler with the default `.next` output directory; a mismatch fails startup. Cache contents survive worker restarts and are shared by workers of that app/build on the same filesystem. This is local disk storage; it does not replicate entries across cluster nodes or broadcast tag invalidations between workers or nodes. Next.js's installed filesystem-cache implementation supplies the cache formats and invalidation behavior.

Set `cacheMaxMemorySize: 0` in every app sharing a physical Next.js installation, then restart the workers. Next.js's process-local LRU uses unqualified keys and, once another app initializes it, can also be used by an app configured with zero memory. For a single app using its own Next installation, you can omit that setting and keep Next's memory-cache default. This handler isolates disk caches, not that shared LRU. Disk caching remains enabled. Development and builds outside the Harper plugin retain Next.js's normal filesystem behavior.

For a custom component layout or a separate cache volume, set the plugin's `cacheDirectory` in `config.yaml` to an absolute path outside the component directory:

```yaml
'@harperfast/nextjs':
  package: '@harperfast/nextjs'
  cacheDirectory: /var/cache/harper-nextjs
```

Build seeds remain read-only in `.next`; cold whole-entry misses can read them without combining their files with partial runtime entries. Once a runtime write takes ownership of a key, a persisted marker prevents invalidated or missing entries from falling back to an older seed; Next.js must regenerate them. Legacy `.next/server/route-cache` entries are ignored. Stop outgoing stock-cache workers before the first deployment using this handler: they can overwrite render seeds on Next.js 14/15/16.2 and fetch seeds on all supported versions. Subsequent rolling deployments need the outgoing workers already using this handler. Existing contaminated build seeds require a clean deployment.

The plugin resolves existing cache-root symlinks at startup, rejects roots that point inside the component, and captures the resolved external path. Retargeting a configured alias afterward does not redirect an existing worker's cache writes.

Persistence covers worker restarts and retains Next.js's unsynced filesystem writes; it does not add power-loss durability. Versioning applies when Harper's plugin serves production; standalone Next.js serving keeps stock caching.

This isolates incremental-cache writes. It does not isolate arbitrary app-code reads after a directory swap, move image-optimization caches, or change the Harper-backed and `'use cache'` handlers. Build artifacts under `.next/server` and initial `.next/cache/fetch-cache` must contain regular files and directories.

Namespaces are retained, including after dropping an app. Debug startup logs identify the bound cache directory. Plan disk capacity and remove unused namespaces while their workers are stopped. There is no automatic cache sweep: removing ownership markers while a worker is serving could revive older seeds after tag invalidation. The existing `HARPER_NEXTJS_SWEEP_OLD_BUILDS` option continues to control static-build cleanup only.

## Caching (Work In Progress)

`@harperfast/nextjs` includes a Harper-backed cache handler for Next.js [Incremental Static Regeneration (ISR)](https://nextjs.org/docs/app/guides/incremental-static-regeneration), the [Data Cache (`fetch()`)](https://nextjs.org/docs/app/deep-dive/caching#data-cache), and [`unstable_cache`](https://nextjs.org/docs/app/api-reference/functions/unstable_cache). Cached entries live in Harper instead of the worker's local filesystem, so a cache write on one node is visible to every node in the cluster.

> [!IMPORTANT]
> Next.js has **two** cache-handler interfaces and they are configured separately.
>
> | Next.js config | Interface | Backs |
> | --- | --- | --- |
> | `cacheHandler` | `CacheHandler` (incremental cache) | ISR, the Data Cache, `unstable_cache` |
> | `cacheHandlers` | `CacheHandler` (`use cache`) | the [`'use cache'`](https://nextjs.org/docs/app/api-reference/directives/use-cache) directive |
>
> Setting only `cacheHandler` leaves `'use cache'` entries in Next.js's built-in in-memory handler — per-worker, lost on restart, and invisible to the rest of the cluster. Apps using `cacheComponents` / `'use cache'` need [`useCache`](#use-cache) as well.

### Enabling

Set the `cacheHandler` path using the `cacheHandlerPath()` helper. This helper resolves the cache handler relative to your config file, which is required by Turbopack:

```js
// next.config.js (CommonJS)
const { withHarper, cacheHandlerPath } = require('@harperfast/nextjs');

module.exports = withHarper({
	cacheHandler: cacheHandlerPath(__dirname),
});
```

```js
// next.config.mjs (ESM)
import { withHarper, cacheHandlerPath } from '@harperfast/nextjs';

export default withHarper({
	cacheHandler: cacheHandlerPath(import.meta.dirname),
});
```

```ts
// next.config.ts (TypeScript)
import { withHarper, cacheHandlerPath } from '@harperfast/nextjs';

export default withHarper({
	cacheHandler: cacheHandlerPath(import.meta.dirname),
});
```

### Deploys

A rendered entry (an App Router page or route handler, or a Pages Router page or redirect) belongs to the build that rendered it. A page's HTML names that build's JS chunks, CSS and fonts, and the next build deletes them. So the handler keys these entries by the build as well as the application, and a new build renders its pages afresh instead of serving the previous build's ([#96](https://github.com/HarperFast/nextjs/issues/96)). `fetch()`, `unstable_cache` and optimized-image entries are data, so every build of the app shares them.

- **A build is its `BUILD_ID` and its static files.** The key is `.next/BUILD_ID` plus a digest of the names of the files under `.next/static`, which Next.js names by content hash. Two builds share pages only when both match. A custom `generateBuildId` that gives different builds one ID, or nodes that each run `next build` for one deployment, therefore can't serve each other a page that names chunks they don't have. Nodes deployed with one prebuilt `.next` share their pages.
- **Rolling deploys and rollbacks.** Nodes on the old and the new build each read their own pages, so neither re-renders the other's on every request. A rollback finds its build's pages again if they have not expired.
- **Tags are shared by every build.** `revalidateTag()` and `revalidatePath()` on any build reach every build's entries.
- **The previous build's pages expire a week after their `revalidate`.** On Next.js 15 and 16, a rendered entry is kept for its `revalidate` plus the table's 7 days (at most a year), or until its own `expire` (from `cacheLife`) if that is sooner; Next.js 14 sends no `revalidate` to the handler, so its entries keep the table's 7 days: the next deploy leaves it unread. That covers the window in which a busy page is served stale while it revalidates, even for a `revalidate` longer than 7 days. A page that never revalidates lapses with the table's 7 days, and any page nobody requests in its window renders on its next request. Rows written before this release keep the expiry they were written with (see [Upgrading](#upgrading)).
- **No chunks under `.next/static`** (static files served only from a CDN, say) leaves `BUILD_ID` alone as the key, and the plugin logs a warning. Give each build its own `BUILD_ID` there.
- **A `distDir` other than `.next`** turns off caching of rendered pages, with a warning; `fetch()` and `unstable_cache` entries are still cached.

### Tag invalidation

[`revalidateTag()`](https://nextjs.org/docs/app/api-reference/functions/revalidateTag) is supported and propagates across the cluster automatically. A typical flow:

```js
// app/products/[id]/page.js
import { unstable_cache } from 'next/cache';

const getProduct = unstable_cache(
	async (id) => {
		const res = await fetch(`https://api.example.com/products/${id}`);
		return res.json();
	},
	['product'],
	{ tags: ['products'], revalidate: 3600 }
);

export default async function ProductPage({ params }) {
	const product = await getProduct(params.id);
	return <h1>{product.name}</h1>;
}
```

```js
// app/api/revalidate/route.js
import { revalidateTag } from 'next/cache';
import { NextResponse } from 'next/server';

export async function POST(request) {
	const tag = new URL(request.url).searchParams.get('tag');
	revalidateTag(tag);
	return NextResponse.json({ revalidated: true });
}
```

`fetch()` calls with `next: { tags: [...] }` and the `'use cache'` directive (with `cacheTag()`) are also supported — anywhere Next.js attaches tags to a cached value, the handler will pick them up.

On Next.js 16, pick the form that matches what you want the next visitor to get:

| Call | Effect |
| --- | --- |
| `revalidateTag(tag, 'max')` (or another profile) | Stale now: the cached response is served once more while it regenerates in the background. Expires when the profile's `expire` passes. |
| `revalidateTag(tag)`, `updateTag(tag)` | Expired now: the next request blocks on a fresh render. The one-argument `revalidateTag` is deprecated by Next.js. |
| `revalidatePath(path)` | Expired now, for the route's implicit tags. |

`updateTag` reaches the handlers the same way the one-argument `revalidateTag` does.

### `useCache`

Route `'use cache'` entries to Harper by registering `cacheHandlers`:

```js
// next.config.mjs
import { withHarper, cacheHandlerPath } from '@harperfast/nextjs';

export default withHarper(
	{
		cacheComponents: true,
		cacheHandler: cacheHandlerPath(import.meta.dirname),
	},
	{ useCache: true, configDir: import.meta.dirname }
);
```

Requires Next.js 16, which is where the interface exists. Opt-in for now — it becomes the default in the next major, because turning it on changes where existing apps' `'use cache'` entries are stored.

- **Values are streamed.** Each entry's rendered bytes are stored as a Harper `Blob` and streamed back from storage on every read, rather than read into memory whole. A write is buffered until the render completes, so a render that fails partway is never stored.
- **Entries from earlier builds can be deleted (opt-in).** Leave this off for now if any app writing to these tables runs Next.js 16.4 or later: the sweep misreads those keys and deletes live entries, the running build's included ([#94](https://github.com/HarperFast/nextjs/issues/94)). Through 16.4, Next.js puts the build ID in every `'use cache'` key, so a deploy leaves the previous build's entries unreadable. Most of them expire with the table, 7 days later; one written under an explicit long profile such as `cacheLife('max')` keeps its own expiry and can sit there for a year. Set `HARPER_NEXTJS_SWEEP_OLD_BUILDS=true` in the Harper process's environment to clear them: five minutes after starting a build, one worker per node deletes every entry whose key names a build that is neither its own nor the latest successful build of another app in `nextjs_build_info`. The delay lets a rolling restart reach the other nodes first; deleting an entry a node on the old build is still serving would only cost it a render. Keys that cannot be attributed to a build (Next.js encodes non-JSON arguments differently) are left to expire on their own. Off by default, the entries simply expire.
- **Keys of any size work.** Next.js builds a `'use cache'` key from the component's props and puts no limit on its size, while Harper caps a primary key at 1978 bytes. A key over 1500 bytes is stored under a truncated prefix plus a hash of the full key, and the full key is kept in the row's `cacheKey` column. Shorter keys are stored as they are. Large props still make large keys, so keep a cached component's props small.
- **Nodes share an entry only when its code sees the same environment.** From Next.js 16.5, a production Turbopack build, where `experimental.durableUseCacheEntries` is on by default, adds the environment variables a cached function reads to its `'use cache'` key: their values, or for one it only tests, whether it is unset, empty or set. `.next/server/server-reference-manifest.json` lists them in each function's durability metadata; a function without that metadata keeps the build ID in its key instead. A variable it reads whose value differs between nodes, such as a node name, gives each node its own entry, rendered and stored separately.

### Per-entry cache lives

Both handlers persist the `revalidate` and `expire` Next.js supplies for each entry.

For the `'use cache'` handler this is load-bearing, not a nicety. Cache lives travel on the entry itself, so a row stored without them reads back as `revalidate: 0`, Next.js treats it as immediately stale, and the entry is regenerated on **every single read** — a cache that stores faithfully and never serves. Measured on a two-node cluster, the same key read ten times from the non-writing node:

| Build | Regenerations per 10 reads |
| --- | --- |
| Without persisted cache lives | 10 / 10 |
| With persisted cache lives | 0 / 10 |

The legacy incremental-cache handler persists them too, but there the effect is not observable: a `FETCH` entry carries its own `revalidate` inside the cached value, and route cache lives come from the build-time prerender manifest, which ships with `.next` to every node. The columns are stored for consistency and for entry classes that carry neither, not because a measured failure demanded it.

### How invalidation works

Invalidation follows Next.js's own semantics. `revalidateTag(tag)` and `updateTag(tag)` expire matching entries immediately. `revalidateTag(tag, profile)` (for example `'max'`) marks them stale now, so they are served while regenerating in the background, and expires them once the profile's `expire` has passed.

1. `revalidateTag` writes one row per tag to `nextjs_cache_invalidation` (a *tombstone*, holding the tag's `stale` and `expired` times) and updates an in-memory map in the calling worker.
2. Every other Harper worker subscribes to that table and updates its own map when the row is replicated — typically within milliseconds. The map is mirrored into Next.js's own tags manifest, so Next's in-process checks agree with it.
3. On the next `cache.get()`, an entry written before the invalidation is withheld if the tag has expired. If the tag is only stale, it is handed to Next.js to serve stale while regenerating wherever Next.js supports that (Next.js 16 for pages, route handlers and `fetch`; the `'use cache'` handler always). Otherwise it is withheld.
4. A worker that restarts rebuilds its map from the tombstones, so an invalidation survives the process that issued it.

**A tombstone outlives every entry it can invalidate.** An entry whose `expire` is a definite length is written with its own Harper expiry, so it is evicted when Next.js says it stops being usable. That is independent of the tables' 7-day `expiration`, so the `weeks` and `max` profiles keep their full stale-while-revalidate window — up to one year, the `expire` of `max` and the longest any entry is kept. Each tombstone is written with an expiry of that longest life (a year, or a cache table's `expiration` if that is longer), plus an hour for renders that finish after the invalidation and for replication lag. An invalidated entry therefore expires before its tombstone does and cannot come back. The in-memory map drops a tag once its tombstone lapses, so it holds one small record per tag invalidated in the past year: fine for a few thousand distinct tags, worth sizing before invalidating a tag per product. A cache table configured with no expiration breaks that bound and is reported in the log.

**An expiry that has passed is never walked back.** A tag's invalidation carries a high-water mark (`hardExpiredAt`) alongside `expired`. Once an expiry has passed, every entry older than it is withheld for as long as the tombstone lives, even if a later invalidation of the same tag moves `expired` into the future. Without it, calling `revalidateTag(tag)` and then `revalidateTag(tag, 'max')` would bring back entries the first call had already killed, serving them stale for the profile's whole window.

> [!NOTE]
> One gap remains, and it needs both forms on one tag to reach. Each tag has a single tombstone row, and a worker writes it from its own view. If two workers invalidate the same tag within the replication window — one immediately, one with a profile — the second can write a row that does not yet know about the first, and the immediate expiry is lost from storage; a worker that restarts afterwards reads only the surviving row. Live workers that saw both events merge them correctly. Using one form consistently per tag avoids it entirely: all-immediate and all-profile invalidations both order correctly on their own. Closing it properly needs an atomic merge or an append-only invalidation log, tracked separately.

**An entry with no definite `expire` keeps the table's 7-day `expiration`.** Next.js's `default` profile — every `'use cache'` boundary with no `cacheLife()` — sets `expire` to `INFINITE_CACHE` (0xfffffffe). That is stored as one year, because it does not fit the 32-bit `Int` column and Harper would otherwise refuse the write and never cache the entry at all, but the row itself is left to the table's expiration rather than pinned for the year. Pinning it would override the table TTL for the common case, and because Next.js through 16.4 puts the build ID in every `'use cache'` key, every deploy would leave a full generation of unreadable entries behind for a year. Ask for a long life explicitly — `cacheLife('max')` — and it is honoured.

An immediate expiry is also **swept**: entries carrying the tag are looked up through the indexed `tags` column (an exact-match index lookup, not a scan) and deleted in throttled chunks, so they stop taking up space before their own expiry. This includes Next.js's implicit route tags, so `revalidatePath` is swept too. While Harper reports the index as still being built, the sweep scans with the same exact match instead. The sweep only reclaims space, and reads never depend on it: a sweep that fails or is interrupted leaves the entries to expire on their own. A stale-then-expire invalidation is not swept, because those entries must stay servable while they regenerate.

`'use cache'` entries do not carry the implicit route tags `revalidatePath` targets. Next.js checks those through `getExpiration`, which reports only expirations that have already passed.

Harper pushes invalidations to every worker via table replication, so the `refreshTags()` call the `'use cache'` interface expects to poll a tags service is a no-op here — the map it would refresh is already current.

### Schema

Enabling the cache handler adds these tables to the `harperfast_nextjs` database:

| Table | Purpose |
| --- | --- |
| `nextjs_isr_cache` | One row per cached ISR/Data Cache entry. `id` is the application's name, a `:`, for a rendered entry the build (`<BUILD_ID>.<digest of the static file names>`, see [Deploys](#deploys)) and another `:`, and then Next.js's cache key, truncated with a hash when long; a handler that cannot tell its application caches nothing, and one that cannot tell its build caches no rendered entries. Stores `data` (the Next.js `IncrementalCacheValue`), `tags` (indexed), the entry's `revalidate`/`expire`, and `lastModified`. |
| `nextjs_use_cache` | One row per `'use cache'` entry. Stores `value` (the rendered bytes as a `Blob`), `tags` (indexed), `timestamp`, and the entry's `stale`/`revalidate`/`expire`. |
| `nextjs_cache_invalidation` | One row per invalidated tag. `id` is the tag itself; `timestamp` is when `revalidateTag` was called; `stale`/`expired` are the tag's invalidation in Next.js's terms; `lapsesAt` is when the row expires, which is later than any entry it invalidates. |

> [!NOTE]
> A table's `expiration` is fixed when the table is created — changing it in `schema.graphql` does not migrate an existing table. Verify with `describe_table` after upgrading; an instance created before a change will still report the old value. Tombstone lifetimes take a cache table's actual expiration into account when it is longer than a year, so they stay correct either way.

### Upgrading

No manual migration is needed; existing tables, entries and tombstones keep working.

- **Existing entries are kept** and served without regenerating, except ISR and Data Cache entries when upgrading to 2.5.2: those move under the application's name, so each is regenerated once, and the old rows expire with the table. The release after 2.5.2 moves rendered ISR entries under the build too (see [Deploys](#deploys)), so each page renders once more. The rows 2.5.2 wrote are no longer read but keep the expiry they were written with: 7 days, or up to a year for an entry with a long `cacheLife` `expire`; delete them with `DELETE FROM harperfast_nextjs.nextjs_isr_cache` after the upgrade if the space matters (it also clears `fetch()` entries, which then refetch once). `fetch()` and `unstable_cache` entries keep their keys.
- **`tags` becomes indexed on both cache tables.** Harper builds the index for existing rows in the background on first start; nothing is unavailable meanwhile. On Harper 5.2.0 some worker threads were seen to keep reporting that index as unfinished until the next restart; the sweep falls back to a scan in that case, and reads are unaffected.
- **Entries written by earlier versions** keep the Harper expiry they were written with: at most the table's 7 days.
- **Tombstones written by earlier versions** (a bare `timestamp`) are read as an immediate expiry at that time. Pre-release builds of `'use cache'` support stored `revalidateTag(tag, profile)` as a timestamp up to a year ahead; those rows no longer block later invalidations of the same tag, and they expire on the table's own 7-day schedule.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
