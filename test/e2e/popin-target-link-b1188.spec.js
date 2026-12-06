'use strict';

/**
 * Playwright RUNTIME e2e for #B1188 — a link carrying a `target` in popin content is left to the browser.
 *
 * Before the fix the popin cancelled the click on a bound link carrying a `target` and opened its window by script,
 * `window.open(href, target)`, which ignores the anchor's `rel`: the opened page kept `window.opener` and received a
 * Referer even with `rel="noopener noreferrer"`, and a `target="_blank"` link with no `rel` kept the opener where a
 * native one gets the `noopener` that `_blank` implies. Now such a link is let through (no cancel, no `window.open`, no
 * redirect flag), so the browser opens its window and honours `rel`, `referrerpolicy` and the implied `noopener`.
 *
 * Scene: the page comes from the runtime server (`/x76-page?b64=`, `http://localhost:<e2e port>`), which sends no
 * Cross-Origin-Opener-Policy. This spec owns a second server on port 0, answering both names: `localhost` is the SAME
 * SITE on another origin, `127.0.0.1` is ANOTHER SITE (an IPv4 literal is a site of its own). It serves the opened
 * pages; each one reads `window.opener` and `document.referrer` into `window.__rec` as it loads, and the server logs
 * each request's Referer header. No route answers an opened page.
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a same-site link, target=_blank rel="noopener noreferrer", in popin content: the browser opens it,
 *       no opener, no Referer                                                                            (RED pre-fix)
 *   §02 a same-site link, target=_blank, no rel, in popin content: the browser opens it, no opener (the
 *       noopener that _blank implies), a Referer                                                         (RED pre-fix)
 *   §03 a link to another site, `disabled` when the content was bound and enabled before its click,
 *       rel="noopener noreferrer": no opener, no Referer                                                 (RED pre-fix)
 *   §04 CONTROL — a link to another site, enabled when the content was bound, rel="noopener noreferrer":
 *       left unbound (#B1184), no opener, no Referer
 *   §05 CONTROL — a native link outside any popin, target=_blank rel="noopener noreferrer": no opener, no Referer
 *   §06 CONTROL — a native link, target=_blank, no rel: no opener, a Referer (the instrument reads a Referer)
 *   §07 CONTROL — a native link, target=_blank rel=opener: an opener (the instrument reads an opener)
 * In §01–§04 the popin keeps its content, nothing is loaded into it and its `isRedirecting` stays false.
 *
 * Subtract lever: B1188_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL (a route on the
 * bundle URL only; the opened pages are never routed).
 *
 * Run:
 *   npx playwright test test/e2e/popin-target-link-b1188.spec.js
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
const REL = ' target="_blank" rel="noopener noreferrer"';
const b64 = (s) => Buffer.from(s).toString('base64url');

// ---- the spec's own server: two names, one port, the opened pages, a request log with each Referer ----
let XPORT = 0;
const xlog = [];
const xservers = [];

/** An opened page: reads window.opener and document.referrer into window.__rec as it loads. */
function opened(arm) {
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>opened ' + arm + '</title>'
        + '<link rel="icon" href="data:,"></head><body><p id="o">' + arm + '</p><script>(function(){var o;'
        + 'try{o=(window.opener!==null&&typeof window.opener!==\'undefined\')?1:0;}catch(e){o=\'err\';}'
        + 'window.__rec={arm:\'' + arm + '\',opener:o,ref:document.referrer||\'\'};}());</script></body></html>';
}

function answer(req, res) {
    const u = new URL(req.url, 'http://' + (req.headers.host || 'x'));
    xlog.push({ method: req.method, path: u.pathname, host: req.headers.host || '', referer: req.headers.referer || null,
        mode: req.headers['sec-fetch-mode'] || '' });
    const m = /^\/b1188\/o\/([A-Z][A-Z0-9]*)$/.exec(u.pathname);
    if (!m || req.method !== 'GET') { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(opened(m[1]));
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
const seen = (arm) => xlog.filter((r) => r.path === '/b1188/o/' + arm && r.method === 'GET');
const originOf = (u) => (u ? new URL(u).origin : u);   // '' and null stay as they are, so a missing referrer reads as one

/** The popin content La: two same-site links (§01, §02) and two links to another site (§04 enabled, §03 disabled). */
function frLa() {
    return '<div data-frag="La"><h2>La</h2><p>'
        + '<a class="r1" href="' + SAME() + '/b1188/o/R1"' + REL + '>r1</a> '
        + '<a class="r4" href="' + SAME() + '/b1188/o/R4" target="_blank">r4</a> '
        + '<a class="c2" href="' + OTHER() + '/b1188/o/C2"' + REL + '>c2</a> '
        + '<a class="r2" href="' + OTHER() + '/b1188/o/R2"' + REL + ' disabled>r2</a>'
        + '</p>' + CLOSE + '</div>';
}

function doc() {
    const body = '<div id="blk">'
        + '<a id="k1" href="' + SAME() + '/b1188/o/K1" target="_blank">k1</a> '
        + '<a id="k2" href="' + SAME() + '/b1188/o/K2" target="_blank" rel="opener">k2</a> '
        + '<a id="c1" href="' + SAME() + '/b1188/o/C1"' + REL + '>c1</a> '
        + '<button type="button" data-gina-popin-name="L" data-gina-popin-url="/x76-page?b64=' + b64(frLa()) + '" data-gina-dialog-preload="false">Open L</button>'
        + '</div>';
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>b1188</title>'
        + '<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
        + '<script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
        + '<script>' + KICKER + '</script></head><body><h1>b1188</h1>' + body + '</body></html>';
}

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1188_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1188_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** The page, popin L registered, page errors recorded; both names of the spec's server answer before the arm. */
async function scene(pg) {
    xlog.length = 0;
    const hits = await maybeServePrefixBundle(pg);
    const st = { errors: [] };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    const probe = await pg.request.get(OTHER() + '/b1188/o/P0');
    expect(probe.status(), 'the other site answers (so a missing page is not an unreachable host)').toBe(200);
    await pg.goto(BASE + '/x76-page?b64=' + b64(doc()));
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    if (process.env.B1188_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    const reg = await pg.evaluate(() => new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (P) {
            new P({ name: 'L' }).on('ready', () => { clearTimeout(timer); resolve('READY'); });
        });
    }));
    expect(reg, 'popin L registers').toBe('READY');
    await pg.waitForTimeout(150);
    return st;
}

/** Opens L on its content (from the page's own origin). */
async function openL(pg) {
    await pg.click('#blk [data-gina-popin-name="L"]');
    await pg.waitForSelector('dialog[open] [data-frag="La"]', { timeout: 8000 });
    await pg.waitForTimeout(300);
}

/** The popin's binding of a link in its content: `data-gina-popin-is-link` and the id popinBind gives it. */
const binding = (pg, sel) => pg.evaluate((s) => {
    const a = document.querySelector('dialog[open] ' + s);
    return a ? { isLink: a.getAttribute('data-gina-popin-is-link'), id: a.getAttribute('id') } : null;
}, sel);

/** Clicks `sel` (a real click) and returns the page it opens: its URL and its own reading of opener and referrer. */
async function opens(pg, sel) {
    const [pop] = await Promise.all([pg.context().waitForEvent('page', { timeout: 8000 }), pg.click(sel)]);
    await pop.waitForFunction(() => !!window.__rec, null, { timeout: 8000 });
    const rec = await pop.evaluate(() => window.__rec);
    const url = pop.url();
    await pop.close();
    return { url, rec };
}

/** The server saw the opened page once, as a navigation; returns its Referer header (null when none was sent). */
function served(arm) {
    const r = seen(arm);
    expect(r.length, 'the opened page was requested once').toBe(1);
    expect(r[0].mode, 'as a navigation').toBe('navigate');
    return r[0].referer;
}

/** The popin keeps its content: nothing loaded into it, no redirect flag, the page stays, no page error. */
async function kept(pg, st) {
    await pg.waitForTimeout(300);
    const s = await pg.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        const f = d ? d.querySelector('[data-frag]') : null;
        const p = window.gina.popin.getPopinByName('L');
        return { frag: f ? f.getAttribute('data-frag') : null, inPopin: !!(d && d.querySelector('#o')),
            isRedirecting: !!(p && p.isRedirecting === true) };
    });
    expect(s.frag, 'the popin keeps its content').toBe('La');
    expect(s.inPopin, 'nothing is loaded into the popin').toBe(false);
    expect(s.isRedirecting, 'isRedirecting stays false').toBe(false);
    expect(new URL(pg.url()).origin + new URL(pg.url()).pathname, 'the page stays').toBe(BASE + '/x76-page');
    expect(st.errors).toEqual([]);
}

test.describe('#B1188 — a link carrying a target in popin content is left to the browser (real bundle, real popups)', () => {

    test('§01 a same-site link, target=_blank rel="noopener noreferrer", in popin content: no opener, no Referer (RED pre-fix: the popin opened it by script, with an opener and a Referer)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect((await binding(pg, 'a.r1')).isLink, 'the popin bound the link').toBe('true');
        const o = await opens(pg, 'dialog[open] a.r1');
        expect(o.url).toBe(SAME() + '/b1188/o/R1');
        expect(o.rec.opener, 'no opener').toBe(0);
        expect(o.rec.ref, 'no referrer in the opened page').toBe('');
        expect(served('R1'), 'no Referer header').toBe(null);
        await kept(pg, st);
    });

    test('§02 a same-site link, target=_blank, no rel, in popin content: no opener, a Referer (RED pre-fix: the popin opened it by script, with an opener)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect((await binding(pg, 'a.r4')).isLink, 'the popin bound the link').toBe('true');
        const o = await opens(pg, 'dialog[open] a.r4');
        expect(o.url).toBe(SAME() + '/b1188/o/R4');
        expect(o.rec.opener, 'no opener (the noopener that _blank implies)').toBe(0);
        expect(originOf(o.rec.ref), 'the referrer in the opened page').toBe(BASE);
        expect(originOf(served('R4')), 'the Referer header').toBe(BASE);
        await kept(pg, st);
    });

    test('§03 a link to another site, `disabled` when the content was bound, enabled before its click, rel="noopener noreferrer": no opener, no Referer (RED pre-fix: the popin opened it by script, with an opener and a Referer)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect((await binding(pg, 'a.r2')).isLink, 'the popin bound the link (it was disabled then)').toBe('true');
        await pg.evaluate(() => { document.querySelector('dialog[open] a.r2').removeAttribute('disabled'); });
        const o = await opens(pg, 'dialog[open] a.r2');
        expect(o.url).toBe(OTHER() + '/b1188/o/R2');
        expect(o.rec.opener, 'no opener').toBe(0);
        expect(o.rec.ref, 'no referrer in the opened page').toBe('');
        expect(served('R2'), 'no Referer header').toBe(null);
        await kept(pg, st);
    });

    test('§04 CONTROL — a link to another site, enabled when the content was bound, rel="noopener noreferrer": left unbound, no opener, no Referer', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect((await binding(pg, 'a.c2')).isLink, 'the popin left the link unbound (#B1184)').toBe(null);
        const o = await opens(pg, 'dialog[open] a.c2');
        expect(o.url).toBe(OTHER() + '/b1188/o/C2');
        expect(o.rec.opener, 'no opener').toBe(0);
        expect(o.rec.ref, 'no referrer in the opened page').toBe('');
        expect(served('C2'), 'no Referer header').toBe(null);
        await kept(pg, st);
    });

    test('§05 CONTROL — a native link outside any popin, target=_blank rel="noopener noreferrer": no opener, no Referer', async ({ page: pg }) => {
        const st = await scene(pg);
        const o = await opens(pg, '#blk #c1');
        expect(o.url).toBe(SAME() + '/b1188/o/C1');
        expect(o.rec.opener, 'no opener').toBe(0);
        expect(o.rec.ref, 'no referrer in the opened page').toBe('');
        expect(served('C1'), 'no Referer header').toBe(null);
        expect(st.errors).toEqual([]);
    });

    test('§06 CONTROL — a native link outside any popin, target=_blank, no rel: no opener, a Referer (the instrument reads a Referer)', async ({ page: pg }) => {
        const st = await scene(pg);
        const o = await opens(pg, '#blk #k1');
        expect(o.url).toBe(SAME() + '/b1188/o/K1');
        expect(o.rec.opener, 'no opener').toBe(0);
        expect(originOf(o.rec.ref), 'the referrer in the opened page').toBe(BASE);
        expect(originOf(served('K1')), 'the Referer header').toBe(BASE);
        expect(st.errors).toEqual([]);
    });

    test('§07 CONTROL — a native link outside any popin, target=_blank rel=opener: an opener (the instrument reads an opener)', async ({ page: pg }) => {
        const st = await scene(pg);
        const o = await opens(pg, '#blk #k2');
        expect(o.url).toBe(SAME() + '/b1188/o/K2');
        expect(o.rec.opener, 'an opener').toBe(1);
        expect(originOf(served('K2')), 'the Referer header').toBe(BASE);
        expect(st.errors).toEqual([]);
    });
});
