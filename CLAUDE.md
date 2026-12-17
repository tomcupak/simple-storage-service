# Meta

This file is the source of truth for project conventions. Keep it compact — prose over code examples (code is in the repo), orientation points over exhaustive lists. Update it proactively when you discover a new convention, correct an outdated rule, or find that something here was wrong.

---

# What this project is

An S3-compatible object storage server: an AWS S3 clone with the S3 REST API, SigV4 authentication,
bucket policies, plus a management API and web UI for users, bucket access and a file browser.

---

# Architecture: apps and libs/domains

Apps communicate with each other only over HTTP — never via direct imports of each other's code.

- `apps/api` — management API for the web UI (JWT auth, JSON, versioned `/v1` routes, Swagger).
- `apps/s3` — the S3-compatible endpoint (SigV4 auth, XML, no versioning prefix, AWS route shapes).

They are separate apps because their auth, wire format and error contract have nothing in common:
the S3 app must answer every failure with an S3 `<Error>` XML document, the management API with
`{ code }` JSON. Both read and write the same Postgres database and the same blob store.

`libs/domains` contains **shared business logic and infrastructure** used by both apps: services,
NestJS modules, DTOs, types, auth decorators/guards. Apps keep their logic in `libs/domains` rather
than in the app itself; an app directory holds only controllers, guards, wiring and config.

- `libs/database` — Drizzle schema, migrations, `DbProvider`/`DbModule`, and `testing/`
  (`TestDatabase`, `TestSeed`) for integration tests.
- `libs/shared` — framework-level helpers without domain context (`Api.createErrorDto`,
  pagination, `RequestLogService`).

# Object data vs. metadata

Metadata (buckets, keys, versions, sizes, ETags, policies) lives in Postgres. Payload bytes live on
the filesystem under `STORAGE_DATA_PATH`, addressed by the opaque `storagePath` stored on
`object_version` / `multipart_part`. `StorageService` (`libs/domains/src/storage`) is the only code
that touches the filesystem; it never reads the database, and services never build paths themselves.

Payloads are always streamed, never buffered — the S3 app runs with `bodyParser: false` so object
bodies reach the storage service as a raw stream, and SigV4 verification sees the bytes as sent.

`StorageService.write` takes a `maxBytes` ceiling and enforces it *while* streaming, not only
against the announced `Content-Length` — an under-declared upload is cut off and its partial blob
removed. Both apps pass their own ceiling (`S3_MAX_SINGLE_UPLOAD_BYTES`, `API_MAX_UPLOAD_BYTES`).

# Encryption at rest (SSE-S3)

Every blob gets its own AES-256 data key, wrapped with `STORAGE_ENCRYPTION_KEY` and stored on
`object_version` / `multipart_part` (`encryption`, `encryption_key`). Encryption is recorded
**per version**, so turning it on or off never makes what is already stored unreadable, and a
read passes the version's own descriptor back to `StorageService`.

The payload cipher is AES-256-**CTR**, not GCM: a ranged `GetObject` must stay proportional to the
range, and CTR is seekable (`StorageCipher` advances the counter and drops the bytes before an
unaligned start). It authenticates nothing — that is the same guarantee SSE-S3 makes. The wrapped
data keys do use GCM. The wrapped key is a secret: never put it in a response body.

`x-amz-server-side-encryption` on a write may only ask for `AES256`; anything else is refused
rather than silently downgraded, so a caller asking for KMS does not believe it got it.

# S3 API conventions

- Every response, including errors, is XML built through `S3XmlService`.
- Domain errors reaching the S3 app are translated into `S3Exception` with an S3 error code from
  `S3Types.ErrorCodes`; `S3ExceptionFilter` renders them. Never let a Nest JSON error escape.
  The filter owns the domain-error → S3-code table (`DOMAIN_ERRORS`), so handlers do not wrap
  service calls in try/catch just to remap an error - add the mapping there instead.
- Authentication is SigV4 (`S3SignatureService` + `S3Guard`), which puts a `S3Types.RequestIdentity`
  on `res.locals.s3`. A request without an `Authorization` header is anonymous, not rejected —
  whether it may proceed is the bucket policy's decision.
- Authorisation on the S3 side runs through `S3AuthorizationService`: the bucket policy decides
  first (Deny wins, then Allow), and only when no statement matches does it fall back to bucket
  ownership, the `bucket_access` grants and the canned `BucketAcl`. Handlers call
  `resolveBucket({ req, name, identity, action, key })`, which resolves and authorises in one step.
  `req` is what lets `Condition` blocks be evaluated - leave it out and every request-bound
  condition key (`aws:SourceIp`, `aws:SecureTransport`, `s3:prefix`, ...) counts as missing.
- `Condition` evaluation lives in `PoliciesService`. A missing context key fails a positive
  operator and satisfies a negated one (`StringNotEquals`, `NotIpAddress`, ...); an operator the
  service does not implement never matches, so an unrecognised condition cannot widen an Allow.
- Only canned ACLs (`BucketAcl`) exist, and only on buckets. `PutBucketAcl` takes `x-amz-acl` or
  an XML body that reduces to one canned value - a grant list that does not is rejected rather
  than rounded down. Objects have no ACL: `?acl` on an object key is `NotImplemented`, which
  `S3RequestService.objectSubResource` is there to enforce.

## Routing and request shaping

S3 selects operations by HTTP verb plus a `?subresource` query parameter, which Nest cannot route
on. There is therefore exactly one handler per verb on each of the two controllers
(`S3BucketControllerV1` for `/:bucket`, `S3ObjectControllerV1` for `/:bucket/*key`), and the handler
dispatches on `S3RequestService.subResource(req)`. Every handler must call it - that is what turns
`?acl`, `?tagging` and the rest into `NotImplemented` instead of a wrong success.

Handlers take `@Res()` and write the response themselves (Nest would answer a POST with 201; S3
always uses 200). Request parsing lives in `S3RequestService`, response bodies and headers in
`S3ResponseService` - controllers hold no helpers.

Virtual-host style requests are rewritten to path style by `S3VirtualHostMiddleware`, which only
touches `req.url`: SigV4 canonicalisation reads `req.originalUrl`, i.e. the path the client signed.

## Listing and key order

S3 orders keys by raw UTF-8 bytes, which is not what the database's locale collation does, so every
key comparison in `ObjectsService` is forced to `COLLATE "C"`. Keys and common prefixes both count
towards `max-keys`, so a page is assembled batch by batch: emitting a folder skips everything inside
it, and the continuation token records whether the page ended on a key or on a folder.

# Quotas and usage

`libs/domains/src/usage` owns both "how much is stored" and "may this write happen". Usage is
derived from the metadata on every call rather than tracked incrementally, so it cannot drift out
of step with versions, delete markers and multipart aborts. `ObjectsService` calls
`assertQuota` twice per write: once on the announced `Content-Length` to refuse an over-quota
upload before streaming it, and once on the real size afterwards (deleting the blob on failure),
because a declared length is a claim rather than a guarantee.

# Rate limiting and request logging

`libs/domains/src/rate-limit` counts requests in Valkey (fixed window, `INCR` + `EXPIRE`), so
instances share one budget. An unreachable Valkey **opens** the gate rather than closing it — a
counter store is an accessory, not a dependency. Each app has its own guard: the S3 one runs
*after* `S3Guard` so the budget is spent by whoever holds the credential (not by whoever wrote an
access key id into a header), and answers `SlowDown`; the management one runs after `AuthGuard`
and answers `{ code: 'rate_limited' }`.

Both apps write one JSON line per finished request through `RequestLogService`, from an
`res.on('finish')` middleware — payloads are streamed, so a handler returns long before the last
byte and only the response event knows the real duration and status.

# Thumbnails

`GET /v1/buckets/:name/objects/thumbnail` renders WebP previews for the file browser with sharp
(`libs/domains/src/thumbnails`, `apps/api` only - `apps/s3` must not import it, so sharp stays out
of the s3 bundle). Server-side because objects are encrypted at rest and the browser would
otherwise download every full original just to draw a 128 px tile. The service only transforms a
stream it is handed; the controller resolves the version and opens the blob like `download`.
sharp is CommonJS at runtime but typed as an ES default export and the repo has no
`esModuleInterop`, so it is loaded through `thumbnails.sharp.ts`, never `import sharp from`.

There is no server-side cache: the response is `Cache-Control: private, no-cache` with the ETag
`"<etag>-t<size>"`, the browser revalidates, and a matching `If-None-Match` is answered 304 after
the version lookup but before the blob is read or decoded. A key can be overwritten, which is why
it revalidates instead of being cached blindly. SVG (untrusted vector rendering is attack
surface) and HEIC (prebuilt sharp has no HEVC) are deliberately unsupported; sources above
`THUMBNAIL_MAX_SOURCE_BYTES` answer 413.

The endpoint is not `@Audited` - a listing page fires up to a hundred of them and they would drown
the log - and it has its own rate budget (`@RateLimitBudget('thumbnail')`, `RATE_LIMIT_THUMBNAIL_MAX`,
a separate Valkey key) so thumbnails neither spend nor are blocked by the normal 600/min.

# Garbage collection

Metadata is always committed before its blob is deleted, so the store accumulates blobs no row
points at. `libs/domains/src/gc` sweeps them and aborts abandoned multipart uploads, on a cron, in
**`apps/api` only** — one sweeper, in the app that is not on the hot path of every object read.
It only removes what the database does not claim, and skips blobs younger than
`GC_BLOB_MIN_AGE_HOURS`: a payload is written before its version row is committed, so a fresh
blob may be an upload still in flight.

# Migration from MinIO

`libs/domains/src/migration` copies buckets, bucket policies, the versioning setting and the latest
version of every object from a MinIO (or any S3) server, talking plain S3 API through
`MigrationSourceService` - the only code that knows the AWS SDK's error shapes. Admin-only, because
the server connects to whatever host the caller names. Users/IAM and old versions are out of scope.

A job is a row (`migration_job` + one `migration_job_bucket` per bucket), processed by
`MigrationWorker` in **`apps/api` only**. Workers claim with `UPDATE ... FOR UPDATE SKIP LOCKED` and
keep a heartbeat; a `running` job with a stale heartbeat is simply claimed again, so a restart
resumes it from the last persisted ListObjectsV2 page. Resume is safe because an object whose local
copy has the same size and LastModified is skipped - ETags are never compared, MinIO's multipart
ETags (`md5-N`) are not ours. `ObjectsService.put` takes `lastModified` for exactly this; no
controller may expose it. Versioning is applied after the data, so the copy leaves no extra versions.
The source secret is stored encrypted and the body field is `secretAccessKey`, which audit redacts.

# Replication (HA)

`libs/domains/src/replication`, off unless `REPLICATION_ENABLED` - off, nothing below runs and no
write path gains a query. Postgres HA is the operator's (CNPG, Patroni, managed); the apps only
need one writable endpoint. Blobs are replicated by the apps themselves: every node
(`STORAGE_NODE_ID`) has its own data directory and exactly one node, the **leader**, serves traffic.

- **Leader = lease row** `storage_leader` in the primary database, never `pg_is_in_recovery()` of a
  local instance (apps connect to `-rw`, or Postgres is managed). Acquire-or-renew is one statement
  compared against the **database clock**; a node trusts a renewal only until a deadline on its own
  monotonic clock, so a node cut off from the database steps down before the lease can expire.
  api and s3 of one node share the node id and both renew. The standalone image refuses replication.
- **Fence:** every commit that makes a blob referenced (`commitVersion`, the part insert) checks the
  lease `FOR SHARE` inside its transaction (`assertLeaderInTransaction`), also refusing while
  `draining`. A refused commit deletes its fresh blob and answers a retryable 503.
- **Discovery** is the database too: nodes heartbeat into `storage_node` with their internal URL; no
  peer list is configured.
- **Transfer:** `apps/api` serves raw blobs (ciphertext, never decrypted) on a separate listener,
  `REPLICATION_PORT`, a second small Nest app started in `main.ts` - so a public ingress cannot expose
  it. Requests carry an HMAC of method, path and timestamp under `REPLICATION_SECRET`.
- **Follower** (`apps/api` only): pulls referenced-but-missing blobs from the leader - new rows by
  `created_at` with an overlap, plus a periodic full reconcile, which alone catches back-dated
  (migrated) rows and re-uploaded parts. Downloads land as `<uuid>.tmp-<uuid>` and are renamed after a
  size check; `listBlobs` hides temp files and GC removes stale ones. Lag goes to `storage_node`.
- **Read-through:** a node missing a referenced blob asks its peers before answering; nobody having
  it is `BlobUnavailableError` (503), not `NoSuchKey` - the bytes may come back with a node.
- **Per role:** GC on a follower only sweeps its own disk (no DB writes); the migration worker runs
  on the leader and yields its job on losing the role.
- **Steering traffic:** readiness means "healthy instance", *not* "leader" - a follower that is never
  Ready breaks a PodDisruptionBudget (draining the leader's node hangs) and StatefulSet rolling
  updates. Traffic finds the leader separately: `GET /_leader` (200 only when `isLeader()`, i.e. not
  a follower and not draining; for HAProxy/nginx checks) and, in Kubernetes,
  `ReplicationKubernetesLabelService` (`apps/api` only, `REPLICATION_KUBERNETES_LABEL=true`, needs
  `POD_NAME`): it PATCHes the pod's own label `storage/role` (`REPLICATION_KUBERNETES_LABEL_KEY`) to
  `leader`/`follower` through the in-cluster API (token re-read per call, failures only warn).
  It reconciles on role change and on `onDrainStart` of the role service, with a 1 s local check and
  a 60 s re-apply as safety nets, and forces `follower` in `onApplicationShutdown` - after the
  handover, which runs in `beforeApplicationShutdown`, so the timer must live that long. The Helm
  chart's public Services select `storage/role: leader`; its Role allows only `get`/`patch` on pods.
- **Handover** (`ReplicationHandoverService`, `beforeApplicationShutdown` of `apps/api`): a leader
  shutting down sets `draining` (fences all writes), followers run a full reconcile that starts after
  `draining_since`, and the lease moves (`epoch + 1`) to one that then misses nothing - or, after
  `REPLICATION_HANDOVER_TIMEOUT_SECONDS`, to the least-behind follower or nobody. The orchestrator's
  grace period must exceed that timeout. A crash skips all this; the lease just expires.
- **Overview:** `GET /v1/replication`, `POST /v1/replication/missing-blobs` (admin, not audited) feed
  the UI's "Replikace" page; the missing-blob check is about the answering node's disk only.

# Health endpoints

`apps/s3` answers `GET /_health` (liveness), `GET /_ready` (database + writable data path, 503 when
either fails; independent of the replication role, which the body only reports) and `GET /_leader`
(200 on the node serving traffic, 503 on a follower or a draining leader, body `{ role, draining }`). The leading underscore is not a legal bucket name, so the paths cannot
collide with `/:bucket`. The health controller is registered directly in `AppModule.controllers`
ahead of the S3 controllers — routes of an *imported* module are registered after that list,
which would put `/_health` behind `/:bucket`.

`apps/api` answers the same three paths (public, `@SkipRateLimit()`, outside `/v1` and Swagger).
Readiness fails on a **read-only** database too (`DbProvider.health()`: `pg_is_in_recovery()` or
`transaction_read_only`), so behind an HA endpoint traffic leaves an instance still connected to a
demoted primary. Errors that mean "the database is not there right now" (`isDbUnavailable`:
`08xxx`, `25006`, `57P0x`, dropped sockets) are answered 503 by both exception filters - S3
`ServiceUnavailable`, API `{ code: 'service_unavailable' }` - because SDKs retry a 503 and a
failover is not a bug. Pooled connections are retired after `POSTGRES_MAX_LIFETIME_SECONDS`, and
the pool has an `error` listener: without it a connection killed while idle crashes the process.
Migrations run under a Postgres advisory lock, so several `apps/api` instances may start at once.

# Audit log

Management operations are recorded declaratively: a handler carries `@Audited(AuditAction.x)` and
`AuditInterceptor` (registered globally in `apps/api`) writes one entry per call, on success and
on failure alike. The entry is assembled from the request, so handlers stay free of logging code.
Body and query end up in `detail` with `AuditTypes.REDACTED_FIELDS` masked - the log is readable
by admins and must never become a place to recover a password or a key from.

# Config files

Each app has a single `config` object exported from `app.config.ts`. Always embed new configuration
as a nested property inside that object — never export additional standalone config objects from the
same file. Shared env parsing lives in `ConfigProvider` (`libs/domains/src/config`), spread into the
app config.

# DB migrations

Migration files (`*.sql`, `*_snapshot.json`, `_journal.json`) are **never edited manually** — they
are always generated. If a change is needed, discard the current generated files and regenerate.

## Naming migrations

Always pass `--name` when generating so the file name describes the change:

```bash
npm run db   # prompts for the name, then runs drizzle-kit generate
```

Use snake_case describing what changed (e.g. `add_object_lock_columns`, `remove_bucket_acl`).

## Squashing migrations

Squashing is the only permitted exception to the no-manual-edits rule. Perform it on request
("squash migrations to N").

**Precondition:** migration N must already be applied on all environments including production.

Migrations live in `libs/database/src/core/migrations/`. Drizzle tracks applied migrations by
timestamp (`when` in the journal = `created_at` in `drizzle.__drizzle_migrations`). The hash is only
written on insert and never validated retroactively — so replacing the SQL content of an
already-applied migration file is safe.

**Steps:**

1. Concatenate SQL files `0000_*.sql` through `000{N-1}_*.sql`, append the original content of
   `000N_*.sql`, using `\n--> statement-breakpoint\n` as the separator. Overwrite `000N_*.sql`.
2. In `meta/_journal.json` remove all entries with `idx` 0 through N-1. The entry for N stays
   unchanged (`idx`, `when`, and `tag` must not change).
3. Delete SQL files `0000_*.sql` through `000{N-1}_*.sql`.
4. Delete snapshots `meta/0000_snapshot.json` through `meta/000{N-1}_snapshot.json`.

**Why existing DBs are safe:** Drizzle fetches only the last applied record and runs only migrations
where `folderMillis > lastDbMigration.created_at`. The squashed migration keeps its original
timestamp, so it is skipped on an existing DB and runs in full on a fresh one.

# Types files

Constants and types in `<entity>.types.ts` files must be wrapped in a namespace named after the
module (e.g. `BucketsTypes`, `PoliciesTypes`). This keeps IDE auto-imports grouped and unambiguous.

# Services

Helper functions in service files must be private methods on the class — never standalone functions
at module level outside the class.

# Controllers

Controllers must contain only endpoint handler methods — no helper functions and no module-level
constants.

The management API version is set once per controller (`@Controller({ path, version: '1' })`),
never per endpoint with `@Version`. A new version is a new `<entity>.controller.v2.ts`, not a
mix of versions inside one class.

- Helper functions → domain service (`libs/domains/src/<domain>/<entity>.service.ts`) or
  `libs/shared` for logic without domain context
- Constants → domain service or `<entity>.types.ts`

## Error response decorators

Use `Api.createErrorDto` from `@storage/shared` to define typed error response classes in the DTO
namespace, then reference them in controller decorators via `{ type: ... }`.

**In the DTO file** (`<entity>.dto.ts`, in `libs/domains/src/<domain>/`):

```ts
export namespace SomeDto {
  export enum ErrorCodes {
    SOME_ERROR = 'some_error',
  }

  export class SomeBadRequestError extends Api.createErrorDto([ErrorCodes.SOME_ERROR]) {}
}
```

**In the controller**: `@ApiBadRequestResponse({ type: SomeDto.SomeBadRequestError })`.

Never use `{ description: '...' }` alone — always `{ type: ... }` with a typed error DTO so Swagger
shows the possible error codes.

## Constraint violations

Drizzle wraps query failures in a `DrizzleQueryError` and keeps the driver's error as `cause`,
so a postgres error code is one level down. Use `isUniqueViolation` / `drizzleErrorCode` from
`@storage/database` rather than reading `err.code` directly - that reads `undefined` off the
wrapper and turns every constraint violation into a 500.

## Service error signalling

Services signal domain errors by throwing typed error classes, **not** by returning discriminated
unions or `null`/`false` for failure cases. Define them in `<entity>.types.ts` inside the module
namespace (e.g. `BucketsTypes.BucketNotFoundError` with a `code` property).

Both apps translate them centrally, so handlers do **not** wrap service calls in try/catch just to
remap an error - a new domain error only has to be listed in the filter to reach clients:

- `apps/api`: `ApiExceptionFilter` maps the error class to an HTTP status and answers with the
  error's own `code`, which is also what the DTO `ErrorCodes` enums are built from.
- `apps/s3`: `S3ExceptionFilter` maps it to an `S3Types.ErrorCode` and renders the XML `<Error>`.

A handler still uses `Api.gatewayException(...)` where the mapping depends on the endpoint rather
than on the error - for instance answering "not yours" as a 404 so guids cannot be enumerated.

# Non-null assertions

Avoid the non-null assertion operator (`!`) except where TypeScript's control-flow analysis genuinely
cannot narrow the type and a `null`/`undefined` value is structurally impossible at that point.
Prefer explicit checks (`?? fallback`, `if (!x) throw ...`, or a typed guard).

# DTOs

A numeric field that can arrive in a **query string** needs `@Type(() => Number)`: the app's
`ValidationPipe` transforms but does not convert implicitly, so `@IsInt()` alone rejects every
`?limit=10` as "not an integer". Body fields parsed from JSON already arrive typed.

Every `@ApiProperty()` decorator must include an explicit `type` option. Use primitive strings
(`'string'`, `'integer'`, `'boolean'`) for scalars, a class reference for nested objects, or `enum`
for enum fields (where `type` can be omitted). Never leave `@ApiProperty()` empty or with only
`nullable`/`required`/`description` options.

# Object upload through the management API

`PUT /v1/buckets/:name/objects?key=` takes the object payload as the raw request body, so an
upload of any size streams straight to `StorageService`. `apps/api` therefore boots with
`bodyParser: false` and registers the JSON/urlencoded parsers by hand, skipping
`config.body.rawPathPattern` - otherwise a `.json` file arriving as `application/json` would be
parsed and its stream drained before the handler ever saw it.

# Frontend

- `web/apps/storage` — the React app; `web/shared` holds cross-app CSS and types.
- Plain CSS with the tokens in `web/shared/index.css`; no CSS framework.
- Every user-facing string goes through `t()` from `src/i18n`. Czech is the source of truth and
  English is typed as `Record<TranslationKey, string>`, so a key without its counterpart fails
  the build rather than falling back silently.
- API failures are rendered by code, not by message: `apiErrorKey` maps the `{ code }` body to an
  `error.*` translation, and an unknown code falls back to the generic one. Components hold the
  thrown error in state and pass it to `<ErrorText error={...} />` instead of a message string.
- Object payloads bypass the generated client: `src/api/transfer.ts` calls the same endpoints
  through the shared Axios instance because uploads need `onUploadProgress` and downloads need
  `responseType: 'blob'`, neither of which Orval's fixed-config mutator can express.
- The API client is generated by Orval (`npm run orval:web-storage`) from the running management
  API's Swagger document, with `customInstance.ts` as the mutator. Until generation is wired up,
  `web/apps/storage/src/api/client.ts` is a hand-written stand-in with the same shape — see TODO.MD.
- The file listing shows a 32px thumbnail (or a type icon) per object. `lib/thumbnailCache.ts` fetches
  `/objects/thumbnail` through a module-level queue (4 concurrent, abortable while queued) into an LRU of
  object URLs keyed by `bucket|key|etag|size`. Entries are reference counted by `useThumbnail` and
  eviction skips held ones, so a mounted URL is never revoked. Rows load lazily via IntersectionObserver.
- `ObjectPreview` is a dispatcher: `ImageViewer` (zoom/pan by transform on one `<img>`, gallery over the
  listing page, 512 thumbnail as placeholder), `PdfViewer` (pdf.js, canvas pages rendered only while near
  the viewport) or the text preview. pdf.js is imported only through `import('../lib/pdfjs')`, so it and
  its worker are separate chunks; keep it out of static imports. File-type detection (content type, then
  extension for missing/octet-stream) lives in `lib/fileType.ts`.
- Auth state lives in `web/apps/storage/src/store/auth.tsx`; access tokens in `localStorage`, with
  refresh-token rotation on load.

# Deployment

`docker/Dockerfile` has one `build` stage and four runtime targets (`api`, `s3`, `web`,
`standalone`); the web image writes `config.json` from `API_URL` at container start, because a
static bundle cannot bake the API address in. `docker-compose.prod.yml` wires the first three
together, `deploy/*.service` are systemd units for a deployment without containers, and
`.github/workflows/release.yml` pushes images on a `v*` tag.

Every image is published for `linux/amd64` and `linux/arm64` as one manifest list per tag (no
arch suffixes). The `build` stage is pinned to `$BUILDPLATFORM` because its output is
architecture-neutral; only the runtime stages' installs run under QEMU, so keep anything
arch-specific (native modules, downloaded binaries) out of `build` and in the runtime stages.

OS packages are deliberately unpinned (`apk upgrade` + `apk add`), so security fixes arrive by
rebuilding. The release therefore takes only the `build` stage from the GHA cache
(`no-cache-filters` on the runtime target, `pull: true`): a cached `apk` layer is reused for as
long as the base image digest stays the same and kept shipping the first build's Postgres.

## The standalone image

`--target standalone` is the whole product in one container - both apps, the UI, Postgres and
Valkey - supervised by s6-overlay, whose service tree is `docker/standalone/rootfs`. It is a
separate target rather than a separate Dockerfile so it shares the `build` stage and its cache;
the two bundles' generated dependency lists are merged into one `node_modules` by
`docker/standalone/merge-package-json.mjs`, which fails the build if the same package appears at
two versions.

Its shape is fixed by two decisions. Everything persistent is under one root (`STORAGE_ROOT`,
`/data`): object payloads, the Postgres cluster and the Valkey data are only meaningful together,
so a deployment mounts and backs up one thing. And nginx serves the UI on `WEB_PORT` (4242) while
proxying `/api/` to the management API, so `API_PUBLIC_URL` can default to a relative path - the
browser stays on one origin and CORS never enters the picture. The S3 endpoint listens on 443,
the port AWS serves S3 on, which is why the node binary carries `cap_net_bind_service`.

The container refuses to boot without the values that have a working default in
`ConfigProvider` and must not keep it (`JWT_SECRET`, `CRYPTOGRAPHIC_PASSWORD`,
`STORAGE_ENCRYPTION_KEY`, `BOOTSTRAP_ADMIN_PASSWORD`, `S3_PUBLIC_URL`) -
`storage-env-check` reports all of them at once and exits, and `S6_BEHAVIOUR_IF_STAGE2_FAILS=2`
turns that into a container exit. A new must-have variable is added there, not in the app.

`BOOTSTRAP_ACCESS_KEY_ID` / `BOOTSTRAP_SECRET_ACCESS_KEY` are an optional pair that makes `apps/api`
create a fixed S3 key for the bootstrap admin (`AccessKeysService.ensureBootstrapKey`), for dev/CI
stacks that need a known credential. It only ever inserts - an existing key, deleted or disabled
included, is left as the admin made it (with a warning in the log). The owner is looked up by
`BOOTSTRAP_ADMIN_EMAIL`; without such a user the key is skipped, not failed. The format rules live
in `AccessKeysTypes.parseBootstrapKey` (the app config throws on a bad pair) and are mirrored in
`storage-env-check`; keep the two in step.

`docker/standalone/DOCKERHUB.md` is the image's Docker Hub page, published by
`.github/workflows/release.yml` alongside the image it describes. It is the reference for the
image's environment variables - a new knob in the standalone image belongs in that table and in
`.env.standalone.sample`.

The release needs `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` as repository secrets, and the token
needs read/write/**delete** scope: the description is a PATCH on the repository itself, which a
read/write token is refused with 403. Missing secrets fail the job rather than skipping the push -
a release that silently went nowhere is worse than one that failed.

The backend is built by rspack (`"builder": {"type":"rspack"}` in `nest-cli.json`; Nest 12 deprecates
webpack). Nest's rspack defaults compile with swc, which only strips types, so `typeCheck: true` makes
the CLI run tsc first and fail the build on a type error. They also keep `node_modules` external
(`webpack-node-externals`, the one remaining webpack-named devDependency, Nest requires it). Each app's
`rspack.config.mjs` calls `rspack.common.mjs`, a *factory* extending Nest's defaults - Nest spreads the
project config over its defaults shallowly, so a plain object would replace `output`/`plugins`/`module`.
Its small `GeneratePackageJsonPlugin` writes `dist/apps/<app>/package.json` with exactly the externals the
bundle requests, at their installed versions; the Docker runtime stages install from it.
`exportsPresence: false` is there because swc erases type-only namespaces (`FooTypes`), which
`design:paramtypes` metadata still imports.

Only `apps/api` runs the migrations; `apps/s3` expects the schema and is ordered after it.
`npm run build` builds **both** apps explicitly (`nest build api && nest build s3`) — a bare
`nest build` in this monorepo has no default project and silently produces nothing.

# Unit tests

- Framework: Jest + NestJS Testing (`@nestjs/testing`)
- Name the file `<name>.service.spec.ts` next to the tested file
- Test in isolation: mock dependencies via `{ provide: X, useValue: mockX }`
- Define mocks as `const mockX = { method: jest.fn() }` at module level
- `jest.clearAllMocks()` in `beforeEach`
- Prefer `expect.objectContaining()` over exact full-object matching
- For error handling: assert the thrown typed error class (e.g. `rejects.toThrow(SomeTypes.SomeError)`)
- Use helper factory functions (`makeBucket`, `makeDocument`) for repeated test objects
- ESLint is relaxed for spec files (see `eslint.config.mjs`)
- Private methods: test through the public interface — exception is methods with non-trivial
  combinatorial logic (SigV4 canonicalisation, policy wildcard matching) where the public-method
  setup adds unnecessary boilerplate; use `service['privateMethod'](...)` in that case

**Service instantiation** — two equally valid patterns: direct (`new MyService(mockDep as any)`) or
via `Test.createTestingModule` when DI resolution matters.

# DB integration tests

Use when you need to verify actual DB behavior: upsert conflict resolution, unique constraints,
query filtering, key ordering. Place them in the **same `.spec.ts` file**, after the unit tests,
in a `describe('DB', ...)` block. DB connects to `core_test` (localhost:10400 by default, same
Postgres container as dev).

`@storage/database/testing` owns the plumbing: `TestDatabase.connect()` (migrates once per Jest
worker), `.truncate()` in `beforeEach`, `.close()` in `afterAll`, and `TestSeed`, whose helpers
insert only the FK prerequisites a test needs and return the row via `.returning()`.

# E2E tests

`apps/s3/src/s3/s3.e2e.spec.ts` boots the real `AppModule` on an ephemeral port and drives it with
`@aws-sdk/client-s3`. The app config reads `process.env` at import time, so the test environment is
set at the top of the file and the module graph is pulled in with dynamic `import()` inside
`beforeAll`. This is the only test that can show the AWS SDKs agree with us — it is what caught
the canonical query being sorted by locale instead of by bytes.

`s3.minio.e2e.spec.ts` does the same with the `minio` v8 client, replaying exactly what the ZFP
backend's `FilesService` does (bucket bootstrap with a public `Allow` policy and `DELETE ?policy`
on private buckets, put/stat/get/remove, anonymous reads). Where MinIO and AWS disagree we follow
AWS and change the consumer, not the server.

SigV4 is additionally pinned against AWS in `s3.signature.vectors.spec.ts`: the canonical request
is transcribed from the published `aws-sig-v4-test-suite` vector, and the signatures are what
`@smithy/signature-v4` produces for the same inputs. Never "fix" one of those expectations to
match our output.

# Running Jest (WSL)

`node` is not on PATH by default — prefix every jest invocation with the nvm bin directory of the
current user (`ls ~/.nvm/versions/node` shows which versions exist; the repo needs >= 26.15.1):

```bash
PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH" NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest --testPathPatterns="<pattern>" --no-coverage
```

Note: `--testPathPattern` (singular) is deprecated; use `--testPathPatterns` (plural).

Nest 12 packages are ESM-only and Jest can `require()` them only with `--experimental-vm-modules`
(`npm test` sets it; a bare `jest` fails with "Must use import to load ES Module").
TypeScript is 6.x (required by `@nestjs/schematics` 12): `tsconfig.json` sets `strict: false`
explicitly (TS 6 flipped the default, this repo was written without it), lists `types`
(`node`, `jest`; TS 6 no longer auto-includes `@types/*`) and has no `baseUrl` (deprecated;
`paths` are relative to the tsconfig).

# Ports

Development, and the split deployment:

| Service | Port |
| --- | --- |
| Postgres | 10400 |
| Redis | 10401 |
| Management API | 10410 |
| S3 API | 10411 |
| Web UI (vite) | 10412 |

The standalone container publishes different ones, because there it is the product's own address
rather than a slot in a dev machine: the UI on **4242** and the S3 endpoint on **443** — the port
AWS serves S3 on, so a client needs no port in its endpoint URL. The management API keeps 10410
but is reached through nginx at `/api` on the UI's port.
