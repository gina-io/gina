'use strict';

/**
 * Playwright RUNTIME e2e for #B1184 — a popin loads its own site only; a link to another site is left to the browser.
 *
 * Before the fix a popin requested any URL by XHR: another site that answered with `Access-Control-Allow-Origin` had its
 * markup written into the popin, where it ran in the page, through a link in popin content (absolute or protocol-relative),
 * a legacy trigger, a declarative trigger (its click, and its warm for a protocol-relative source), a link given its href
 * late, and a scripted `gina.popin.load()`. Now every popin URL is resolved first; the page's own origin and the same site
 * (by root domain) load as before, any other URL is refused before any request (`error.<id>` with status 0, a dev-mode
 * warning), and an enabled http(s) link to another site in popin content is left unbound, so the browser follows it.
 *
 * Scene: the page comes from the runtime server (`/x76-page?b64=`, `http://localhost:<e2e port>`), so its requests to the
 * loopback are allowed. This spec owns a second server on port 0, answering both names: `127.0.0.1` is ANOTHER SITE (an
 * IPv4 literal is a site of its own), `localhost` is the SAME SITE on another origin. Its answers carry CORS headers per
 * query (`cors=star`: `*`; `cors=echo`: the request's origin and credentials allowed; `cors=none`: no header), and every
 * preflight passes, so each GET answer's own headers decide. No route answers the other origins: a route-fulfilled answer
 * bypasses CORS. Each fragment carries an inline handler that pushes its tag to `window.__x` when it runs.
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a link to another site in popin content: the browser follows it; no XHR                       (RED pre-fix)
 *   §02 the same link, protocol-relative: the browser follows it; no XHR                              (RED pre-fix)
 *   §03 a link given another site's href after the content loaded: refused, no request               (RED pre-fix)
 *   §04 a legacy trigger whose URL is on another site: refused, no request, the trigger released       (RED pre-fix)
 *   §05 a declarative trigger whose source is on another site, clicked: refused, no request            (RED pre-fix)
 *   §06 a declarative trigger, protocol-relative source on another site, hovered then clicked: no warm,
 *       no request, nothing written                                                                     (RED pre-fix)
 *   §07 a scripted load of another site, protocol-relative: refused (error.<id>, status 0), no request,
 *       its open() does nothing                                                                         (RED pre-fix)
 *   §08 a scripted load of a data: URL: refused, nothing written                                     (RED pre-fix)
 *   §09 dev mode: a refused load logs a warning naming its URL                                          (RED pre-fix)
 *   §10 CONTROL — a link to the same site, another origin, CORS allowed: loaded into the popin
 *   §11 CONTROL — the same, with no CORS header: the browser refuses it, the popin keeps its content
 *   §12 CONTROL — a link on the page's own origin: loaded into the popin
 *   §13 CONTROL — a link to another site with a target: the browser opens that window, no XHR
 *   §14 CONTROL — a declarative trigger whose source is on the same site: loaded and opened
 *
 * Subtract lever: B1184_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL (a route on the
 * bundle URL only; the other origins are never routed).
 *
 * Run:
 *   npx playwright test test/e2e/popin-cross-site-b1184.spec.js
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
const b64 = (s) => Buffer.from(s).toString('base64url');

// ---- the spec's own server: two names, one port, CORS per query, a request log ----
let XPORT = 0;
const xlog = [];
const xservers = [];

function answer(req, res) {
    const u = new URL(req.url, 'http://' + (req.headers.host || 'x'));
    xlog.push({ method: req.method, path: u.pathname, host: req.headers.host || '', xrw: !!req.headers['x-requested-with'],
        mode: req.headers['sec-fetch-mode'] || '' });
    const origin = req.headers.origin;
    if (req.method === 'OPTIONS') {
        const h = { 'access-control-allow-origin': origin || '*', 'access-control-allow-credentials': 'true',
            'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '0' };
        if (req.headers['access-control-request-headers']) { h['access-control-allow-headers'] = req.headers['access-control-request-headers']; }
        res.writeHead(204, h); return res.end();
    }
    const m = /^\/b1184\/frag\/([a-z0-9]+)$/.exec(u.pathname);
    if (!m) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no'); }
    const h = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    const cors = u.searchParams.get('cors');
    if (cors === 'star') { h['access-control-allow-origin'] = '*'; }
    if (cors === 'echo' && origin) { h['access-control-allow-origin'] = origin; h['access-control-allow-credentials'] = 'true'; }
    res.writeHead(200, h);
    res.end(frag(m[1]));
}

test.beforeAll(async () => {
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

const OTHER = () => 'http://127.0.0.1:' + XPORT;   // another site
const SAME  = () => 'http://localhost:' + XPORT;   // the same site, another origin
const seen = (tag) => xlog.filter((r) => r.path === '/b1184/frag/' + tag && r.method === 'GET');

function frLa() {
    return '<div data-frag="La"><h2>La</h2><p>'
        + '<a class="r1" href="' + OTHER() + '/b1184/frag/r1?cors=star">r1</a> '
        + '<a class="r2" href="//127.0.0.1:' + XPORT + '/b1184/frag/r2?cors=star">r2</a> '
        + '<a class="r3" style="display:inline-block;padding:10px">r3 late</a> '
        + '<a class="c10" href="' + SAME() + '/b1184/frag/c10?cors=echo">c10</a> '
        + '<a class="c11" href="' + SAME() + '/b1184/frag/c11?cors=none">c11</a> '
        + '<a class="c12" href="/x76-page?b64=' + b64('<div data-frag="Lb"><h2>Lb</h2>' + CLOSE + '</div>') + '">c12</a> '
        + '<a class="c13" href="' + OTHER() + '/b1184/frag/c13?cors=star" target="_blank">c13</a>'
        + '</p>' + CLOSE + '</div>';
}

function doc() {
    const body = '<div id="blk">'
        + '<button type="button" data-gina-popin-name="L" data-gina-popin-url="/x76-page?b64=' + b64(frLa()) + '" data-gina-dialog-preload="false">Open L</button> '
        + '<button type="button" data-gina-popin-name="M" data-gina-popin-url="' + OTHER() + '/b1184/frag/m4?cors=star" data-gina-dialog-preload="false">Open M</button> '
        + '<button type="button" data-gina-dialog="D5" data-gina-dialog-src="' + OTHER() + '/b1184/frag/d5?cors=star">Open D5</button> '
        + '<button type="button" data-gina-dialog="D6" data-gina-dialog-src="//127.0.0.1:' + XPORT + '/b1184/frag/d6?cors=star">Open D6</button> '
        + '<button type="button" data-gina-dialog="D14" data-gina-dialog-src="' + SAME() + '/b1184/frag/d14?cors=echo">Open D14</button>'
        + '</div>';
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>b1184</title>'
        + '<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
        + '<script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
        + '<script>' + KICKER + '</script></head><body><h1>b1184</h1>' + body + '</body></html>';
}

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1184_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1184_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** The page, popins L and M registered, error events recorded; the other origin answers before the arm. */
async function scene(pg) {
    const hits = await maybeServePrefixBundle(pg);
    const st = { errors: [], warns: [], popups: [] };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('console', (m) => { if (m.type() === 'warning') { st.warns.push(m.text()); } });
    pg.on('popup', (p) => st.popups.push(p.url()));
    const probe = await pg.request.get(OTHER() + '/b1184/frag/p0?cors=none');
    expect(probe.status(), 'the other site answers (so an arm with no request is not an unreachable host)').toBe(200);
    await pg.goto(BASE + '/x76-page?b64=' + b64(doc()));
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    if (process.env.B1184_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    const reg = await pg.evaluate(() => new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (P) {
            let ready = 0;
            window.__err = [];
            ['L', 'M'].forEach((n) => {
                new P({ name: n }).on('ready', () => {
                    const id = window.gina.popin.getPopinByName(n).id;
                    document.addEventListener('error.' + id, (e) => { window.__err.push({ name: n, detail: e.detail }); });
                    if (++ready === 2) { clearTimeout(timer); resolve('READY'); }
                });
            });
        });
    }));
    expect(reg, 'popins L and M register').toBe('READY');
    await pg.waitForTimeout(150);
    return st;
}

const click = (pg, sel) => pg.evaluate((s) => { const e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);

const read = (pg) => pg.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const f = d ? d.querySelector('[data-frag]') : null;
    return { x: (window.__x || []).slice(), err: (window.__err || []).slice(), open: document.querySelectorAll('dialog[open]').length,
        frag: f ? f.getAttribute('data-frag') : null };
});

/** Opens L on its fragment (from the page's own origin). */
async function openL(pg) {
    expect(await click(pg, '#blk [data-gina-popin-name="L"]'), 'trigger L clicked').toBe(true);
    await pg.waitForSelector('dialog[open] [data-frag="La"]', { timeout: 8000 });
    await pg.waitForTimeout(300);
}

test.describe('#B1184 — a popin loads its own site only (real bundle, real CORS)', () => {

    test('§01 a link to another site in popin content: the browser follows it; no XHR (RED pre-fix: loaded by XHR, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        await Promise.all([pg.waitForURL(OTHER() + '/b1184/frag/r1?cors=star', { timeout: 8000 }), click(pg, 'dialog[open] a.r1')]);
        expect(seen('r1').filter((r) => r.xrw), 'no XHR').toEqual([]);
        expect(seen('r1').filter((r) => r.mode === 'navigate').length, 'one navigation').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§02 the same link, protocol-relative: the browser follows it; no XHR (RED pre-fix: loaded by XHR, its markup runs)', async ({ page: pg }) => {
        await scene(pg); await openL(pg);
        await Promise.all([pg.waitForURL(OTHER() + '/b1184/frag/r2?cors=star', { timeout: 8000 }), click(pg, 'dialog[open] a.r2')]);
        expect(seen('r2').filter((r) => r.xrw), 'no XHR').toEqual([]);
    });

    test('§03 a link given another site\'s href after the content loaded: refused, no request (RED pre-fix: loaded by XHR, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        await pg.evaluate((u) => { document.querySelector('dialog[open] a.r3').setAttribute('href', u); }, OTHER() + '/b1184/frag/r3?cors=star');
        expect(await click(pg, 'dialog[open] a.r3')).toBe(true);
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(seen('r3'), 'no request').toEqual([]);
        expect(pg.url().indexOf(BASE), 'the page stays').toBe(0);
        expect(s.frag, 'the popin keeps its content').toBe('La');
        expect(s.x, 'nothing ran').toEqual([]);
        expect(s.err.filter((e) => e.name === 'L' && e.detail && e.detail.status === 0).length, 'error.<id>, status 0').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§04 a legacy trigger whose URL is on another site: refused, no request, the trigger released (RED pre-fix: loaded, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-popin-name="M"]'), 'trigger M clicked').toBe(true);
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(seen('m4'), 'no request').toEqual([]);
        expect(s.x).toEqual([]);
        expect(s.open, 'no dialog open').toBe(0);
        expect(s.err.filter((e) => e.name === 'M' && e.detail && e.detail.status === 0).length, 'error.<id>, status 0').toBe(1);
        // a trigger carries `disabled` and `data-gina-loading="true"` while its load runs (b1108's predicate)
        expect(await pg.evaluate(() => { const t = document.querySelector('#blk [data-gina-popin-name="M"]');
            return !!(t.disabled || t.getAttribute('aria-disabled') === 'true' || t.getAttribute('data-gina-loading') === 'true'); }), 'the trigger is released').toBe(false);
        expect(st.errors).toEqual([]);
    });

    test('§05 a declarative trigger whose source is on another site, clicked: refused, no request (RED pre-fix: loaded, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-dialog="D5"]')).toBe(true);
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(seen('d5'), 'no request').toEqual([]);
        expect(s.x).toEqual([]);
        expect(s.frag, 'nothing written').toBe(null);
        expect(st.errors).toEqual([]);
    });

    test('§06 a declarative trigger, protocol-relative source on another site, hovered then clicked: no warm, no request (RED pre-fix: warmed, then written)', async ({ page: pg }) => {
        const st = await scene(pg);
        await pg.hover('#blk [data-gina-dialog="D6"]');
        await pg.waitForTimeout(900);
        expect(seen('d6'), 'no warm').toEqual([]);
        expect(await click(pg, '#blk [data-gina-dialog="D6"]')).toBe(true);
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(seen('d6'), 'no request').toEqual([]);
        expect(s.x).toEqual([]);
        expect(s.frag, 'nothing written').toBe(null);
        expect(st.errors).toEqual([]);
    });

    test('§07 a scripted load of another site, protocol-relative: refused (error.<id>, status 0), no request, open() does nothing (RED pre-fix: loaded with credentials)', async ({ page: pg }) => {
        const st = await scene(pg);
        const r = await pg.evaluate((u) => { const h = window.gina.popin.load('L', u); const ok = !!(h && typeof h.open == 'function'); if (ok) { h.open(); } return ok; },
            '//127.0.0.1:' + XPORT + '/b1184/frag/r7?cors=echo');
        expect(r, 'the handle offers open()').toBe(true);
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(seen('r7'), 'no request').toEqual([]);
        expect(s.x).toEqual([]);
        expect(s.open, 'no dialog open').toBe(0);
        const e = s.err.filter((x) => x.name === 'L');
        expect(e.length, 'error.<id> once').toBe(1);
        expect(e[0].detail.status).toBe(0);
        expect(e[0].detail.error).toContain('//127.0.0.1:' + XPORT + '/b1184/frag/r7');
        expect(st.errors).toEqual([]);
    });

    test('§08 a scripted load of a data: URL: refused, nothing written (RED pre-fix: written, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg);
        await pg.evaluate((u) => { const h = window.gina.popin.load('L', u); if (h && h.open) { h.open(); } }, 'data:text/html,' + encodeURIComponent(frag('r8')));
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(s.x).toEqual([]);
        expect(s.frag, 'nothing written').toBe(null);
        expect(s.err.filter((e) => e.name === 'L' && e.detail && e.detail.status === 0).length).toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§09 dev mode: a refused load logs a warning naming its URL (RED pre-fix: no warning)', async ({ page: pg }) => {
        const st = await scene(pg);
        await pg.evaluate(() => { window.gina.config.envIsDev = true; });
        await pg.evaluate((u) => { window.gina.popin.load('L', u); }, OTHER() + '/b1184/frag/r9?cors=star');
        await pg.waitForTimeout(800);
        expect(st.warns.filter((w) => w.indexOf(OTHER() + '/b1184/frag/r9') > -1 && w.indexOf('is not on this site') > -1).length).toBe(1);
        expect(seen('r9')).toEqual([]);
    });

    test('§10 CONTROL — a link to the same site, another origin, CORS allowed: loaded into the popin', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.c10')).toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="c10"]', { timeout: 8000 });
        expect(seen('c10').filter((r) => r.xrw).length, 'one XHR').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§11 CONTROL — the same, with no CORS header: the browser refuses it, the popin keeps its content', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.c11')).toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expect(seen('c11').filter((r) => r.xrw).length, 'the XHR reached the server').toBe(1);
        expect(s.frag, 'not written').toBe('La');
        expect(s.x).toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§12 CONTROL — a link on the page\'s own origin: loaded into the popin', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.c12')).toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="Lb"]', { timeout: 8000 });
        expect(st.errors).toEqual([]);
    });

    test('§13 CONTROL — a link to another site with a target: the browser opens that window, no XHR', async ({ page: pg }) => {
        await scene(pg); await openL(pg);
        const [popup] = await Promise.all([pg.waitForEvent('popup', { timeout: 8000 }), click(pg, 'dialog[open] a.c13')]);
        await popup.waitForLoadState('domcontentloaded');
        expect(popup.url()).toBe(OTHER() + '/b1184/frag/c13?cors=star');
        expect(seen('c13').filter((r) => r.xrw), 'no XHR').toEqual([]);
        const s = await read(pg);
        expect(s.frag, 'the popin keeps its content').toBe('La');
    });

    test('§14 CONTROL — a declarative trigger whose source is on the same site: loaded and opened', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#blk [data-gina-dialog="D14"]')).toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="d14"]', { timeout: 8000 });
        expect(st.errors).toEqual([]);
    });
});
