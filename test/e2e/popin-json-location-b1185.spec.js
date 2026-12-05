'use strict';

/**
 * Playwright RUNTIME e2e for #B1185 and #B1187 — a popin follows a JSON answer's location only when it is an http(s) URL.
 *
 * Before the fix the popin's JSON protocol handed `result.location` to `document.location` and to `window.open` with no
 * scheme check, and loaded `result.popin.url` into the popin: a JSON answer whose location is a `javascript:` URL ran its
 * script in the page, and a `data:` popin URL had its markup written into the popin. Now `location`, `popin.location` and
 * `popin.url` are followed only when they resolve to `http:` or `https:` (a relative URL included); any other is refused
 * (`error.<id>` with status 422, a dev-mode warning), nothing followed. #B1187: a JSON `target` named `blank`, `self`,
 * `parent` or `top` gains its `_`, and one already written `_self` stays `_self` (it became `__self`, which opened a window).
 *
 * Scene: every answer is the page's own origin, through `page.route` (no CORS is involved). Popin L shows one link per arm
 * (no id: popinBind binds each); each link's URL answers JSON. A `javascript:` location pushes its tag to `window.__x` when
 * it runs (through `window.opener` when it runs in a window the page opened).
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle and on a build with the #B1184 fix alone; « CONTROL » passes on both):
 *   §01 a JSON location that is a `javascript:` URL: refused (error.<id>, 422), nothing ran, the page stays  (RED pre-fix)
 *   §02 the same with `isXhrRedirect` and target `blank`: refused, no window opened                          (RED pre-fix)
 *   §03 a JSON `popin.url` that is a `data:` URL: refused with a 422, nothing written                        (RED pre-fix)
 *   §04 #B1187: `isXhrRedirect` with target `_self`: loaded into the popin, no window opened                 (RED pre-fix)
 *   §05 dev mode: a refused location logs a warning naming it                                              (RED pre-fix)
 *   §06 CONTROL — `isXhrRedirect` with no target: loaded into the popin
 *   §07 CONTROL — `isXhrRedirect` with target `self`: loaded into the popin
 *   §08 CONTROL — `isXhrRedirect` with target `blank` and an http(s) location: that window opens (the instrument control
 *       for §02 and §04: a window opened from the JSON protocol is seen in this harness)
 *   §09 CONTROL — a relative location with no `isXhrRedirect`: the page goes there
 *   §10 CONTROL — a JSON answer with no location: success.<id>, nothing followed
 *
 * Subtract lever: B1185_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL.
 *
 * Run:
 *   npx playwright test test/e2e/popin-json-location-b1185.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

const CLOSE = '<button class="gina-popin-close" type="button">Close</button>';
const PUSH = 'window.__x=(window.__x||[]);window.__x.push';
const HTML = 'text/html; charset=utf-8';
const JSONT = 'application/json; charset=utf-8';

// a `javascript:` URL that pushes `tag`: in the page, or through the opener in a window the page opened
const js = (tag) => "javascript:void((function(w){w.__x=(w.__x||[]);w.__x.push('" + tag + "');})(window.opener||window))";
const DATA3 = 'data:text/html,' + encodeURIComponent('<div data-frag="j3"><h2>j3</h2><img src="/b1185/px404" onerror="' + PUSH + "('j3')" + '"></div>');

// the JSON answer of each arm's link
const JSONS = {
    j1: { location: js('j1') },
    j2: { location: js('j2'), isXhrRedirect: true, target: 'blank' },
    j3: { location: '/b1185/next', isXhrRedirect: true, popin: { url: DATA3 } },
    b4: { location: '/b1185/frag/Lb', isXhrRedirect: true, target: '_self' },
    w5: { location: js('w5') },
    c6: { location: '/b1185/frag/Lb', isXhrRedirect: true },
    c7: { location: '/b1185/frag/Lb', isXhrRedirect: true, target: 'self' },
    c8: { location: '/b1185/frag/Lc', isXhrRedirect: true, target: 'blank' },
    c9: { location: '/b1185/next' },
    c10: { b1185: 'plain' }
};

// the content of popin L: one link per arm (no id: popinBind binds each)
const FRAG_LA = '<div data-frag="La"><h2>La</h2><p>'
    + Object.keys(JSONS).map((k) => '<a class="' + k + '" href="/b1185/json/' + k + '">' + k + '</a>').join(' ')
    + '</p>' + CLOSE + '</div>';
const FRAG_LB = '<div data-frag="Lb"><h2>Lb</h2><p>b</p>' + CLOSE + '</div>';
const FRAG_LC = '<div data-frag="Lc"><h2>Lc</h2><p>c</p></div>';

const BODY = '<div id="blk">'
    + '<button type="button" data-gina-popin-name="L" data-gina-popin-url="/b1185/frag/La" data-gina-dialog-preload="false">Open L</button>'
    + '</div>';
const DOC = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>b1185</title>'
    + '<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
    + '<script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
    + '<script>' + KICKER + '</script></head><body><h1>b1185</h1>' + BODY + '</body></html>';
const NEXT = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>next</title><link rel="icon" href="data:,"></head>'
    + '<body><h1 id="b1185-next">next</h1></body></html>';

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1185_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1185_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** The page, every route, popin L registered, its error and success events recorded. Returns the request log. */
async function scene(pg) {
    const hits = await maybeServePrefixBundle(pg);
    const log = [];
    await pg.route(/\/b1185(\/.*)?(\?.*)?$/, async (route) => {
        const req = route.request();
        const p = new URL(req.url()).pathname;
        log.push(p + (req.headers()['x-requested-with'] ? ' xhr' : '') + ' ' + req.resourceType());
        if (p === '/b1185') { return route.fulfill({ status: 200, contentType: HTML, body: DOC }); }
        if (p === '/b1185/next') { return route.fulfill({ status: 200, contentType: HTML, body: NEXT }); }
        if (p === '/b1185/px404') { return route.fulfill({ status: 404, contentType: 'text/plain', body: 'no' }); }
        if (p === '/b1185/frag/La') { return route.fulfill({ status: 200, contentType: HTML, body: FRAG_LA }); }
        if (p === '/b1185/frag/Lb') { return route.fulfill({ status: 200, contentType: HTML, body: FRAG_LB }); }
        if (p === '/b1185/frag/Lc') { return route.fulfill({ status: 200, contentType: HTML, body: FRAG_LC }); }
        const m = /^\/b1185\/json\/([a-z0-9]+)$/.exec(p);
        if (m && JSONS[m[1]]) { return route.fulfill({ status: 200, contentType: JSONT, body: JSON.stringify(JSONS[m[1]]) }); }
        return route.fulfill({ status: 404, contentType: 'text/plain', body: 'no route' });
    });
    await pg.goto(BASE + '/b1185');
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    if (process.env.B1185_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    const reg = await pg.evaluate(() => new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (P) {
            window.__ev = [];
            new P({ name: 'L' }).on('ready', () => {
                const id = window.gina.popin.getPopinByName('L').id;
                ['error', 'success'].forEach((t) => {
                    document.addEventListener(t + '.' + id, (e) => { window.__ev.push({ type: t, detail: e.detail }); });
                });
                clearTimeout(timer); resolve('READY');
            });
        });
    }));
    expect(reg, 'popin L registers').toBe('READY');
    await pg.waitForTimeout(150);
    return log;
}

function collect(pg) {
    const st = { errors: [], warns: [], popups: [] };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('console', (m) => { if (m.type() === 'warning') { st.warns.push(m.text()); } });
    pg.on('popup', (p) => st.popups.push(p));
    return st;
}

const click = (pg, sel) => pg.evaluate((s) => { const e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);

const read = (pg) => pg.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const f = d ? d.querySelector('[data-frag]') : null;
    return {
        x: (window.__x || []).slice(),
        ev: (window.__ev || []).map((e) => ({ type: e.type, status: e.detail && e.detail.status, error: e.detail && e.detail.error })),
        open: document.querySelectorAll('dialog[open]').length,
        frag: f ? f.getAttribute('data-frag') : null
    };
});

/** Opens L on its fragment and clicks the link of class `cls` inside it. */
async function linkClick(pg, cls) {
    expect(await click(pg, '#blk [data-gina-popin-name="L"]'), 'trigger L clicked').toBe(true);
    await pg.waitForSelector('dialog[open] [data-frag="La"]', { timeout: 8000 });
    await pg.waitForTimeout(300);
    expect(await click(pg, 'dialog[open] a.' + cls), 'link ' + cls + ' clicked').toBe(true);
}

/** Waits, then returns the state of an arm whose location is refused. */
async function refusedArm(pg, cls) {
    await linkClick(pg, cls);
    await pg.waitForTimeout(1200);
    return read(pg);
}

const refusals = (s) => s.ev.filter((e) => e.type === 'error' && e.status === 422);

test.describe('#B1185 + #B1187 — a popin follows a JSON location only when it is an http(s) URL (real bundle)', () => {

    test('§01 a JSON location that is a javascript: URL: refused (error.<id>, 422), nothing ran, the page stays (RED pre-fix: it runs)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await refusedArm(pg, 'j1');
        expect(s.x, 'nothing ran').toEqual([]);
        expect(refusals(s).length, 'error.<id> once, status 422').toBe(1);
        expect(refusals(s)[0].error, 'the error names the location').toContain("javascript:void(");
        expect(pg.url(), 'the page stays').toBe(BASE + '/b1185');
        expect(s.frag, 'the popin keeps its content').toBe('La');
        expect(st.errors).toEqual([]);
    });

    test('§02 the same with isXhrRedirect and target blank: refused, no window opened (RED pre-fix: its script runs in the page)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await refusedArm(pg, 'j2');
        expect(st.popups.length, 'no window opened').toBe(0);
        expect(s.x, 'nothing ran').toEqual([]);
        expect(refusals(s).length, 'error.<id> once, status 422').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§03 a JSON popin.url that is a data: URL: refused with a 422, nothing written (RED pre-fix: loaded into the popin)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await refusedArm(pg, 'j3');
        expect(refusals(s).length, 'error.<id> once, status 422').toBe(1);
        expect(s.x, 'nothing ran').toEqual([]);
        expect(s.frag, 'the popin keeps its content').toBe('La');
        expect(pg.url(), 'the page stays').toBe(BASE + '/b1185');
        expect(st.errors).toEqual([]);
    });

    test('§04 #B1187: isXhrRedirect with target _self: loaded into the popin, no window opened (RED pre-fix: a window named __self opens)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await linkClick(pg, 'b4');
        await pg.waitForSelector('dialog[open] [data-frag="Lb"]', { timeout: 8000 });
        await pg.waitForTimeout(400);
        expect(st.popups.length, 'no window opened').toBe(0);
        expect(st.errors).toEqual([]);
    });

    test('§05 dev mode: a refused location logs a warning naming it (RED pre-fix: no warning)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await pg.evaluate(() => { window.gina.config.envIsDev = true; });
        const s = await refusedArm(pg, 'w5');
        expect(st.warns.filter((w) => w.indexOf(js('w5')) > -1 && w.indexOf('which is not an http(s) URL') > -1).length).toBe(1);
        expect(s.x, 'nothing ran').toEqual([]);
    });

    test('§06 CONTROL — isXhrRedirect with no target: loaded into the popin', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await linkClick(pg, 'c6');
        await pg.waitForSelector('dialog[open] [data-frag="Lb"]', { timeout: 8000 });
        expect(st.popups.length).toBe(0);
        expect(st.errors).toEqual([]);
    });

    test('§07 CONTROL — isXhrRedirect with target self: loaded into the popin', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await linkClick(pg, 'c7');
        await pg.waitForSelector('dialog[open] [data-frag="Lb"]', { timeout: 8000 });
        expect(st.popups.length).toBe(0);
        expect(st.errors).toEqual([]);
    });

    test('§08 CONTROL — isXhrRedirect with target blank and an http(s) location: that window opens', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const [popup] = await Promise.all([pg.waitForEvent('popup', { timeout: 8000 }), linkClick(pg, 'c8')]);
        await popup.waitForLoadState('domcontentloaded');
        expect(popup.url()).toBe(BASE + '/b1185/frag/Lc');
        const s = await read(pg);
        expect(s.frag, 'the popin keeps its content').toBe('La');
        expect(s.ev.filter((e) => e.type === 'error'), 'no error').toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§09 CONTROL — a relative location with no isXhrRedirect: the page goes there', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await Promise.all([pg.waitForURL(BASE + '/b1185/next', { timeout: 8000 }), linkClick(pg, 'c9')]);
        expect(await pg.evaluate(() => !!document.getElementById('b1185-next'))).toBe(true);
        expect(st.errors).toEqual([]);
    });

    test('§10 CONTROL — a JSON answer with no location: success.<id>, nothing followed', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await linkClick(pg, 'c10');
        await pg.waitForTimeout(1200);
        const s = await read(pg);
        expect(s.ev.filter((e) => e.type === 'success').length, 'success.<id> once').toBe(1);
        expect(s.ev.filter((e) => e.type === 'error'), 'no error').toEqual([]);
        expect(s.frag, 'the popin keeps its content').toBe('La');
        expect(pg.url(), 'the page stays').toBe(BASE + '/b1185');
        expect(st.popups.length).toBe(0);
        expect(st.errors).toEqual([]);
    });
});
