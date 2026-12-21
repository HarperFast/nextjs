# Plan: scope ISR page entries to the build that wrote them

Status: implemented on branch `fix/isr-cache-build-scope`. Next.js claims are checked against the installed 14.2.35, 15.5.15, 16.2.4 and 16.3.8 (repo devDependencies), 16.3.3 (repro app) and 16.5.1 (what `^16` fixtures resolved to). 16.4 was not checked. The fix was checked end to end on Harper Pro 5.4.4 with Next 16.3.3 (Section 8). · Issue: [HarperFast/nextjs#96](https://github.com/HarperFast/nextjs/issues/96) · Date: 2026-12-14

## TL;DR

- **Choose option B**: put the build ID in the key of build-dependent entries, as `<app>:<buildId>:<Next key>`. Data Cache entries keep `<app>:<Next key>`.
- A new build cannot read the previous build's page shell, so it never serves HTML that points at deleted chunks.
- Rolling deploys don't thrash, and a rollback finds its build's entries again. The cost is orphaned rows from old builds.
- **Identity (revised 2026-12-15, see below):** `<BUILD_ID>.<digest of the file names under .next/static>`, computed by the plugin and registered with the app's cache namespace. A `BUILD_ID` shared by builds with different chunks no longer defeats the fix.
- **Scoped entries:** `APP_PAGE`, `APP_ROUTE`, `PAGES`, and `REDIRECT` (which is read as `PAGES`). **Shared:** `FETCH` (`fetch()`, `unstable_cache`) and `IMAGE`.
- Tags stay unscoped, so `revalidateTag`, `revalidatePath`, tombstones and tag sweeps reach every build's rows. Nothing in `cacheInvalidation.cts` changes.
- **Cleanup (revised 2026-12-15):** a rendered row is kept for its `revalidate` plus the table's 7 days (or its own `expire`, if sooner), so old builds' rows lapse within a week of their stale window. This change does not extend the sweep.
- **Migration:** existing `<app>:<key>` page rows are never read again. Each page renders once after the upgrade. No manual step is needed.

## Revision, 2026-12-15

Sections 3, 5, 7 and 8 below describe the first implementation. Two things changed after review on [#96](https://github.com/HarperFast/nextjs/issues/96#issuecomment-7710669797):

- **Identity is no longer `BUILD_ID` alone.** [#82](https://github.com/HarperFast/nextjs/issues/82) is weighing setting `BUILD_ID` to Harper's deployment ID on every node that builds. Those nodes would share an ID while webpack may name chunks differently: Ethan saw 1 of 8 chunk names differ between two Turbopack builds with a random action key, and nobody has checked webpack. Keyed by `BUILD_ID` alone, they would serve each other shells naming chunks they lack, which is #96 between nodes.
  - The key is now `<BUILD_ID>.<first 16 hex of sha256 over the sorted relative paths under .next/static>` (`src/pageBuildKey.ts`).
  - Next names static files by content hash, so the names stand in for the contents: same files share pages, any difference separates them.
  - Only names are listed. Nothing is read or hashed from `.next/server`, which was the Section 3 objection to the artifact digest. Nodes that share a `generateBuildId` on purpose still share pages when their chunks match.
  - Next 16 writes no `app-build-manifest.json` (checked on a 16.3.3 webpack build), so hashing `build-manifest.json` with it would have missed the per-route chunks listed in `page_client-reference-manifest.js`. Listing `.next/static` covers webpack and Turbopack, CSS and fonts too.
- **The sweep is out of scope.** Extending `HARPER_NEXTJS_SWEEP_OLD_BUILDS` to page rows goes in the same code [#94](https://github.com/HarperFast/nextjs/issues/94) reports deleting live `'use cache'` entries on 16.4+, so it moves to #94's fix. `buildSweep.ts` is unchanged from `main`. Old page rows expire on their own.

## 1. Which kinds depend on the build

Next's `CachedRouteKind` (value kinds) is `APP_PAGE, APP_ROUTE, PAGES, FETCH, REDIRECT, IMAGE`. `IncrementalCacheKind` (the `get` context's kind) is `APP_PAGE, APP_ROUTE, PAGES, FETCH, IMAGE`. Both are verified identical in 15.5.15, 16.2.4, 16.3.8 and 16.3.3 (`dist/server/response-cache/types.d.ts`). Next 14.2.35 uses `PAGE, ROUTE, FETCH, REDIRECT, IMAGE` and passes `kindHint: 'app' | 'pages' | 'fetch'` on `get`.

| Kind | Content | Scope | Why |
| --- | --- | --- | --- |
| `APP_PAGE` | HTML / RSC (PPR shell, postponed state) | build | References the build's chunks; this is the bug |
| `APP_ROUTE` | Route-handler body | build | Output of the build's code; stock Next isolates it per build in `.next/server/app` |
| `PAGES` | Pages Router HTML + JSON | build | Same as `APP_PAGE` |
| `REDIRECT` | Pages Router redirect | build | Set with no `fetchCache`, read with `kind: PAGES`, so it must follow `PAGES` |
| `FETCH` | `fetch()` / `unstable_cache` data | shared | Data, not rendered output. Sharing it across builds and nodes is what a replicated Data Cache is for |
| `IMAGE` | Optimized image | shared | Only reaches the handler on Next 16 with `images.customCacheHandler` (verified in `next-server.js`). Stock Next keeps `.next/cache/images` across rebuilds too |

**How the handler classifies a call.** `set` carries no kind, so the handler relies on the signals Next itself uses to split route and fetch storage. In 16.3.8, `getRouteCacheKey` is applied exactly when `!ctx.fetchCache` on `set` and `ctx.kind !== FETCH` on `get` (verified in `incremental-cache/index.js`).

- `get`: shared if `ctx.kind` is `FETCH` or `IMAGE`, or `ctx.kindHint === 'fetch'` (Next 14). Everything else is scoped.
- `set`: shared if `ctx.fetchCache === true`, or the value's kind is `IMAGE`. Everything else is scoped.
- An unrecognized shape falls to **scoped**. A wrong guess there costs a render, while a wrong guess the other way serves another build's output.

## 2. Options

| | A. Build ID on the row | B. Build ID in the key (chosen) |
| --- | --- | --- |
| How | `set` stores `buildId` on the row; `get` treats a mismatch as a miss | Scoped keys become `<app>:<buildId>:<key>`; `get` picks the key from `ctx.kind` before reading |
| Rolling deploy | Old and new nodes overwrite each other's row for every shared route. Each mismatch is a full render plus a write until the old nodes are gone. Under PPR every render is a full shell prerender | Each build reads and writes its own rows. No thrash |
| Rollback | The new build has overwritten the rows, so the rolled-back build re-renders every page | The rolled-back build's rows are still there, if not expired or swept |
| Orphans | None: the row is replaced in place | One generation of page rows per build, until expiry or sweep |
| Schema | New `buildId` attribute | None |
| Read cost | Same one `get`, plus a compare | Same one `get` |
| Tags / tombstones | Unaffected | Unaffected (tags are unscoped) |

**Why B:** the bug is only visible during and after deploys, so deploy behavior decides. A trades a correctness bug for a performance cliff during every rolling deploy, and B has none. B's cost, orphaned rows, is bounded by expiry and can be cleaned up with the opt-in sweep (Section 5).

## 3. Identity

| Candidate | For | Against |
| --- | --- | --- |
| `.next/BUILD_ID` (chosen) | Next's own build identity. `'use cache'` keys carry it through 16.4, so both handlers agree. Free to read. Same on every node for a prebuilt deploy. A user who builds on each node can set `generateBuildId` (for example, to the commit SHA) to share entries across nodes | `generateBuildId` returning a constant makes every build look the same |
| Artifact digest (`buildIdentity` in `versionedCache.cts`) | Catches a reused `BUILD_ID` | Hashes all of `.next/server` on every worker start. Its I/O grows with build size, and the versioned cache pays it only because it opts in. It would also break cross-node sharing for per-node builds that set `generateBuildId` on purpose, and diverge from how `'use cache'` is keyed |

- **Plumbing:** `plugin.ts` `serve()` already calls `registerCacheNamespace(scope.directory, scope.appName)`. It now also passes `getBuildId(scope)` for production and nothing in dev. The handler resolves `{ prefix, buildId }` from `serverDistDir` exactly as it resolves the prefix today, including the no-`serverDistDir` middleware case.
- **No build ID:** scoped kinds are not cached (`get` misses, `set` is skipped). `FETCH` is unaffected. This follows the existing rule that a handler which cannot tell its app caches nothing.
- **Registry shape changes**, so the global registry symbol moves from `.v1` to `.v2`. Two different plugin versions loaded in one process then fail to "no namespace, cache off" rather than misreading each other's entries.
- **Reused `BUILD_ID`:** a README note, as the issue proposes. Detecting it reliably would need the digest.

## 4. Interactions

| Area | Effect | Label |
| --- | --- | --- |
| `revalidateTag` / `updateTag` | Tombstones are keyed by tag and compared to `lastModified`; key layout is irrelevant | verified (`cacheInvalidation.cts` `tagState`) |
| `revalidatePath` | Becomes implicit `_N_T_/…` tags; same as above | verified |
| Hard-expiry tag sweep | Finds rows through the `tags` index and deletes by `id`, so it also deletes old builds' rows carrying the tag | verified (`sweepTable` uses `rowsTagged`, no key parsing) |
| `revalidatedTags` (on-demand) | Per request, tag-based; unaffected | verified |
| Next's in-memory LRU | Keyed without our prefix but per process; a deploy restarts the process | verified |
| `next dev` | `IncrementalCache.get` returns null for non-`FETCH` kinds in dev, and `set` returns early unless `fetchCache` (verified in 14.2.35, 15.5.15, 16.3.8). Scoped kinds never reach the handler, so dev registers no build ID | verified |
| `'use cache'` (`UseCacheHandler`) | Separate table, unchanged | verified |
| Versioned FS cache | Separate handler, unchanged | verified |
| Next 16.3.8+ `/route-cache/<kind>/<sha>/$<path>` keys | Wrapped like any other key; `toStorageKey` truncation keeps the `<app>:<buildId>:` prefix | verified (`storageKey.cts`) |
| Next 16.5.1 | Same kind names, dev short-circuits, and `fetchCache` / `kind` split as 16.3.8 | verified (fixture `node_modules`) |
| Next 16.4 | Same kind names, dev short-circuits, and `fetchCache` / `kind` split as 16.3.8 | source read (16.4.6 tarball: `incremental-cache/index.js`, `response-cache/types.js`, `patch-fetch.js`, `unstable-cache.js`); not run |

## 5. Old rows and cleanup

- An old build's page row lives until the earlier of the table `expiration` (7 days) and its own `expiresAt`.
- **ISR pages with `revalidate` get `expire = expireTime`, a year by default** (`config-shared.js`). `entryExpiresAt` pins those rows for that year, so each deploy can leave a generation pinned for a year. Without the sweep this is space growth, not a correctness risk.
- **Extend the opt-in sweep** (`buildSweep.ts`, `HARPER_NEXTJS_SWEEP_OLD_BUILDS`). It runs 5 minutes after start, on one worker per node, and deletes these `nextjs_isr_cache` rows:
  - `<app>:<buildId>:/…` where `<buildId>` is not in the keep set. The keep set is the same as for `'use cache'`: the current build, `development`, and every app's latest successful build in `nextjs_build_info`.
  - Legacy unscoped page rows (`<app>:/…`, and pre-2.5.2 bare `/…`). After this change nothing reads them.
  - It never deletes `FETCH` rows. Their Next keys are SHA-256 hex digests (patch-fetch, and `unstable_cache` via `generateCacheKey`/`fetchCacheKey`, verified in 14 and 16), so after the app prefix they never start with `/` and never contain `:/`.
- The ISR half parses keys this plugin writes, so it is not exposed to the `'use cache'` misparse on 16.4+ ([HarperFast/nextjs#94](https://github.com/HarperFast/nextjs/issues/94)). It still shares that opt-in flag, so the README's warning stands for anyone with 16.4+ `'use cache'` apps.
- Deleting a row that an old node in a rolling deploy is still serving costs it one render, the same trade the existing sweep makes.

## 6. Migration

- Rows written by 2.5.2 (`<app>:/index`) are not read after upgrading, so each page renders once. This matches what the 2.5.2 prefix change did. No manual delete is needed.
- The previous workaround (delete page rows after each deploy) becomes unnecessary.
- `FETCH` rows keep their keys and are served without regenerating.

## 7. Implementation steps

1. `cacheNamespace.cts`: registration takes an optional `buildId`. Add `cacheNamespaceFor(serverDistDir)` returning `{ prefix, buildId? }`, replacing `cacheKeyPrefixFor` (its only caller is the handler). Bump the registry symbol to `.v2`.
2. `plugin.ts`: pass `config.dev ? undefined : getBuildId(scope)` to `registerCacheNamespace`.
3. `CacheHandler.cts`: classify the call as scoped or shared (Section 1) and build the key from that. A scoped call with no build ID misses on `get` and skips the write on `set`.
4. `buildSweep.ts`: add `isrBuildOfKey` and sweep `nextjs_isr_cache` alongside `nextjs_use_cache`.
5. Unit tests in `CacheHandler.test.ts` / `buildSweep.test.ts`:
   - a new build misses the old build's page;
   - a rollback hits again;
   - `FETCH` (15/16 and 14 shapes) and `IMAGE` are shared;
   - `REDIRECT` round-trips through `PAGES`;
   - dev / no build ID caches no pages but still caches `FETCH`;
   - a tag invalidation still withholds a scoped entry;
   - the sweep deletes other builds' and legacy page rows and keeps `FETCH` rows.
6. Integration test with the `startFixture().restart()` harness on `next-16-ppr`: build A, request a PPR page with a client marker, restart into a rebuilt B with a changed marker, and assert B's marker only, with every referenced chunk returning JavaScript.
7. README (Caching, Schema, Upgrading, sweep bullet) and `src/DESIGN.md` note.
8. End-to-end: the issue's repro (Next 16.3.3, `prebuilt: true`, Harper Pro 5.4.4 container), A then B, with no manual delete.

## 8. Results

First implementation (`ed8fd42`, BUILD_ID-only key):

| Check | Result |
| --- | --- |
| Unit (`npm test`) | 270/270 pass. With scoping removed from the compiled handler, the new build-scoping tests fail (observed) |
| Integration `next-16-build-scope.pw.ts` (Next 16.5.1, Turbopack) | Pass. Against published 2.5.2 it fails: the rebuilt app serves `BUILD_MARK_A` (observed) |
| Existing `next-16-caching`, `next-16-ppr`, `next-16-use-cache` | 16/16 pass |
| E2E repro (Next 16.3.3, webpack, Harper Pro 5.4.4, `prebuilt: true`, `deploy_component` with restart) | After B: `/` serves only `BUILD_MARK_B` and B's page chunk, all 6 chunks return JS, and A's page chunk is a 404. No manual delete. The `unstable_cache` (FETCH) row keeps its key and value across builds. `'use cache'` gets a new per-build row from Next, as before (observed) |

Revised key (`f9b7f1a` onward):

| Check | Result |
| --- | --- |
| Unit (`npm test`, at `c1694ca`) | 275/275 pass; `tsc --noEmit` clean. Mutations, each failing only its own test: a BUILD_ID-only key in `pageBuildKey`; no expiry cap on rendered rows; no `expiresAt` for a rendered row without `expire` (observed) |
| Key cost on a real build (Next 16.3.3, webpack, 104 static files) | About 2 ms; the same build gives the same key on each run (observed) |
| Two-node cluster, at `f9b7f1a` (Harper Pro 5.4.4, Next 16.3.3 webpack, `prebuilt: true`, `deploy_component` with `restart=rolling`, `replicated=true`) | Build A deployed with no cache clear: both nodes return 200 with no failing scripts. One new row `<app>:<BUILD_ID>.<digest>:/[[...page]]`, read by both nodes (`lastModified` unchanged on the second pass), so nodes share it. Rows from 2.5.2 are ignored (observed) |
| Same cluster, build B with renamed chunks (one `NEXT_PUBLIC_*` value changed: the webpack runtime chunk and 12 other static files differ), no cache clear | After both nodes restarted: two check passes on the load balancer and each node return 200 with only B's root scripts, all loading as JS. A's and B's rows both present under their own keys (observed) |
| Same cluster, a probe every few seconds through B's rolling restart | 26 samples, none mixing builds. Two transient failures, an A page fetched just before a node restarted whose script was fetched just after: deployment skew (#82), not #96 (observed) |
| Cross-model review (codex `gpt-6-luna`, Gemini `gemini-4-hydrogen-high`, Claude domain pass), 4 rounds ending in a full round at `7c1ae0e` | Converged, nits only. `c1694ca` addresses those nits and was not re-reviewed |
| Integration tests on the revised key | Not run: the machine's loopback aliases were missing |

Validation follow-up (2026-12-21, on `c1694ca` plus the test and refactor commits after it; Harper 5.3.4, one node):

| Check | Result |
| --- | --- |
| Integration `build-scope.pw.ts` (replaces `next-16-build-scope.pw.ts`): build A, rebuild to B, then roll back to A's own `.next`, on Next 14.2.35, 15.5.31 and 16.5.1 | 3/3 pass. B serves only its page and chunks; A, rolled back, reads the row it wrote before the rebuild, and neither row is rewritten (observed) |
| Same test with the handler made to read and write an unscoped copy of each page | 3/3 fail: the rebuilt app serves `BUILD_MARK_A` (observed) |
| Integration `next-16-caching.pw.ts`, a page with `revalidate` of 30 days | Harper's expiry on the row is `lastModified` plus 37 days. With the expiry rule removed it is a year, Next 16.5.1's `expire` (observed) |
| Unit (`npm test`) | 284/284 pass. The post-`prepare` checks moved to `pageBuildKey.ts` (`readPageBuildKey`, `uncachedPagesReason`) so each branch has a test: another `distDir`, a `.next` that changed, no chunks, unreadable static files or BUILD_ID |

## Open items

- Next 16.4: kinds and the `fetchCache` / `kind` split are read from source, not run. 16.5's durable `'use cache'` keys are out of scope.
- Rollback is tested end to end by restoring a build's own `.next` (`build-scope.pw.ts`). Activating a kept release through `deploy_component` is not: [HarperFast/harper#3748](https://github.com/HarperFast/harper/issues/3748) blocks it for a release that loaded this plugin through `package:`.
- Next 14 caches no rendered pages in the process that ran `next build`: `NEXT_PHASE` stays at the build phase, so its server reads an empty prerender manifest and renders every page dynamically (observed, 14.2.35). It predates this change and is not addressed here; a `prebuilt` deploy, or the next restart, caches normally. `build-scope.pw.ts` restarts the Next 14 fixture after each build for this reason.
- The row expiry is observed on one node. That the expiry replicates with the row is not checked.
- No ISR sweep (revised 2026-12-15): `set` caps a rendered row's `expiresAt` at its `revalidate` plus the table's 7 days. Deleting old rows sooner belongs to [#94](https://github.com/HarperFast/nextjs/issues/94). Rows written by 2.5.2 keep their expiry (7 days, or a `cacheLife` `expire` up to a year); the README gives the manual delete. Next 14 sends no `cacheControl`, so its rendered rows stay on the table's 7 days, as before.
- A reused `BUILD_ID` is covered by the static-name digest, except where `.next/static` has no chunks; the plugin warns then.
- A `distDir` other than `.next` turns off rendered-page caching (warned). Keying from `nextConfig.distDir` would need the key computed after `app.prepare()`; deferred.
- Builds on each node with no fixed `generateBuildId` produce different build IDs per node, so nodes stop sharing page entries. Each node renders its own. This is deliberate: two separate builds are not guaranteed to emit the same chunks.
- verify: no second reader has checked this plan; it rests on the author's own reality check against the sources below.

## Sources

- Issue [HarperFast/nextjs#96](https://github.com/HarperFast/nextjs/issues/96); related [#66](https://github.com/HarperFast/nextjs/issues/66), [#82](https://github.com/HarperFast/nextjs/issues/82), [#94](https://github.com/HarperFast/nextjs/issues/94)
- `src/CacheHandler.cts`, `src/cacheNamespace.cts`, `src/cacheInvalidation.cts`, `src/buildSweep.ts`, `src/plugin.ts`, `src/versionedCache.cts` at [`fc519eb`](https://github.com/HarperFast/nextjs/commit/fc519eb977d83c44885ce5048aabb5f15237f2f8)
- Next.js `dist/server/response-cache/types.d.ts`, `dist/server/lib/incremental-cache/index.js`, `dist/server/image-optimizer.js`, `dist/server/next-server.js`, `dist/server/config-shared.js` in the repo's `node_modules` (`next-14`, `next-15`, `next-16`, `next-16-route-cache`)
