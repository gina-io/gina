# Gina

[![npm version](https://img.shields.io/npm/v/gina)](https://www.npmjs.com/package/gina) [![npm downloads](https://img.shields.io/npm/dm/gina)](https://www.npmjs.com/package/gina) [![GitHub stars](https://img.shields.io/github/stars/gina-io/gina)](https://github.com/gina-io/gina/stargazers) [![Tests](https://github.com/gina-io/gina/actions/workflows/test.yml/badge.svg)](https://github.com/gina-io/gina/actions/workflows/test.yml) [![Socket](https://img.shields.io/badge/Socket-view%20analysis-blue)](https://socket.dev/npm/package/gina) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/gina-io/gina/badge)](https://scorecard.dev/viewer/?uri=github.com/gina-io/gina) [![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D%2022-brightgreen)](https://nodejs.org) [![Bun >= 1.2](https://img.shields.io/badge/Bun-%3E%3D%201.2-brightgreen)](https://bun.sh) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

> **Documentation:** [gina.io/docs](https://gina.io/docs/) · **Issues:** [GitHub](https://github.com/gina-io/gina/issues) · **Changelog:** [CHANGELOG.md](./CHANGELOG.md) · **Security:** [SECURITY.md](./SECURITY.md)

MVC framework for Node.js and Bun with built-in HTTP/2, multi-bundle architecture, and scope-based data isolation — no Express dependency.

- **HTTP/2 first.** Built-in `isaac` server with TLS, h2c, ALPN, HTTP/1.1 fallback, and full CVE hardening (Rapid Reset, CONTINUATION flood, RST flood, HPACK bomb) — all on by default.
- **Multi-bundle.** One project hosts multiple independent bundles (API, web, admin, …). Each bundle has its own routing, controllers, models, and config. Share code via the project layer.
- **Scope isolation.** Run `local`, `beta`, and `production` from the same codebase. Scopes propagate through routing, config interpolation, and data (every DB record is stamped with `_scope`).
- **Batteries included.** Forms & validation, sessions, uploads, async jobs, response caching, CSRF, security headers, route authorization, audit trail, i18n, OpenAPI + MCP generation — built in, not bolted on.

## Features

| Feature | Detail |
| --- | --- |
| HTTP/2 server | Built-in `isaac` engine — TLS, h2c, ALPN, HTTP/1.1 fallback, 103 Early Hints, RFC 9218 request priorities, CVE-hardened |
| Multi-bundle | One project, N independent bundles with shared config and project layer |
| Scope isolation | `local` / `beta` / `production` — per-request and per-record |
| MVC routing | `routing.json` — declare routes in config, not code; an index built once per routing table narrows each cold match to the rules the URL could reach, and a hot path is served from the route cache |
| Fast lane | Opt-in JSON routes without a controller — `param.lane` names a handler module under `lanes/` that answers with `ctx.json()` / `ctx.error()`; the request id, CORS, the bundle's session and CSRF middleware, the metrics and the error envelope stay as on any route |
| Async/await | Controller actions can be `async`; rejections routed to `throwError` automatically |
| WebSockets | WS routes in `routing.json` (`"method": "ws"` + channel handlers, `:param` paths); WebSocket-over-HTTP/2 (RFC 8441) |
| ORM / entities | EventEmitter-based entity system; SQL files auto-wired to entity methods |
| Connectors | Couchbase, MongoDB, ScyllaDB / Cassandra, MySQL, PostgreSQL, Redis, SQLite, AI (LLM) — loaded from project `node_modules` |
| AI connector | Any LLM provider via named protocol (`anthropic://`, `openai://`, `ollama://`, …) — unified `.infer()`, token streaming via `.stream()`, inference-as-a-job via `self.inferAsync()` |
| Template engine | [`@rhinostone/swig`](https://github.com/gina-io/swig) — maintained fork with CVE-2023-25345 patched; streaming SSE/chunked via `renderStream()`. Nunjucks supported as opt-in via `render.engine = "nunjucks"` or per-section `"ext": ".njk"` |
| Forms & validation | One rule engine for client and server — live checks, cross-field rules, ARIA states, localised messages; the server enforces the same rules on submit. A form can swap its HTML answer into any element of the page, htmx-style (`data-gina-form-target` / `-swap` / `-select`), and update elements elsewhere out of band (`data-gina-swap-oob`); the server can retarget, reswap or reselect that answer with `X-Gina-Retarget` / `-Reswap` / `-Reselect` response headers. Two answers replacing the same region coordinate on their own — derived from the swap strategy, with no attribute to write — and `data-gina-form-sync` overrides that where it is wrong, while `data-gina-form-disabled-elt` holds controls disabled for the life of a request |
| DTOs | `gina.dto` schema builder — request validation with localised 422s (`param.dto`), response shaping (`param.responseDto`), JSON Schema export |
| Sessions | Hardened session plugin (SameSite / HttpOnly / Secure defaults) — Redis, SQLite, MongoDB, Couchbase, and ScyllaDB stores; session-id rotation on login, per-bundle login and remember-me cookie lifetimes from `security.json`, opt-in absolute timeout, record destroyed on logout |
| File uploads | Multipart via the maintained [`@rhinostone/busboy`](https://github.com/gina-io/busboy) fork — named upload groups with per-group extension allow-lists, size / count limits, and target dirs |
| Object storage | `gina.storage()` — named drivers pairing an adapter (`local` filesystem, or `s3` for any S3-compatible provider with its SDK as a project-side dependency) with a key strategy behind opaque keys: `sharded` (dated), `cas` (content-addressed, deduplicating, refcounted, GC-swept) and `stream` (large media, resumable out-of-order segment uploads); size tiering, HTTP Range serving (`serveFromStorage()` — 206/416/304, strong key ETags), presigned-URL offload (307) on `s3`, embedded SQLite or Couchbase metadata store, `storage:stats` / `gc` / `verify` CLI |
| Async jobs | `self.startJob()` background jobs — durable SQLite / MongoDB / Redis stores, retries with backoff, HMAC-signed completion webhooks, `/_gina/jobs/:id` status endpoint |
| Response caching | Per-route render cache — memory / fs / Redis tiers, cross-replica warm start, event-driven invalidation, RFC 9211 `Cache-Status` |
| Authentication | `lib.authn` primitives — scrypt password hashing as self-describing PHC strings (argon2 / bcrypt verify-only for migration), NIST SP 800-63B policy, enumeration-safe `dummyVerify`, PCI-DSS account lockout, RFC 6238 TOTP |
| Route authorization | `requireAuth` / `roles` / `policy` per route or deny-by-default, login bounce with `resumeRequest()`, `self.hasRole()` |
| Rate limiting | Opt-in identified-caller quotas at the router (#MS6) — fixed-window counters over the KV primitive (per-process, or replica-shared via redis/sqlite), per-route overrides/exemptions, 429 + `Retry-After` + draft `RateLimit` header fields; anonymous flood control stays at your edge by design |
| Maintenance mode | Opt-in `server.maintenance` (#MAINT1) — every request answered 503 + `Retry-After` before statics, cache and routing while `/_gina/*` stays reachable; topology-neutral bypass (`x-gina-maintenance-key` header, or a one-shot query grant minted into a signed cookie) plus a non-proxied IP allowlist; runtime toggle `POST /_gina/maintenance` with a dead-man `ttlSeconds`, `GINA_MAINTENANCE` to boot closed, and replica coherence through a shared KV namespace (`store`) |
| Audit trail | Opt-in append-only JSONL audit log (`self.audit()`), authorization denials auto-recorded, always-on request ids; opt-in HMAC hash chain verified offline by `gina audit:verify` |
| CSRF protection | Signed double-submit token middleware + Origin/Referer pre-filter + hardened session cookie |
| Security headers | CSP with per-response nonces, HSTS, COOP / COEP / CORP, Referrer-Policy and the X-* family — per-header plugins or one `SecurityHeaders` wrapper |
| Secrets | `${secret:KEY}` placeholders in bundle config — fail-closed, env-backed, with opt-in file and exec-bridge tiers beneath the environment; `secrets:scan` / `secrets:check` CLI |
| Internationalisation | Per-bundle JSON catalogs, `t()` helper, swig + nunjucks `t` filter, CLDR plurals, ICU MessageFormat opt-in via `t.icu()` |
| Exact money | `lib.money` / `gina.money` — ISO 4217 minor-unit integer arithmetic (BigInt-safe), strict wire-string parsing, same-currency guards; display via `Intl.NumberFormat` |
| Idempotency keys | Opt-in `Idempotency-Key` dedup at the router band (IETF draft): retried mutations replay the recorded first response — 409 while in flight, 422 on payload reuse, principal-scoped over the kv primitive |
| Message validation | `param.messageValidator` — a route-level seam running the raw request body through an application-supplied validator (XSD sidecar, JSON Schema, anything) before the action: boot-compiled factory, sync or async, fail-closed 400/422/503 refusals with `Retry-After` on checker outage |
| XML in and out | `application/xml`, `text/xml` and `application/*+xml` request bodies reach the action verbatim on `req.body`; `self.renderXML()` sends pre-serialised responses with the right content type and charset. The application brings its own XML library — the framework parses none and builds none |
| Observability | Built-in `/_gina/metrics` Prometheus endpoint (opt-in, IP-allowlisted) — process metrics + HTTP counter / duration histogram with cardinality-safe route labels; structured JSON logs with request ids (`GINA_LOG_FORMAT=json`) |
| Dev Inspector | Embedded dev SPA at `/_gina/inspector` — request data, live logs, SQL with index-coverage badges, flow timings, app events, AI token stream |
| OpenAPI & MCP | `bundle:openapi` emits OpenAPI 3.1 from `routing.json`; `bundle:mcp` emits an MCP tool manifest; built-in MCP runtime server (stdio + Streamable HTTP) |
| TypeScript & ESM | Typed public surface (shipped `.d.ts`), `bundle:types` generates entity types from DTOs, dual CJS / ESM exports |
| Hot reload | WatcherService evicts `require.cache` only on file change — zero per-request overhead in dev |
| K8s ready | `gina-container`, `gina-init`, SIGTERM drain, JSON stdout logging |
| Container tooling | `image:build` synthesizes an OCI image (buildah), `image:run` / `container:ps` / `container:logs` / `container:stop` / `container:rm` (podman) — local or over SSH |
| Dependency injection | Mockable connectors and config for unit testing |
| Runtime | Node.js 22–26, or **Bun** (`bun add -g gina`) — install + boot validated end-to-end by a CI Bun smoke, and the unit suite runs under `bun test` in CI behind an expected-failures gate |

## Quick start

```bash
npm install -g gina@latest --prefix=~/.npm-global   # or, on the Bun runtime: bun add -g gina
gina project:add @myproject --path=$(pwd)/myproject
gina bundle:add api @myproject
gina start
gina bundle:start api @myproject
open http://localhost:3100
```

> **npm 12+** blocks install scripts by default, and gina's post-install bootstraps `~/.gina` and the framework dependencies. Install with `npm install -g gina@latest --allow-scripts=gina`, or allow it once for all global installs with `npm config set allow-scripts=gina --location=user`. (Not needed on npm ≤ 11.)

## What's in 0.7.17

> **Restart your bundles *and* rebuild them.** Several changes in this release
> are in the browser bundle (the link and popin plugins, the dev Inspector
> bar), so `gina.min.js` changed and `gina bundle:restart` alone leaves the old
> client running: rebuild each consuming bundle, then restart it. If your build
> copies `gina.min.js` into your own static files, rebuild that copy before the
> restart. If the framework daemon's environment holds `GINA_LOG_FORMAT`,
> restart the daemon too.

> **Read before upgrading — some changes can change what you see.** A MySQL,
> PostgreSQL or ScyllaDB entry with a wrong host or port is now reported after
> 50 seconds instead of at once, and a MySQL or PostgreSQL query during an
> outage takes up to 2 seconds to fail: `readyTimeout` and `retryTimeout` on
> the connector entry change these limits. `gina.popin.on()` handlers that
> never ran now run. A link with an `id` of its own in popin content now loads
> its page instead of closing the popin. A Cmd/Ctrl, Shift or Alt click on a
> popin link is the browser's. Over HTTP/1.1, a request refused past a size
> limit gets its answer, and its connection then serves the next request or
> closes within about two seconds, instead of closing at once. The log now
> masks a URL password that has no user (`redis://:PASSWORD@host`). Under
> `gina-container`, a `GINA_*` variable that had no effect takes effect. The
> [migration notes](https://gina.io/docs/migration) list every change.

**A sessions and connectors release.** A session removed by a logout is no
longer created again by a request that was still running, a refused upload no
longer stalls its connection, a long URL no longer holds a bundle up while it
is logged, a bundle waits for a database that is not up
yet, and a MySQL or PostgreSQL query waits out a short outage and can have a
time limit. Also: a time limit for `data-gina-link` requests, popin events and
links that work as the guide says, watched files that survive an editor's
save, and newer `ws` and JSZip copies. Full detail in
[CHANGELOG.md](./CHANGELOG.md).

- **Security — a session removed by a logout is not created again (#B1204, #B1205).** A request that was still running when the user logged out wrote its copy of the session back when it ended, so the old session id was valid again until it expired. A session loaded from the store now only replaces its record, and a request that changed nothing no longer overwrites what another request saved.
- **Security — a refused upload no longer stalls its HTTP/1.1 connection (#B1208, #B1200).** When gina refused a request whose body was still arriving, the rest of that body stayed unread on the kept-alive connection. From about 128 KB of it, the next request on that connection, which behind a proxy can be another client's, waited about six seconds, then failed. gina now answers, then reads and drops the rest, for two seconds or 8 MB at most (`upload.maxFieldsSize` when that is larger).
- **Security — a long URL no longer holds a bundle up while it is logged (#B1210).** The built-in log redaction rule that masks a URL's password took a time that grew with the square of the length on some texts, so one request with a long URL, sent without an account, kept the bundle from answering anything else for a while: about 140 ms for a 404 on a 16 KB URL. It now reads each URL once, and it also masks a URL password that has no user (`redis://:PASSWORD@host`).
- **Security — `ws` 8.23.4 or later (#S34).** Two denial-of-service advisories, GHSA-rx28-c24h-x234 and GHSA-8862-65x6-997w, cover the versions gina allowed; a bundle with `ioServer` hands gina's own `ws` to engine.io.
- **Security — the JSZip copy behind `lib/archiver` is 3.10.2 (#S33).** Two advisories match the previous copy, 3.2.1, on its reading side, which gina uses in `decompress()` only. `decompress()` now checks every entry name before it writes anything.
- **Added — MySQL and PostgreSQL queries wait out a short outage, and can have a time limit (#B1195).** A query that needs a connection while the server is down tries again for up to 2 seconds (`retryTimeout`); a statement already sent is never sent again. `queryTimeout`, off by default, limits how long a statement waits for its answer.
- **Added — a time limit for `data-gina-link` requests (#B283).** `new LinkHandler({ timeout: 15000 })` for every link of a handler, `data-gina-link-timeout` on one link; off unless you set it.
- **Added — `gina connector:audit` (#CN14).** It reports the known vulnerabilities of the npm drivers behind a project's connectors, from `npm audit`, and exits 1 at or above `--audit-level` (`high` by default) or when the audit could not run, so it can gate a CI step.
- **Added — `gina container:logs` and `gina container:rm` (#K8s9).** `container:logs` prints the log of a container on the container host, running or exited, so a container that failed at boot can say why: `--tail=<n>` keeps the last lines, `--follow` prints until the container ends, `--stream` writes JSON lines. `container:rm` removes one container; a running one needs `--force`.
- **Fixed — a database that is not up yet no longer ends the boot (#B1195, #B1198).** The MySQL, PostgreSQL and ScyllaDB connections are retried at boot until `readyTimeout`, 50 seconds by default as for Couchbase; a refused password is still reported at once. A very large `readyTimeout` on a Couchbase entry no longer ends the boot.
- **Fixed — `keep-params` no longer sends the query to another host (#B1212).** A redirect route whose `param.path` starts with `//` names another host, and it received the query of the request. Only a local target gets it now, as the routing guide says.
- **Fixed — popins (#B1182, #B803, #B1201, #B804, #B1011).** A click with Cmd/Ctrl, Shift or Alt held on a popin link is left to the browser; `gina.popin.on()` hears every popin, and an open served by the preload fires `loaded`; an element with an `id` of its own works in popin content as one without.
- **Fixed — `gina --status` and `gina -t` work (#B1213).** `gina help` listed both, and both answered « not a valid command ». They run `framework:status`, which now also lists the bundles running and their count, whether the framework runs or not.
- **Fixed — sessions and entities (#B1207, #B1196, #B1206, #B520).** A cookie lifetime changed alone is kept with the Redis and SQLite stores; a lost MySQL connection answers an entity method once; the Couchbase v4 connector prints no deprecation with SDK 4.8; a numbered entity event (`user#insert1`) no longer throws, and neither does loading a model already registered for the bundle (#B556).
- **Fixed — `gina image:run` no longer prints the text of a malformed env entry (#B1220).** A value that spans lines in the `--env-file`, such as a private key, is refused on its second line, and that line was printed. The message now names the place, never the text: look for « invalid env entry » and « invalid env key » in the logs of earlier `image:run` commands.
- **Fixed — `gina connector:add --install` recognises `bun.lock` (#B1214).** In a project with the text lockfile that current Bun writes, it ran `npm install`; it now runs `bun add`.
- **Fixed — variables reach the bundles (#B532, #B570).** `GINA_LOG_FORMAT=json` set on `gina start` applies to the bundles the daemon starts, and under `gina-container` `getEnvVar()` finds the container's own `GINA_*`, `VENDOR_*` and `USER_*` variables.
- **Fixed — a redirect route's `param.url` without a scheme gets one over HTTP/1.1 (#B503).** A host written without a scheme answered `Location: undefined://…`; it now takes the scheme the client used when the request came through a reverse proxy, else the bundle's `server.scheme`. HTTP/2, which already used the request's own scheme, is unchanged.
- **Fixed — a watched file stays watched when a save replaces it (#B642).** In dev mode, a bundle controller saved that way reloads on the next request, and the Inspector bar no longer keeps a page out of the browser's back/forward cache (#B1202).
- **Fixed — a control request past 4 KB keeps its `400` over HTTP/1.1 (#B1209).** A `POST` to `/_gina/maintenance` or `/_gina/instrument` whose body passed their 4 KB limit was answered `400`, then the connection closed with the rest of the body unread, so a client still sending it often read a reset instead of the answer. gina now reads and drops the rest after the answer, within the bounds of a refused upload.
- **Fixed — `gina bundle:start` says what to run when a bundle has no port in the environment (#B652),** and the settings template no longer holds an `engine.io` block that nothing read (#B741), nor a comment saying that `maxEntries: 0` removes the cache limit (#B787).
- **Fixed — a plain-http bundle on the express engine starts without a certificate (#B1103).** The express engine read the TLS key and certificate whatever the scheme, so a bundle serving plain `http` with no certificate on disk stopped at boot. It now reads them only for `https`, as the isaac engine does, and an `https` bundle whose certificate cannot be read stops with the same error as on isaac.

## Documentation

Full installation guide, tutorials, configuration reference, and API docs at **[gina.io/docs](https://gina.io/docs/)**.

- [Getting started](https://gina.io/docs/getting-started/)
- [Guides](https://gina.io/docs/guides/)
- [CLI reference](https://gina.io/docs/cli/)
- [Configuration reference](https://gina.io/docs/reference/)
- [Security & CVE compliance](https://gina.io/docs/security)

## Ecosystem

| Package | Description |
| --- | --- |
| [@rhinostone/swig](https://github.com/gina-io/swig) | Maintained fork of the Swig template engine (upstream abandoned since 2015). CVE-2023-25345 patched. |
| [gina-starter](https://github.com/gina-io/gina-starter) | Minimal starter project — one bundle, one route, a dev container |

## Governance

Gina is co-authored by **Martin Luther ETOUMAN NDAMBWE** ([Rhinostone](https://rhinostone.com)) and **Fabrice DELANEAU** ([fdelaneau.com](https://fdelaneau.com)). Final decisions on direction, API design, and releases rest with Martin Luther. Community contributions and RFCs are welcome and taken seriously. See [GOVERNANCE.md](./GOVERNANCE.md) for details.

## Supply-chain scanners

Gina is an MVC framework with a process-management CLI, so it uses Node's
`child_process` by design — to start and supervise application bundle processes
and the framework daemon, run local/SSH commands (`lib/shell`), launch the
inspector, and perform setup in the npm install scripts. Supply-chain scanners
therefore report a **Shell access** capability for `child_process`. This is
expected and intrinsic to a CLI framework, not a vulnerability: the install-time
commands are built only from local values (npm prefix, install path) and take no
network input.

## License (MIT)

Copyright © 2009-2026 [Rhinostone](https://rhinostone.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is furnished
to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
