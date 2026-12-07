'use strict';

/**
 * Playwright RUNTIME e2e for #B1189 and #B1190 — an answer is written into a popin only when it comes from the page's
 * site; the link plugin registers a region's anchors with its own options.
 *
 * #B1189. Before the fix, an anchor the link plugin had registered inside an open popin loaded another site by XHR, and
 * `handleXhr` wrote its HTML answer into that popin, where its markup ran in the page; a form inside an open popin
 * posting to another site had its answer written the same way by the validator. Now both read the URL the answer came
 * from (the URL after redirects, else the URL requested) with the popin's own rule (`gina.popin.isUrlAllowed`, #B1184):
 * the page's own origin and the same site (by root domain) are written as before; any other answer is not written,
 * `error.<id>` fires with status 0 (on the link plugin's instance for a link, on the form for a form), the declared error
 * callback runs, and in dev mode a warning names the popin and the URL.
 *
 * #B1190. `gina.link.bindLinks(root)` with one argument (the call `bindRegion` makes for a swapped region) threw
 * « `options` must be an object » after the first anchor had its id and its preventDefault listener: no anchor was
 * registered and the first one was dead. Now `options` defaults to the instance's own, and a non-object is refused
 * before any anchor is touched.
 *
 * Scene: the page comes from the runtime server (`/x76-page?b64=`, `http://localhost:<e2e port>`). This spec owns a
 * second server on port 0, answering both names: `127.0.0.1` is ANOTHER SITE, `localhost` is the SAME SITE on another
 * origin. Its answers carry CORS headers per query (`cors=star`: `*`; `cors=echo`: the request's origin, credentials
 * allowed; `cors=none`: none), every preflight passes, and `/b1189/redir/<tag>` answers 302 to another site's
 * fragment. No route answers the other origins: a route-fulfilled answer bypasses CORS. Each fragment carries an inline
 * handler that pushes its tag to `window.__x` when it runs. The link plugin's anchors use the documented placeholder
 * idiom (`href="#"` + `data-gina-link-url`), which the popin's own binder leaves to the link plugin.
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a link in the open popin, registered by `gina.link.bindLinks(dialog, {})`, to another site with CORS:
 *       not written, error.<id> status 0, the declared error callback ran                               (RED pre-fix)
 *   §02 the same anchor registered by a second `new LinkHandler({})` built while the popin is open        (RED pre-fix)
 *   §03 a same-site URL answering 302 to another site: not written, the error names the URL after the redirect
 *                                                                                                         (RED pre-fix)
 *   §04 a form in the open popin posting to another site with CORS: not written, error.<form id> status 0,
 *       the declared error callback ran                                                                    (RED pre-fix)
 *   §05 dev mode: a refused link answer logs a warning naming the popin and the URL                        (RED pre-fix)
 *   §06 #B1190 — `gina.link.bindLinks(region)` with one argument registers every anchor                    (RED pre-fix)
 *   §07 #B1190 — `bindRegion(region)` registers a swapped region's anchors, with no warning                 (RED pre-fix)
 *   §08 #B1190 — `gina.link.bindLinks(region, 'x')` throws before any anchor is touched                     (RED pre-fix)
 *   §09 CONTROL — a link in the popin to the same site, another origin, CORS allowed: written
 *   §10 CONTROL — a link in the popin to the page's own origin: written
 *   §11 CONTROL — a link in the popin to another site with no CORS header: the browser refuses it, not written
 *   §12 CONTROL — a link outside any popin to another site with CORS keeps its answer (#B288): success.<id>
 *   §13 CONTROL — a form in the popin posting to the page's own origin: written
 *
 * Subtract lever: B1189_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL (a route on the
 * bundle URL only; the other origins are never routed).
 *
 * Run:
 *   npx playwright test test/e2e/popin-link-answer-b1189.spec.js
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
// the declared callbacks record the status they were given, wherever it travels (an argument, or an event's detail)
const RECORDER = 'window.__x=[];window.__hl=[];window.__fe=[];'
    + 'window.__st=function(a){for(var i=0;i<a.length;i++){var v=a[i];if(v&&v.status!==undefined){return v.status;}'
    + 'if(v&&v.detail&&v.detail.status!==undefined){return v.detail.status;}}return null;};'
    + 'window.onB1189LinkErr=function(){window.__hl.push(window.__st(arguments));};'
    + 'window.onB1189FormErr=function(){window.__fe.push(window.__st(arguments));};'
    + 'window.onB1189FormOk=function(){};';

const CLOSE = '<button class="gina-popin-close" type="button">Close</button>';
const PUSH = 'window.__x=(window.__x||[]);window.__x.push';
const frag = (tag) => '<div data-frag="' + tag + '"><h2>' + tag + '</h2><img src="data:," alt="" onerror="' + PUSH + "('" + tag + "')" + '">' + CLOSE + '</div>';
const b64 = (s) => Buffer.from(s).toString('base64url');

// ---- the spec's own server: two names, one port, CORS per query, a 302, a request log ----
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
    const r = /^\/b1189\/redir\/([a-z0-9]+)$/.exec(u.pathname);
    if (r) {
        const h = { 'location': 'http://127.0.0.1:' + XPORT + '/b1189/frag/' + r[1] + '?cors=star', 'cache-control': 'no-store' };
        if (origin) { h['access-control-allow-origin'] = origin; h['access-control-allow-credentials'] = 'true'; }
        res.writeHead(302, h); return res.end();
    }
    const m = /^\/b1189\/frag\/([a-z0-9]+)$/.exec(u.pathname);
    if (!m) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('no'); }
    const h = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    const cors = u.searchParams.get('cors');
    if (cors === 'star') { h['access-control-allow-origin'] = '*'; }
    if (cors === 'echo' && origin) { h['access-control-allow-origin'] = origin; h['access-control-allow-credentials'] = 'true'; }
    const done = () => { res.writeHead(200, h); res.end(frag(m[1])); };
    if (req.method === 'POST') { req.on('data', () => {}); req.on('end', done); return; }
    done();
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

// The log is the worker's and one worker runs several tests of this file: clear it before each test, so every seen() /
// seenAt() counts the requests of its own test only.
test.beforeEach(() => { xlog.length = 0; });

const OTHER = () => 'http://127.0.0.1:' + XPORT;   // another site
const SAME  = () => 'http://localhost:' + XPORT;   // the same site, another origin
const seen = (tag) => xlog.filter((r) => r.path === '/b1189/frag/' + tag && r.method !== 'OPTIONS');
const seenAt = (p) => xlog.filter((r) => r.path === p && r.method !== 'OPTIONS');

/** A placeholder anchor the link plugin owns (the popin's own binder skips an `href` ending with `#`). */
const ln = (cls, url) => '<a class="' + cls + '" href="#" data-gina-link data-gina-link-url="' + url + '" data-gina-link-event-on-error="onB1189LinkErr">' + cls + '</a> ';
const form = (fid, action) => '<form id="' + fid + '" data-gina-form-rule="' + fid + '" data-gina-form-event-on-submit-success="onB1189FormOk" data-gina-form-event-on-submit-error="onB1189FormErr" action="' + action + '" method="post">'
    + '<input name="ref" value="in-popin"><button id="' + fid + '-submit" type="submit">Save</button></form>';

function frLa() {
    return '<div data-frag="La"><h2>La</h2><p>'
        + ln('r1', OTHER() + '/b1189/frag/r1?cors=echo')
        + ln('r3', SAME() + '/b1189/redir/r3')
        + ln('r5', OTHER() + '/b1189/frag/r5?cors=star')
        + ln('c9', SAME() + '/b1189/frag/c9?cors=echo')
        + ln('c10', '/x76-page?b64=' + b64(frag('c10')))
        + ln('c11', OTHER() + '/b1189/frag/c11?cors=none')
        + '</p>' + form('pf4', OTHER() + '/b1189/frag/f4?cors=echo') + form('pf13', '/b1189-own/f13') + CLOSE + '</div>';
}

function doc() {
    const body = '<div id="blk">'
        + '<button type="button" data-gina-popin-name="L" data-gina-popin-url="/x76-page?b64=' + b64(frLa()) + '" data-gina-dialog-preload="false">Open L</button>'
        + '</div>'
        + '<div id="out">' + ln('c12', OTHER() + '/b1189/frag/c12?cors=star') + '</div>'
        + '<div id="rg"></div>';
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>b1189</title>'
        + '<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
        + '<script src="/js/gina.onload.hform.js"></script><script src="/js/gina.min.js"></script>'
        + '<script>' + KICKER + RECORDER + '</script></head><body><h1>b1189</h1>' + body + '</body></html>';
}

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1189_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1189_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/**
 * The page; popin L registered with the validator (so a form in its content is bound); the link plugin activated
 * (o.links !== false); error.<id> of L, of the link instance and of the two forms recorded; the page's own origin
 * answers the f13 form by a route (a same-origin answer: no CORS involved).
 */
async function scene(pg, o) {
    o = o || {};
    const hits = await maybeServePrefixBundle(pg);
    const st = { errors: [], warns: [] };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('console', (m) => { if (m.type() === 'warning') { st.warns.push(m.text()); } });
    await pg.route('**/b1189-own/f13', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: frag('f13') }));
    const probe = await pg.request.get(OTHER() + '/b1189/frag/p0?cors=none');
    expect(probe.status(), 'the other site answers (so an arm with no request is not an unreachable host)').toBe(200);
    await pg.goto(BASE + '/x76-page?b64=' + b64(doc()));
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true
        && window.gina.validator), null, { timeout: 15000 });
    if (process.env.B1189_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    const reg = await pg.evaluate((links) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 8000);
        window.__err = [];
        const rec = (name, ev) => document.addEventListener(ev, (e) => { window.__err.push({ name: name, detail: e.detail }); });
        window.require(['gina/popin'], function (P) {
            new P({ name: 'L', validator: window.gina.validator }).on('ready', () => {
                rec('L', 'error.' + window.gina.popin.getPopinByName('L').id);
                if (!links) { clearTimeout(timer); resolve('READY'); return; }
                const LinkHandler = window.require('gina/link');
                new LinkHandler({}).on('ready', function () {
                    rec('link', 'error.' + window.gina.link.id);
                    document.addEventListener('success.' + window.gina.link.id, (e) => {
                        (window.__ok = window.__ok || []).push(typeof(e.detail) == 'string' ? 'html:' + e.detail.length : typeof(e.detail));
                    });
                    clearTimeout(timer); resolve('READY');
                });
            });
        });
    }), o.links !== false);
    expect(reg, 'popin L and the link plugin register').toBe('READY');
    await pg.evaluate(() => {
        ['pf4', 'pf13'].forEach((f) => document.addEventListener('error.' + f, (e) => { window.__err.push({ name: f, detail: e.detail }); }));
    });
    await pg.waitForTimeout(150);
    return st;
}

const click = (pg, sel) => pg.evaluate((s) => { const e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);

/**
 * Puts `n` fresh anchors (no id yet) in the page region `#rg`, AFTER the link plugin's init registered the document:
 * the init's own registration never sees them, so only the call under test can register them.
 */
const fillRegion = (pg, n) => pg.evaluate((a) => {
    const rg = document.getElementById('rg');
    let h = '';
    for (let i = 1; i <= a.n; i++) {
        h += '<a class="g' + i + '" href="#" data-gina-link data-gina-link-url="' + a.same + '/b1189/frag/g' + i + '?cors=echo">g' + i + '</a> ';
    }
    rg.innerHTML = h;
    return rg.querySelectorAll('a[id]').length;
}, { n: n, same: SAME() });

const read = (pg) => pg.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const f = d ? d.querySelector('[data-frag]') : null;
    return { x: (window.__x || []).slice(), err: (window.__err || []).slice(), hl: (window.__hl || []).slice(),
        fe: (window.__fe || []).slice(), ok: (window.__ok || []).slice(), open: document.querySelectorAll('dialog[open]').length,
        frag: f ? f.getAttribute('data-frag') : null, href: location.href };
});

/** Opens L on its fragment (from the page's own origin); registers its anchors with bindLinks(dialog, {}) when asked. */
async function openL(pg, bind) {
    expect(await click(pg, '#blk [data-gina-popin-name="L"]'), 'trigger L clicked').toBe(true);
    await pg.waitForSelector('dialog[open] [data-frag="La"]', { timeout: 8000 });
    await pg.waitForTimeout(300);
    if (bind !== false) {
        const r = await pg.evaluate(() => {
            try { window.gina.link.bindLinks(document.querySelector('dialog[open]'), {}); return 'OK'; }
            catch (e) { return 'ERR ' + e.message; }
        });
        expect(r, 'bindLinks(dialog, {}) registers the popin anchors').toBe('OK');
    }
}

/** A refused answer: the popin keeps La, nothing ran, error.<link id> once with status 0, the declared callback once. */
async function expectRefusedLink(pg, st, tag, urlPart) {
    await pg.waitForTimeout(1500);
    const s = await read(pg);
    expect(s.frag, 'not written: the popin keeps its content').toBe('La');
    expect(s.x, 'nothing ran').toEqual([]);
    const e = s.err.filter((x) => x.name === 'link');
    expect(e.length, 'error.<link id> once').toBe(1);
    expect(e[0].detail.status).toBe(0);
    expect(e[0].detail.error).toContain(urlPart);
    expect(s.hl, 'the declared error callback ran once, with status 0').toEqual([0]);
    expect(st.errors).toEqual([]);
}

test.describe('#B1189 / #B1190 — a popin shows answers from its own site only; a region\'s links register (real bundle, real CORS)', () => {

    test('§01 a link in the open popin, registered by bindLinks(dialog, {}), to another site: not written (RED pre-fix: written, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.r1')).toBe(true);
        await expectRefusedLink(pg, st, 'r1', OTHER() + '/b1189/frag/r1');
        expect(seen('r1').filter((r) => r.xrw).length, 'the XHR was made (the answer is what is refused)').toBe(1);
    });

    test('§02 the same anchor registered by a second LinkHandler built while the popin is open: not written (RED pre-fix)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg, false);
        const r = await pg.evaluate(() => new Promise((resolve) => {
            setTimeout(() => resolve('TIMEOUT'), 6000);
            const LinkHandler = window.require('gina/link');
            new LinkHandler({}).on('ready', function () { resolve('READY'); });
        }));
        expect(r).toBe('READY');
        expect(await click(pg, 'dialog[open] a.r1')).toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expect(s.frag, 'not written: the popin keeps its content').toBe('La');
        expect(s.x, 'nothing ran').toEqual([]);
        expect(s.hl, 'the declared error callback ran once, with status 0').toEqual([0]);
        expect(st.errors).toEqual([]);
    });

    test('§03 a same-site URL answering 302 to another site: not written, the error names the URL after the redirect (RED pre-fix: written)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.r3')).toBe(true);
        await expectRefusedLink(pg, st, 'r3', OTHER() + '/b1189/frag/r3');
        expect(seenAt('/b1189/redir/r3').length, 'the same-site URL was requested').toBe(1);
        expect(seen('r3').length, 'and the redirect followed to the other site').toBe(1);
    });

    test('§04 a form in the open popin posting to another site: not written, error.<form id> status 0 (RED pre-fix: written, its markup runs)', async ({ page: pg }) => {
        const st = await scene(pg, { links: false }); await openL(pg, false);
        expect(await click(pg, 'dialog[open] #pf4-submit')).toBe(true);
        await pg.waitForTimeout(2000);
        const s = await read(pg);
        expect(seen('f4').filter((r) => r.method === 'POST').length, 'the form was posted to the other site').toBe(1);
        expect(s.frag, 'not written: the popin keeps its content').toBe('La');
        expect(s.x, 'nothing ran').toEqual([]);
        const e = s.err.filter((x) => x.name === 'pf4');
        expect(e.length, 'error.<form id> once').toBe(1);
        expect(e[0].detail.status).toBe(0);
        expect(e[0].detail.error).toContain(OTHER() + '/b1189/frag/f4');
        expect(s.fe, 'the declared error callback ran once, with status 0').toEqual([0]);
        expect(st.errors).toEqual([]);
    });

    test('§05 dev mode: a refused link answer logs a warning naming the popin and the URL (RED pre-fix: no warning)', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        await pg.evaluate(() => { window.gina.config.envIsDev = true; });
        expect(await click(pg, 'dialog[open] a.r5')).toBe(true);
        await pg.waitForTimeout(1500);
        expect(st.warns.filter((w) => w.indexOf('popin `L`') > -1 && w.indexOf(OTHER() + '/b1189/frag/r5') > -1
            && w.indexOf('was not written') > -1).length).toBe(1);
        const s = await read(pg);
        expect(s.frag).toBe('La');
    });

    test('§06 #B1190 — bindLinks(region) with one argument registers every anchor (RED pre-fix: throws, the first anchor dead)', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await fillRegion(pg, 2), 'two fresh anchors, no id yet').toBe(0);
        const r = await pg.evaluate(() => { try { window.gina.link.bindLinks(document.getElementById('rg')); return 'OK'; } catch (e) { return 'ERR ' + e.message; } });
        expect(r).toBe('OK');
        expect(await click(pg, '#rg a.g1')).toBe(true);
        await pg.waitForTimeout(1000);
        expect(await click(pg, '#rg a.g2')).toBe(true);
        await pg.waitForTimeout(1000);
        expect(seen('g1').filter((x) => x.xrw).length, 'g1 registered: one XHR').toBe(1);
        expect(seen('g2').filter((x) => x.xrw).length, 'g2 registered: one XHR').toBe(1);
        const s = await read(pg);
        expect(s.href, 'no native navigation').toBe(BASE + '/x76-page?b64=' + b64(doc()));
        expect(st.errors).toEqual([]);
    });

    test('§07 #B1190 — bindRegion(region) registers a swapped region\'s anchors, with no warning (RED pre-fix: links 0, a warning)', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await fillRegion(pg, 1), 'one fresh anchor, no id yet').toBe(0);
        const out = await pg.evaluate(() => window.bindRegion(document.getElementById('rg')));
        expect(out.links, 'one anchor counted').toBe(1);
        expect(st.warns.filter((w) => w.indexOf('link binding failed') > -1), 'no warning').toEqual([]);
        expect(await click(pg, '#rg a.g1')).toBe(true);
        await pg.waitForTimeout(1000);
        expect(seen('g1').filter((x) => x.xrw).length, 'registered: one XHR').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§08 #B1190 — bindLinks(region, \'x\') throws before any anchor is touched (RED pre-fix: the first anchor gets an id)', async ({ page: pg }) => {
        await scene(pg);
        expect(await fillRegion(pg, 2), 'two fresh anchors, no id yet').toBe(0);
        const r = await pg.evaluate(() => {
            const rg = document.getElementById('rg');
            let msg = null;
            try { window.gina.link.bindLinks(rg, 'x'); } catch (e) { msg = e.message; }
            return { msg: msg, ids: Array.prototype.map.call(rg.querySelectorAll('a'), (a) => a.getAttribute('id')) };
        });
        expect(r.msg).toBe('`options` must be an object');
        expect(r.ids, 'no anchor touched').toEqual([null, null]);
    });

    test('§09 CONTROL — a link in the popin to the same site, another origin, CORS allowed: written', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.c9')).toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="c9"]', { timeout: 8000 });
        expect(seen('c9').filter((r) => r.xrw).length, 'one XHR').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§10 CONTROL — a link in the popin to the page\'s own origin: written', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.c10')).toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="c10"]', { timeout: 8000 });
        expect(st.errors).toEqual([]);
    });

    test('§11 CONTROL — a link in the popin to another site with no CORS header: the browser refuses it, not written', async ({ page: pg }) => {
        const st = await scene(pg); await openL(pg);
        expect(await click(pg, 'dialog[open] a.c11')).toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expect(seen('c11').filter((r) => r.xrw).length, 'the XHR reached the server').toBe(1);
        expect(s.frag, 'not written').toBe('La');
        expect(s.x).toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§12 CONTROL — a link outside any popin to another site with CORS keeps its answer (#B288): success.<id>', async ({ page: pg }) => {
        const st = await scene(pg);
        expect(await click(pg, '#out a.c12')).toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expect(seen('c12').filter((r) => r.xrw).length, 'one XHR').toBe(1);
        expect(s.ok.length, 'success.<id> once').toBe(1);
        expect(s.err.filter((x) => x.name === 'link'), 'no error').toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§13 CONTROL — a form in the popin posting to the page\'s own origin: written', async ({ page: pg }) => {
        const st = await scene(pg, { links: false }); await openL(pg, false);
        expect(await click(pg, 'dialog[open] #pf13-submit')).toBe(true);
        await pg.waitForSelector('dialog[open] [data-frag="f13"]', { timeout: 8000 });
        expect(st.errors).toEqual([]);
    });
});
