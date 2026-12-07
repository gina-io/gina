'use strict';

/**
 * Playwright RUNTIME e2e for #B1179 (c) — a declarative `<a>` trigger inside popin content opens its dialog.
 *
 * popinBind binds the `<a>` elements of a popin's content as links: their click is cancelled and the href
 * loaded into that popin. An `<a>` carrying `data-gina-dialog` or `data-gina-dialog-src` is a popin trigger,
 * owned by the delegated document listener, which opens its dialog as it opens a `<button>` trigger; bound as
 * a link, its click never reached that listener, and its URL loaded into the current popin. popinBind now
 * skips such an `<a>`, with exactly the two attributes the document listener owns.
 *
 * Arms:
 *   §01 an `<a href>` declarative trigger inside the content: its dialog opens as a second popin, the first
 *       keeps its content (RED pre-fix: its URL is loaded into the first popin)
 *   §02 CONTROL — a `<button>` with the same attributes opens its dialog on both sides of the fix
 *   §03 CONTROL — an `<a href="#">` with the same attributes opens its dialog on both sides
 *   §04 CONTROL — a plain `<a href>` still loads into the popin on both sides
 *   §05 CONTROL — an `<a href>` carrying only `data-gina-dialog-preload` keeps the link rules on both sides
 *
 * Subtract lever: B1179_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL.
 *
 * Run:
 *   npx playwright test test/e2e/popin-declarative-link-b1179.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

function page(src) {
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>declarative link</title>'
        + '<link rel="icon" href="data:,">'
        + '<link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
        + '<script src="/js/gina.onload.js"></script>'
        + '<script src="/js/gina.min.js"></script>'
        + '<script>' + KICKER + '</script>'
        + '</head><body><h1>declarative link</h1>'
        + '<button type="button" id="dk" data-gina-dialog="K" data-gina-dialog-src="' + src + '" data-gina-dialog-modal="true"'
        + ' data-gina-dialog-preload="false">Open K</button>'
        + '</body></html>';
}

const CLOSE = '<button class="gina-popin-close" type="button">Close</button>';
const T_ATTRS = ' data-gina-dialog="T" data-gina-dialog-src="/b1179c/fragT" data-gina-dialog-preload="false"';
const FRAGS = {
    CA: '<div data-frag="CA"><h2>CA</h2><a class="inner" href="/b1179c/fragT"' + T_ATTRS + '>open T</a> ' + CLOSE + '</div>',
    CB: '<div data-frag="CB"><h2>CB</h2><button class="inner" type="button"' + T_ATTRS + '>open T</button> ' + CLOSE + '</div>',
    CH: '<div data-frag="CH"><h2>CH</h2><a class="inner" href="#"' + T_ATTRS + '>open T</a> ' + CLOSE + '</div>',
    CD: '<div data-frag="CD"><h2>CD</h2><a class="inner" href="/b1179c/fragD">load D</a> ' + CLOSE + '</div>',
    CP: '<div data-frag="CP"><h2>CP</h2><a class="inner" href="/b1179c/fragD" data-gina-dialog-preload="false">load D</a> ' + CLOSE + '</div>',
    T:  '<div data-frag="T"><h2>T</h2>' + CLOSE + '</div>',
    D:  '<div data-frag="D"><h2>D</h2>' + CLOSE + '</div>'
};

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1179_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1179_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** The page whose declarative trigger opens K with fragment `name`; every fragment routed. */
async function gotoScene(pg, name) {
    const routeHits = await maybeServePrefixBundle(pg);
    await pg.route('**/b1179-link', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: page('/b1179c/frag' + name) }));
    for (const k of Object.keys(FRAGS)) {
        await pg.route('**/b1179c/frag' + k, (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FRAGS[k] }));
    }
    await pg.goto(BASE + '/b1179-link');
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    return routeHits;
}

function collectPageErrors(pg) {
    const errors = [];
    pg.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    return errors;
}

function dispatch(pg, sel) {
    return pg.evaluate((s) => { var e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);
}

/** Open K, then click the `.inner` element of its content; returns the state of K and T. */
async function openThenClickInner(pg, name) {
    await dispatch(pg, '#dk');
    await pg.waitForSelector('dialog[open] [data-frag="' + name + '"]', { timeout: 5000 });
    await pg.waitForTimeout(300);
    await dispatch(pg, 'dialog[open] .inner');
    await pg.waitForTimeout(1500);
    return pg.evaluate(() => {
        var k = window.gina.popin.getPopinByName('K'), t = window.gina.popin.getPopinByName('T');
        var kel = k ? document.getElementById(k.id) : null, tel = t ? document.getElementById(t.id) : null;
        var fragOf = function (el) { var f = el ? el.querySelector('[data-frag]') : null; return f ? f.getAttribute('data-frag') : null; };
        return { kOpen: !!(k && k.isOpen), kFrag: fragOf(kel), tRegistered: !!t, tOpen: !!(t && t.isOpen), tFrag: fragOf(tel),
            openDialogs: document.querySelectorAll('dialog[open]').length, path: location.pathname };
    });
}

function expectTOpened(st) {
    expect(st.tRegistered, 'T is registered by its trigger').toBe(true);
    expect(st.tOpen, 'T is open').toBe(true);
    expect(st.tFrag, 'T shows its own content').toBe('T');
    expect(st.kOpen, 'K stays open').toBe(true);
    expect(st.openDialogs, 'two dialogs open').toBe(2);
    expect(st.path, 'no navigation').toBe('/b1179-link');
}

test.describe('#B1179 (c) — a declarative <a> trigger inside popin content (real bundle)', () => {

    test('§01 an <a href> declarative trigger opens its dialog as a second popin (RED pre-fix: its URL loads into the first)', async ({ page: pg }) => {
        const errors = collectPageErrors(pg);
        const hits = await gotoScene(pg, 'CA');
        const st = await openThenClickInner(pg, 'CA');
        expectTOpened(st);
        expect(st.kFrag, 'K keeps its content').toBe('CA');
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n, 'the pre-fix bundle was not served').toBeGreaterThan(0);
    });

    test('§02 CONTROL — a <button> declarative trigger opens its dialog on both sides', async ({ page: pg }) => {
        const errors = collectPageErrors(pg);
        const hits = await gotoScene(pg, 'CB');
        const st = await openThenClickInner(pg, 'CB');
        expectTOpened(st);
        expect(st.kFrag).toBe('CB');
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§03 CONTROL — an <a href="#"> declarative trigger opens its dialog on both sides', async ({ page: pg }) => {
        const errors = collectPageErrors(pg);
        const hits = await gotoScene(pg, 'CH');
        const st = await openThenClickInner(pg, 'CH');
        expectTOpened(st);
        expect(st.kFrag).toBe('CH');
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§04 CONTROL — a plain <a href> still loads into the popin on both sides', async ({ page: pg }) => {
        const errors = collectPageErrors(pg);
        const hits = await gotoScene(pg, 'CD');
        const st = await openThenClickInner(pg, 'CD');
        expect(st.kOpen).toBe(true);
        expect(st.kFrag, 'the link loaded into K').toBe('D');
        expect(st.tRegistered).toBe(false);
        expect(st.openDialogs).toBe(1);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§05 CONTROL — an <a href> carrying only data-gina-dialog-preload keeps the link rules on both sides', async ({ page: pg }) => {
        const errors = collectPageErrors(pg);
        const hits = await gotoScene(pg, 'CP');
        const st = await openThenClickInner(pg, 'CP');
        expect(st.kOpen).toBe(true);
        expect(st.kFrag, 'the link loaded into K').toBe('D');
        expect(st.tRegistered).toBe(false);
        expect(st.openDialogs).toBe(1);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });
});
