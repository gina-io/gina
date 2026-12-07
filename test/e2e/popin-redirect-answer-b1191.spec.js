'use strict';
/**
 * #B1191 — a popin wrote its own answer when a redirect brought it from another site.
 *
 * popinLoad refuses a URL that is not on the page's site before any request (#B1184), but it read only the URL it
 * REQUESTED: a URL on the site that answered with a redirect to another site, which allowed the page by CORS, had that
 * site's markup written into the popin, where it ran in the page; the warm (preloadFetch) cached such an answer for the
 * click. Now popinLoad and the warm read the URL the answer came from (xhr.responseURL), with the rule a link's and a
 * form's answer are read with (isPopinAnswerAllowed, #B1189): popinLoad writes nothing and fires error.<id> with
 * { status: 0, error } (refusePopinLoadAnswer, a dev-mode warning); the warm caches nothing, so its click loads the URL
 * itself.
 *
 * Scene: this spec owns a server on port 0 answering two names, one port. `localhost` is the PAGE's origin: it serves the
 * page, the bundle files (gina.min.js, gina.min.css and the onload copy, fetched once from the runtime server), `/_gina/assets/routing.json`, the page's own fragments (`/b1191/own/<tag>`), `/b1191/redir/<tag>` (302 to
 * another site's fragment) and `/b1191/redir-own/<tag>` (302 to the page's own fragment). The page is served from this
 * origin because the warm fetches the page's own origin only. `127.0.0.1` is ANOTHER SITE: its fragments carry CORS
 * headers per query (`cors=star`: `*`; `cors=echo`: the request's origin, the page's, which the browser keeps after one
 * cross-origin redirect, with credentials allowed, as a hostile site answers a credentialed request; `cors=none`: none), and
 * every preflight passes.
 * No route answers any other origin: a route-fulfilled answer bypasses CORS. Each fragment carries an inline handler that
 * pushes its tag to window.__x when it runs. The request log is cleared before each test (one worker runs several tests).
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a legacy trigger, /b1191/redir/r1 → another site (Origin echoed, credentials allowed): not written,
 *       error.<id> status 0 naming the URL after the redirect                                         (RED pre-fix)
 *   §02 a declarative trigger, /b1191/redir/r2 → another site (cors *), warmed by a hover, then clicked:
 *       not written                                                                                   (RED pre-fix)
 *   §03 the warm caches nothing from another site: the click loads the URL itself (two requests)     (RED pre-fix)
 *   §04 dev mode: the refusal logs a warning naming the popin and the URL                            (RED pre-fix)
 *   §05 CONTROL — a legacy trigger to the page's own origin, no redirect: written
 *   §06 CONTROL — a legacy trigger whose URL redirects within the page's own origin: written
 *   §07 CONTROL — a legacy trigger redirected to another site with no CORS header: the browser refuses it, not written
 *   §08 CONTROL — a declarative trigger on the page's own origin, warmed then clicked: written from the warm (one request)
 *
 * Subtract lever: B1191_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL (a route on the
 * bundle URL only; the other origins are never routed).
 *
 * Run:
 *   npx playwright test test/e2e/popin-redirect-answer-b1191.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const http = require('http');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';
const CLOSE = '<button class="gina-popin-close" type="button">Close</button>';
const PUSH = 'window.__x=(window.__x||[]);window.__x.push';
const frag = (tag) => '<div data-frag="' + tag + '"><h2>' + tag + '</h2><img src="data:," alt="" onerror="' + PUSH + "('" + tag + "')" + '">' + CLOSE + '</div>';
// the CORS answer of another site's fragment, per tag
const CORS_OF = { r1: 'echo', r2: 'star', r3: 'star', r4: 'echo', r7: 'none' };

// ---- the spec's own server: two names, one port, CORS per query, the redirects, a request log ----
let XPORT = 0;
// the bundle files, fetched once from the runtime server (the bytes every other spec gets), served from the page's origin
const FILES = {};
const xlog = [];
const xservers = [];

function answer(req, res) {
    const host = req.headers.host || '';
    const u = new URL(req.url, 'http://' + (host || 'x'));
    xlog.push({ method: req.method, path: u.pathname, host: host, xrw: !!req.headers['x-requested-with'] });
    const origin = req.headers.origin;
    const send = (st, type, body, extra) => { res.writeHead(st, Object.assign({ 'content-type': type, 'cache-control': 'no-store' }, extra || {})); res.end(body); };
    if (req.method === 'OPTIONS') {
        const h = { 'access-control-allow-origin': origin || '*', 'access-control-allow-credentials': 'true',
            'access-control-allow-methods': 'GET, OPTIONS', 'access-control-max-age': '0' };
        if (req.headers['access-control-request-headers']) { h['access-control-allow-headers'] = req.headers['access-control-request-headers']; }
        res.writeHead(204, h); return res.end();
    }
    if (host.indexOf('127.0.0.1:') === 0) {
        // another site: its fragments only
        const m = /^\/b1191\/frag\/([a-z0-9]+)$/.exec(u.pathname);
        if (!m) { return send(404, 'text/plain', 'no'); }
        const h = {};
        const cors = u.searchParams.get('cors');
        if (cors === 'star') { h['access-control-allow-origin'] = '*'; }
        if (cors === 'echo' && origin) { h['access-control-allow-origin'] = origin; h['access-control-allow-credentials'] = 'true'; }
        return send(200, 'text/html; charset=utf-8', frag(m[1]), h);
    }
    if (host.indexOf('localhost:') !== 0) { return send(421, 'text/plain', 'misdirected'); }
    // the page's own origin
    if (u.pathname === '/b1191/page') { return send(200, 'text/html; charset=utf-8', doc()); }
    if (FILES[u.pathname]) { return send(200, FILES[u.pathname].type, FILES[u.pathname].body); }
    if (u.pathname === '/_gina/assets/routing.json') { return send(200, 'application/json; charset=utf-8', '{}'); }
    let r = /^\/b1191\/redir\/([a-z0-9]+)$/.exec(u.pathname);
    if (r && CORS_OF[r[1]]) { return send(302, 'text/plain', '', { 'location': OTHER() + '/b1191/frag/' + r[1] + '?cors=' + CORS_OF[r[1]] }); }
    r = /^\/b1191\/redir-own\/([a-z0-9]+)$/.exec(u.pathname);
    if (r) { return send(302, 'text/plain', '', { 'location': '/b1191/own/' + r[1] }); }
    r = /^\/b1191\/own\/([a-z0-9]+)$/.exec(u.pathname);
    if (r) { return send(200, 'text/html; charset=utf-8', frag(r[1])); }
    return send(404, 'text/plain', 'no');
}

test.beforeAll(async ({ playwright }) => {
    // the bundle files as the runtime server serves them (the dist; the onload with its whisper tokens substituted)
    const rq = await playwright.request.newContext();
    for (const [p, type] of [['/js/gina.min.js', 'application/javascript; charset=utf-8'], ['/js/gina.onload.js', 'application/javascript; charset=utf-8'],
        ['/css/vendor/gina/gina.min.css', 'text/css; charset=utf-8']]) {
        const r = await rq.get(BASE + p);
        expect(r.status(), 'the runtime server serves ' + p).toBe(200);
        FILES[p] = { type: type, body: await r.body() };
    }
    await rq.dispose();
    const a = http.createServer(answer);
    await new Promise((ok, ko) => { a.once('error', ko); a.listen(0, '127.0.0.1', ok); });
    XPORT = a.address().port;
    xservers.push(a);
    // `localhost` may resolve to ::1 first: answer it there too (best effort; Chrome falls back to 127.0.0.1)
    const b = http.createServer(answer);
    await new Promise((ok) => { b.once('error', () => ok()); b.listen(XPORT, '::1', () => { xservers.push(b); ok(); }); });
});

test.afterAll(async () => {
    await Promise.all(xservers.map((s) => new Promise((ok) => s.close(() => ok()))));
});

// The log is the worker's and one worker runs several tests of this file: clear it before each test, so every seen() /
// seenAt() counts the requests of its own test only.
test.beforeEach(() => { xlog.length = 0; });

const PAGE  = () => 'http://localhost:' + XPORT;   // the page's own origin
const OTHER = () => 'http://127.0.0.1:' + XPORT;   // another site
const seen = (tag) => xlog.filter((x) => x.path === '/b1191/frag/' + tag && x.method !== 'OPTIONS');
const seenAt = (p) => xlog.filter((x) => x.path === p && x.method !== 'OPTIONS');

/** Legacy triggers carry data-gina-dialog-preload="false" (no warm: their click is popinLoad's own load). */
const legacy = (name, url) => '<button type="button" data-gina-popin-name="' + name + '" data-gina-popin-url="' + url + '" data-gina-dialog-preload="false">' + name + '</button> ';
const LEGACY = ['R1', 'R4', 'R5', 'R6', 'R7'];

function doc() {
    const body = '<div id="blk">'
        + legacy('R1', '/b1191/redir/r1') + legacy('R4', '/b1191/redir/r4') + legacy('R5', '/b1191/own/r5')
        + legacy('R6', '/b1191/redir-own/r6') + legacy('R7', '/b1191/redir/r7')
        + '<button type="button" data-gina-dialog="D2" data-gina-dialog-src="/b1191/redir/r2">D2</button> '
        + '<button type="button" data-gina-dialog="D3" data-gina-dialog-src="/b1191/redir/r3">D3</button> '
        + '<button type="button" data-gina-dialog="D8" data-gina-dialog-src="/b1191/own/r8">D8</button>'
        + '</div>';
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>b1191</title>'
        + '<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
        + '<script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
        + '<script>' + KICKER + '</script></head><body><h1>b1191</h1>' + body + '</body></html>';
}

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1191_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1191_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** The page, from its own origin; the legacy popins registered, error.<id> of each recorded. */
async function scene(pg) {
    const hits = await maybeServePrefixBundle(pg);
    const st = { errors: [], warns: [] };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('console', (m) => { if (m.type() === 'warning') { st.warns.push(m.text()); } });
    const probe = await pg.request.get(OTHER() + '/b1191/frag/p0?cors=none');
    expect(probe.status(), 'the other site answers (so an arm with no request is not an unreachable host)').toBe(200);
    await pg.goto(PAGE() + '/b1191/page');
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    if (process.env.B1191_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    const reg = await pg.evaluate((names) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 8000);
        window.__err = [];
        let ready = 0;
        window.require(['gina/popin'], function (P) {
            names.forEach((n) => {
                new P({ name: n }).on('ready', () => {
                    document.addEventListener('error.' + window.gina.popin.getPopinByName(n).id, (e) => { window.__err.push({ name: n, detail: e.detail }); });
                    if (++ready === names.length) { clearTimeout(timer); resolve('READY'); }
                });
            });
        });
    }), LEGACY);
    expect(reg, 'the legacy popins register').toBe('READY');
    expect(xlog.filter((x) => x.path.indexOf('/b1191/redir') === 0 || x.path.indexOf('/b1191/own/') === 0), 'no warm or load before the arm').toEqual([]);
    await pg.waitForTimeout(150);
    return st;
}

// element.click(): no mouseover and no focus, so no warm starts for the clicked trigger
const click = (pg, sel) => pg.evaluate((s) => { const e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);

const read = (pg) => pg.evaluate(() => {
    const ds = document.querySelectorAll('dialog[open]');
    const d = ds.length ? ds[ds.length - 1] : null;
    const f = d ? d.querySelector('[data-frag]') : null;
    return { x: (window.__x || []).slice(), err: (window.__err || []).slice(), open: ds.length,
        frag: f ? f.getAttribute('data-frag') : null, href: location.href };
});

/** Hovers a declarative trigger and waits for its warm's answer to arrive (the browser received it). */
async function warm(pg, sel, fragPath) {
    await Promise.all([pg.waitForResponse((r) => r.url().indexOf(fragPath) > -1, { timeout: 8000 }), pg.hover(sel)]);
    await pg.waitForTimeout(400);
}

/** A refused load: nothing ran, nothing landed; error.<name's id> once with status 0, naming `urlPart`. */
async function expectRefusedLoad(pg, st, name, urlPart) {
    await pg.waitForTimeout(1500);
    const s = await read(pg);
    expect(s.x, 'nothing ran').toEqual([]);
    expect(s.frag, 'not written: no fragment in an open popin').toBe(null);
    const e = s.err.filter((x) => x.name === name);
    expect(e.length, 'error.<id> once').toBe(1);
    expect(e[0].detail.status).toBe(0);
    expect(e[0].detail.error).toContain(urlPart);
    expect(st.errors).toEqual([]);
}

test.describe('#B1191 — a popin writes its own answer only when it comes from the page\'s site', () => {

    test('§01 a legacy trigger whose URL redirects to another site (Origin echoed, credentials allowed): not written, error.<id> status 0 (RED pre-fix: written, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-popin-name="R1"]'), 'trigger R1 clicked').toBe(true);
        await expectRefusedLoad(pg, st, 'R1', OTHER() + '/b1191/frag/r1');
        expect(seenAt('/b1191/redir/r1').length, 'the same-site URL was requested').toBe(1);
        expect(seen('r1').length, 'and the redirect followed to the other site').toBe(1);
    });

    test('§02 a declarative trigger whose URL redirects to another site (cors *), warmed then clicked: not written (RED pre-fix: written from the warm, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg);
        await warm(pg, '#blk [data-gina-dialog="D2"]', '/b1191/frag/r2');
        expect(await click(pg, '#blk [data-gina-dialog="D2"]'), 'trigger D2 clicked').toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expect(s.x, 'nothing ran').toEqual([]);
        expect(s.frag, 'not written').not.toBe('r2');
        expect(st.errors).toEqual([]);
    });

    test('§03 the warm caches nothing from another site: the click loads the URL itself (RED pre-fix: one request, the click wrote the warm\'s answer)', async ({ page: pg }) => {
        await scene(pg);
        await warm(pg, '#blk [data-gina-dialog="D3"]', '/b1191/frag/r3');
        expect(seenAt('/b1191/redir/r3').length, 'the warm requested the same-site URL').toBe(1);
        expect(await click(pg, '#blk [data-gina-dialog="D3"]'), 'trigger D3 clicked').toBe(true);
        await pg.waitForTimeout(1500);
        expect(seenAt('/b1191/redir/r3').length, 'the click requested it again').toBe(2);
        expect((await read(pg)).x).toEqual([]);
    });

    test('§04 dev mode: the refusal logs a warning naming the popin and the URL (RED pre-fix: no warning)', async ({ page: pg }) => {
        const st = await scene(pg);
        await pg.evaluate(() => { window.gina.config.envIsDev = true; });
        expect(await click(pg, '#blk [data-gina-popin-name="R4"]'), 'trigger R4 clicked').toBe(true);
        await pg.waitForTimeout(1500);
        expect(st.warns.filter((w) => w.indexOf('popin `R4`') > -1 && w.indexOf('the load answer from `' + OTHER() + '/b1191/frag/r4') > -1
            && w.indexOf('is not from this site') > -1).length).toBe(1);
        expect((await read(pg)).x).toEqual([]);
    });

    test('§05 CONTROL — a legacy trigger to the page\'s own origin, no redirect: written', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-popin-name="R5"]'), 'trigger R5 clicked').toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="r5"]', { timeout: 8000 });
        await pg.waitForTimeout(300);
        expect((await read(pg)).x).toEqual(['r5']);
        expect(st.errors).toEqual([]);
    });

    test('§06 CONTROL — a legacy trigger whose URL redirects within the page\'s own origin: written', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-popin-name="R6"]'), 'trigger R6 clicked').toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="r6"]', { timeout: 8000 });
        await pg.waitForTimeout(300);
        expect((await read(pg)).x).toEqual(['r6']);
        expect(seenAt('/b1191/redir-own/r6').length, 'the redirect was taken').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§07 CONTROL — a legacy trigger redirected to another site with no CORS header: the browser refuses it, not written', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-popin-name="R7"]'), 'trigger R7 clicked').toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expect(s.x, 'nothing ran').toEqual([]);
        expect(s.frag).toBe(null);
        expect(seenAt('/b1191/redir/r7').length, 'the same-site URL was requested').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§08 CONTROL — a declarative trigger on the page\'s own origin, warmed then clicked: written from the warm (one request)', async ({ page: pg }) => {
        const st = await scene(pg);
        await warm(pg, '#blk [data-gina-dialog="D8"]', '/b1191/own/r8');
        expect(await click(pg, '#blk [data-gina-dialog="D8"]'), 'trigger D8 clicked').toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="r8"]', { timeout: 8000 });
        await pg.waitForTimeout(300);
        expect((await read(pg)).x).toEqual(['r8']);
        expect(seenAt('/b1191/own/r8').length, 'the click wrote the warm\'s answer').toBe(1);
        expect(st.errors).toEqual([]);
    });
});
