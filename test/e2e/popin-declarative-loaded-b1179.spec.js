'use strict';

/**
 * Playwright RUNTIME e2e for #B1179 (b) — the declarative trigger's `loaded.<id>` listener.
 *
 * A declarative trigger (`data-gina-dialog`) loads its popin through `popinLoad`, which fires `loaded.<id>`
 * with the body; the listener `openFromTrigger` attaches applies that body and opens the popin. That listener
 * was registered only while the shared `gina.events['loaded.<id>']` name was free, and never detached:
 *   - a consumer's own `$popin.on('loaded', …)` registered before the first declarative open writes that name,
 *     so the engine registered nothing and the open showed nothing;
 *   - each close deletes the name, so each later declarative open registered one more listener and the body
 *     was applied once per open so far;
 *   - a later legacy load of the same popin reached the leftover listener too, and the body was applied twice.
 * Fix: one listener per popin, attached on the popin's element, applying only the load the declarative open
 * started.
 *
 * Arms:
 *   §01 a consumer `loaded` handler registered at ready, then a cold declarative open: the popin opens with its
 *       body (RED pre-fix: nothing opens)
 *   §02 declarative open + close ×4: one body injection per open (RED pre-fix: 1, 2, 3, 4)
 *   §03 declarative open, close, legacy open: the legacy open applies the body once (RED pre-fix: twice)
 *   §04 CONTROL — no consumer handler, a cold declarative open opens on both sides of the fix
 *   §05 CONTROL — legacy open + close ×4: one injection per open on both sides
 *
 * Subtract lever: B1179_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL
 * (page.route, zero disk mutation); `routeHits` is the evidence it executed.
 *
 * Run:
 *   npx playwright test test/e2e/popin-declarative-loaded-b1179.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

// gina's legacy binder replaces a legacy trigger's id with its own `popin.click.*` id when the popin registers, so
// the legacy trigger is selected by its attribute.
const LEG = '[data-gina-popin-name="K"]';

const PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>declarative loaded</title>'
    + '<link rel="icon" href="data:,">'
    + '<link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
    + '<script src="/js/gina.onload.js"></script>'
    + '<script src="/js/gina.min.js"></script>'
    + '<script>' + KICKER + '</script>'
    + '</head><body><h1>declarative loaded</h1>'
    + '<button type="button" data-gina-popin-name="K" data-gina-popin-url="/b1179l/fragP">Open K (legacy)</button> '
    + '<button type="button" id="dk" data-gina-dialog="K" data-gina-dialog-src="/b1179l/fragP" data-gina-dialog-modal="true"'
    + ' data-gina-dialog-preload="false">Open K</button>'
    + '</body></html>';

const FRAG_P = '<div data-frag="P" id="fragP"><h2>P</h2><p>plain</p><button class="gina-popin-close" type="button">Close</button></div>';

/** Counts each injection of a fragment root (one added [data-frag] node per body write). */
function initCounters() {
    window.__b = { applied: {}, handler: 0, handlerDetail: [] };
    new MutationObserver(function (records) {
        for (var r = 0; r < records.length; r++) {
            for (var i = 0; i < records[r].addedNodes.length; i++) {
                var n = records[r].addedNodes[i];
                if (n.nodeType === 1 && n.hasAttribute('data-frag')) {
                    var k = n.getAttribute('data-frag');
                    window.__b.applied[k] = (window.__b.applied[k] || 0) + 1;
                }
            }
        }
    }).observe(document, { childList: true, subtree: true });
}

/** Optional pre-fix subtract: serve an old bundle at the bundle URL. Returns the hit counter. */
async function maybeServePrefixBundle(page) {
    const hits = { n: 0 };
    if (process.env.B1179_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1179_PREFIX_BUNDLE);
        await page.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** Page + fragment routes, the counters, then the popin K registered (with a consumer `loaded` handler when asked). */
async function gotoScene(page, withConsumer) {
    const routeHits = await maybeServePrefixBundle(page);
    await page.addInitScript(initCounters);
    await page.route('**/b1179-loaded', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE }));
    await page.route('**/b1179l/fragP', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FRAG_P }));
    await page.goto(BASE + '/b1179-loaded');
    await page.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    const reg = await page.evaluate((consumer) => new Promise((resolve) => {
        setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (Popin) {
            new Popin({ name: 'K' }).on('ready', function () {
                if (consumer) {
                    window.gina.popin.getPopinByName('K').on('loaded', function (e, detail) {
                        window.__b.handler++;
                        window.__b.handlerDetail.push(typeof detail);
                    });
                }
                resolve('READY');
            });
        });
    }), !!withConsumer);
    expect(reg, 'popin K must register').toBe('READY');
    return routeHits;
}

function collectPageErrors(page) {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    return errors;
}

/** el.click() in the page: no hover, so no warm. */
function dispatch(page, sel) {
    return page.evaluate((s) => { var e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);
}

function readK(page) {
    return page.evaluate(() => {
        var p = window.gina.popin.getPopinByName('K');
        var el = p ? document.getElementById(p.id) : null;
        return { isOpen: !!(p && p.isOpen === true), active: !!(el && el.classList.contains('gina-popin-is-active')),
            frag: !!(el && el.querySelector('[data-frag="P"]')), applied: window.__b.applied.P || 0,
            handler: window.__b.handler, handlerDetail: window.__b.handlerDetail.slice() };
    });
}

/** Open through `sel`; resolves true once K is open and active with its body (false after `ms`). */
function opened(page, ms) {
    return page.waitForFunction(() => {
        var p = window.gina.popin.getPopinByName('K');
        var el = p ? document.getElementById(p.id) : null;
        return !!(p && p.isOpen === true && el && el.classList.contains('gina-popin-is-active') && el.querySelector('[data-frag="P"]'));
    }, null, { timeout: ms }).then(() => true, () => false);
}

async function closeK(page) {
    await dispatch(page, 'dialog[open] .gina-popin-close');
    await page.waitForFunction(() => { var p = window.gina.popin.getPopinByName('K'); return !!(p && p.isOpen !== true); }, null, { timeout: 4000 });
    await page.waitForTimeout(300);
}

/** n open + close cycles through `sel`: the injections of each open. */
async function cycles(page, sel, n) {
    const per = [];
    for (let i = 0; i < n; i++) {
        const a0 = (await readK(page)).applied;
        expect(await dispatch(page, sel), 'the trigger ' + sel + ' exists').toBe(true);
        const ok = await opened(page, 5000);
        await page.waitForTimeout(300);
        per.push({ opened: ok, injections: (await readK(page)).applied - a0 });
        if (ok) { await closeK(page); }
    }
    return per;
}

test.describe('#B1179 (b) — the declarative loaded listener (real bundle)', () => {

    test('§01 a consumer loaded handler registered first does not stop a cold declarative open (RED pre-fix: nothing opens)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, true);
        await dispatch(page, '#dk');
        expect(await opened(page, 5000), 'the popin opens with its body').toBe(true);
        await page.waitForTimeout(300);
        const st = await readK(page);
        expect(st.applied, 'one injection').toBe(1);
        expect(st.handler, 'the consumer handler still hears the load').toBeGreaterThan(0);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n, 'the pre-fix bundle was not served').toBeGreaterThan(0);
    });

    test('§02 four declarative open + close cycles apply the body once per open (RED pre-fix: 1, 2, 3, 4)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, false);
        const per = await cycles(page, '#dk', 4);
        expect(per.map((x) => x.opened)).toEqual([true, true, true, true]);
        expect(per.map((x) => x.injections), 'one injection per open').toEqual([1, 1, 1, 1]);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§03 a legacy open after a declarative open + close applies the body once (RED pre-fix: twice)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, false);
        const first = await cycles(page, '#dk', 1);
        expect(first[0].opened).toBe(true);
        const a0 = (await readK(page)).applied;
        expect(await dispatch(page, LEG), 'the legacy trigger exists').toBe(true);
        expect(await opened(page, 5000), 'the legacy open opens').toBe(true);
        await page.waitForTimeout(400);
        expect((await readK(page)).applied - a0, 'one injection for the legacy open').toBe(1);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§04 CONTROL — with no consumer handler a cold declarative open opens on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, false);
        await dispatch(page, '#dk');
        expect(await opened(page, 5000)).toBe(true);
        await page.waitForTimeout(300);
        expect((await readK(page)).applied).toBe(1);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§05 CONTROL — legacy open + close ×4 apply the body once per open on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, false);
        const per = await cycles(page, LEG, 4);
        expect(per.map((x) => x.opened)).toEqual([true, true, true, true]);
        expect(per.map((x) => x.injections)).toEqual([1, 1, 1, 1]);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });
});
