'use strict';

/**
 * Playwright RUNTIME e2e for #B1181 — a popin closed and opened again in the same task.
 *
 * `close()` on a <dialog> queues the dialog's `close` event as a task. The popin plugin's native `close`
 * listener (bindNativeCloseSync) ran popinClose whenever the popin was still flagged open or loading, so page
 * code that closed a popin and opened the same popin again in one task had that event run after the new open:
 * it cancelled the load of a popin registered with `preOpen` (its loading shell showing), or closed the popin
 * once its content had landed. Fix: the listener returns when its dialog is open again at dispatch (the user
 * agent removes `open` before it queues the event, so an Escape still closes the popin and keeps it in step).
 *
 * Popins: L (`preOpen`, a validator) and N (a validator, no `preOpen`); fragments La / Lb / Na / Nb, each with
 * a form and a close button. Some arms add the page's own `open` / `loaded` / `error` handlers on L.
 * Arms:
 *   §01 a legacy trigger clicked in the same task as the close (RED pre-fix: nothing opens)
 *   §02 gina.popin.close(name), then gina.popin.load(name, url).open(), in one task (RED pre-fix: nothing opens)
 *   §03 a declarative trigger clicked in the same task as the close (RED pre-fix: nothing opens)
 *   §04 CONTROL — the same race on N (no `preOpen`) opens on both sides of the fix
 *   §05 CONTROL — Escape on the open popin closes it and keeps it in step on both sides
 *   §06 CONTROL — Escape on the loading shell closes it, and the late answer injects nothing, on both sides
 *   §07 CONTROL — 2.5 s between the close and the re-open: the popin opens on both sides
 *
 * Every race runs in ONE page evaluate (no await between the close and the re-open) and asserts that the
 * re-open's loading shell was up in that same task, so a setup that slipped into a later task cannot pass for
 * a fix. Pages load with `?debug=true` (the dev client); every non-GET request is answered 204.
 *
 * Subtract lever: B1181_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL
 * (page.route, zero disk mutation); `routeHits` is the evidence it executed.
 *
 * Run:
 *   npx playwright test test/e2e/popin-close-reopen-b1181.spec.js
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
const FORM = (id) => '<form id="' + id + '" data-gina-form-rule="vform" action="/b1181/f/save" method="post">'
    + '<input name="ref" value="x"><button id="' + id + '-submit" type="submit">Save</button></form>';
const FRAG = (k, formId) => '<div data-frag="' + k + '" id="frag' + k + '"><h2 id="frag' + k + '-title">' + k + '</h2>'
    + FORM(formId) + CLOSE + '</div>';
const FRAGS = { La: FRAG('La', 'lform'), Lb: FRAG('Lb', 'lform'), Na: FRAG('Na', 'nform'), Nb: FRAG('Nb', 'nform') };

// the hform whisper carries a non-empty rules set, so the validator boots (gina.validator)
const PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>close and reopen</title>'
    + '<link rel="icon" href="data:,">'
    + '<link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
    + '<script src="/js/gina.onload.hform.js"></script>'
    + '<script src="/js/gina.min.js"></script>'
    + '<script>' + KICKER + '</script>'
    + '</head><body><h1>close and reopen</h1>'
    + '<div id="blk-a"><button type="button" data-gina-popin-name="L" data-gina-popin-url="/b1181/f/La">Open L a</button> '
    + '<button type="button" data-gina-popin-name="N" data-gina-popin-url="/b1181/f/Na">Open N a</button></div>'
    + '<div id="blk-b"><button type="button" data-gina-popin-name="L" data-gina-popin-url="/b1181/f/Lb">Open L b</button> '
    + '<button type="button" data-gina-popin-name="N" data-gina-popin-url="/b1181/f/Nb">Open N b</button></div>'
    + '</body></html>';

const SEL = { La: '#blk-a [data-gina-popin-name="L"]', Lb: '#blk-b [data-gina-popin-name="L"]',
    Na: '#blk-a [data-gina-popin-name="N"]', Nb: '#blk-b [data-gina-popin-name="N"]', D: '#decl-L' };

const html = (body) => ({ status: 200, contentType: 'text/html; charset=utf-8', body: body });

/** Counts each injection of a fragment root (one added [data-frag] node per body write). */
function initCounters() {
    window.__b = { applied: {}, handlers: {} };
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
    if (process.env.B1181_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1181_PREFIX_BUNDLE);
        await page.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/**
 * Page + fragment routes, the counters, then popins L (`preOpen`, validator; the page's own open / loaded /
 * error handlers when `opts.pageHandlers`) and N (validator) registered.
 * @param {object} page
 * @param {object} opts - { pageHandlers: boolean, slow: { <fragment>: <delay ms> } }
 */
async function gotoScene(page, opts) {
    const routeHits = await maybeServePrefixBundle(page);
    await page.addInitScript(initCounters);
    await page.route(/\/b1181-reopen(\?.*)?$/, (r) => r.fulfill(html(PAGE)));
    await page.route(/\/b1181\/f\/[A-Za-z]+(\?.*)?$/, async (route) => {
        const req = route.request();
        if (req.method() !== 'GET' && req.method() !== 'HEAD') {
            return route.fulfill({ status: 204, body: '' });
        }
        const name = new URL(req.url()).pathname.split('/').pop();
        const body = FRAGS[name];
        if (typeof body !== 'string') {
            return route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'no fragment ' + name });
        }
        const delay = (opts.slow && opts.slow[name]) || 0;
        if (delay) { await new Promise((r) => setTimeout(r, delay)); }
        try { await route.fulfill(html(body)); } catch (e) { /* the request was aborted */ }
    });
    await page.goto(BASE + '/b1181-reopen?debug=true');
    await page.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true
        && window.gina.hasPopinHandler === true && window.gina.validator), null, { timeout: 15000 });
    const reg = await page.evaluate((withHandlers) => new Promise((resolve) => {
        var timer = setTimeout(function () { resolve('TIMEOUT'); }, 8000);
        window.require(['gina/popin'], function (Popin) {
            var ready = 0;
            var done = function () { if (++ready === 2) { clearTimeout(timer); resolve('READY'); } };
            var bump = function (k) { window.__b.handlers[k] = (window.__b.handlers[k] || 0) + 1; };
            new Popin({ name: 'L', validator: window.gina.validator, preOpen: true }).on('ready', function () {
                if (withHandlers) {
                    var p = window.gina.popin.getPopinByName('L');
                    p.on('open', function () { bump('open'); });
                    p.on('loaded', function (e, cur) { bump('loaded'); if (!cur || !cur.target) { return; } });
                    p.on('error', function (e) { try { e.preventDefault(); } catch (x) { /* none */ } bump('error'); });
                }
                done();
            });
            new Popin({ name: 'N', validator: window.gina.validator }).on('ready', function () { done(); });
        });
    }), !!opts.pageHandlers);
    expect(reg, 'popins L and N must register').toBe('READY');
    await page.waitForTimeout(150);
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

function readPopin(page, name) {
    return page.evaluate((n) => {
        var p = window.gina.popin.getPopinByName(n);
        var el = p ? document.getElementById(p.id) : null;
        var f = el ? el.querySelector('[data-frag]') : null;
        return { isOpen: !!(p && p.isOpen === true), isLoading: !!(p && p.isLoading === true),
            elOpen: !!(el && el.hasAttribute('open')), elActive: !!(el && el.classList.contains('gina-popin-is-active')),
            frag: f ? f.getAttribute('data-frag') : null, openDialogs: document.querySelectorAll('dialog[open]').length,
            applied: JSON.parse(JSON.stringify(window.__b.applied)) };
    }, name);
}

/** Resolves true once popin `name` is open and active with fragment `frag` (false after `ms`). */
function opened(page, name, frag, ms) {
    return page.waitForFunction((a) => {
        var p = window.gina.popin.getPopinByName(a.name);
        var el = p ? document.getElementById(p.id) : null;
        return !!(p && p.isOpen === true && el && el.classList.contains('gina-popin-is-active')
            && el.querySelector('[data-frag="' + a.frag + '"]'));
    }, { name: name, frag: frag }, { timeout: ms }).then(() => true, () => false);
}

/** Opens a popin through `sel` and waits for `frag`, then lets it settle. */
async function prelude(page, sel, frag) {
    expect(await dispatch(page, sel), 'the prelude trigger exists').toBe(true);
    const ok = await page.waitForSelector('dialog[open] [data-frag="' + frag + '"]', { timeout: 8000 }).then(() => true, () => false);
    expect(ok, 'the prelude opens ' + frag).toBe(true);
    await page.waitForTimeout(1200);
}

/**
 * raceInPage - in ONE task (no await anywhere): close the open popin (its close button, or
 * gina.popin.close(name)), then open the SAME popin again (a trigger click, or gina.popin.load(name, url).open()),
 * reading the popin after each (serialized: self-contained).
 * @param {object} c - { name, closeBy: 'button'|'api', reopen: 'click'|'load', sel, url }
 */
function raceInPage(c) {
    var st = function () {
        var p = window.gina.popin.getPopinByName(c.name);
        var el = p ? document.getElementById(p.id) : null;
        return { isOpen: !!(p && p.isOpen === true), isLoading: !!(p && p.isLoading === true),
            elOpen: !!(el && el.hasAttribute('open')) };
    };
    var out = {};
    if (c.closeBy === 'api') {
        window.gina.popin.close(c.name);
        out.closed = true;
    } else {
        var cb = document.querySelector('dialog[open] .gina-popin-close');
        out.closed = !!cb;
        if (cb) { cb.click(); }
    }
    out.afterClose = st();
    if (c.reopen === 'load') {
        var h = window.gina.popin.load(c.name, c.url);
        out.reopened = !!(h && typeof h.open === 'function');
        if (out.reopened) { h.open(); }
    } else {
        var t = document.querySelector(c.sel);
        out.reopened = !!t;
        if (t) { t.click(); }
    }
    out.afterReopen = st();
    return out;
}

/** The checks shared by the RED arms: the race ran in one task, then the re-open is open and stays open. */
async function expectSameTaskReopenOpens(page, race, frag) {
    expect(race.closed, 'the close ran').toBe(true);
    expect(race.afterClose.isOpen, 'the popin is closed after the close').toBe(false);
    expect(race.reopened, 'the re-open ran').toBe(true);
    expect(race.afterReopen.isLoading && race.afterReopen.elOpen, 'the re-open shows its loading shell in the same task').toBe(true);
    expect(await opened(page, 'L', frag, 5000), 'the popin opens with ' + frag).toBe(true);
    await page.waitForTimeout(800);
    const st = await readPopin(page, 'L');
    expect(st.isOpen && st.elActive && st.frag === frag, 'the popin is still open with ' + frag + ' after 800 ms').toBe(true);
    expect(st.openDialogs, 'one dialog open').toBe(1);
}

test.describe('#B1181 — a popin closed and opened again in the same task (real bundle)', () => {

    test('§01 a legacy trigger clicked in the same task as the close opens the popin (RED pre-fix: nothing opens)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: true });
        await prelude(page, SEL.La, 'La');
        const race = await page.evaluate(raceInPage, { name: 'L', closeBy: 'button', reopen: 'click', sel: SEL.Lb });
        await expectSameTaskReopenOpens(page, race, 'Lb');
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n, 'the pre-fix bundle was not served').toBeGreaterThan(0);
    });

    test('§02 gina.popin.close() then gina.popin.load().open() in one task opens the popin (RED pre-fix: nothing opens)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: false });
        await prelude(page, SEL.La, 'La');
        const race = await page.evaluate(raceInPage, { name: 'L', closeBy: 'api', reopen: 'load', url: '/b1181/f/Lb' });
        await expectSameTaskReopenOpens(page, race, 'Lb');
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§03 a declarative trigger clicked in the same task as the close opens the popin (RED pre-fix: nothing opens)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: false });
        await prelude(page, SEL.La, 'La');
        await page.evaluate(() => {
            var b = document.createElement('button');
            b.type = 'button'; b.id = 'decl-L';
            b.setAttribute('data-gina-dialog', 'L');
            b.setAttribute('data-gina-dialog-src', '/b1181/f/Lb');
            b.setAttribute('data-gina-dialog-modal', '');
            b.textContent = 'Open L (declarative)';
            document.getElementById('blk-b').after(b);
        });
        const race = await page.evaluate(raceInPage, { name: 'L', closeBy: 'button', reopen: 'click', sel: SEL.D });
        await expectSameTaskReopenOpens(page, race, 'Lb');
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§04 CONTROL — the same race on a popin without preOpen opens on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: true });
        await prelude(page, SEL.Na, 'Na');
        const race = await page.evaluate(raceInPage, { name: 'N', closeBy: 'button', reopen: 'click', sel: SEL.Nb });
        expect(race.closed, 'the close ran').toBe(true);
        expect(race.afterClose.isOpen, 'the popin is closed after the close').toBe(false);
        expect(race.reopened, 'the re-open ran').toBe(true);
        expect(race.afterReopen.isLoading, 'no loading shell without preOpen').toBe(false);
        expect(await opened(page, 'N', 'Nb', 5000), 'the popin opens with Nb').toBe(true);
        await page.waitForTimeout(800);
        const st = await readPopin(page, 'N');
        expect(st.isOpen && st.elActive && st.frag === 'Nb', 'still open with Nb after 800 ms').toBe(true);
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§05 CONTROL — Escape on the open popin closes it and keeps it in step on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: true });
        await prelude(page, SEL.La, 'La');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(800);
        const st = await readPopin(page, 'L');
        expect(st.elOpen, 'the dialog is closed').toBe(false);
        expect(st.isOpen, 'the popin is not flagged open').toBe(false);
        expect(st.elActive, 'the popin is not active').toBe(false);
        expect(st.openDialogs, 'no dialog open').toBe(0);
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§06 CONTROL — Escape on the loading shell closes it and the late answer injects nothing on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: true, slow: { La: 3000 } });
        expect(await dispatch(page, SEL.La), 'the trigger exists').toBe(true);
        await page.waitForTimeout(600);
        const shell = await readPopin(page, 'L');
        expect(shell.isLoading && shell.elOpen && !shell.isOpen, 'the loading shell is up').toBe(true);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(3500);
        const st = await readPopin(page, 'L');
        expect(st.elOpen, 'the dialog is closed').toBe(false);
        expect(st.isLoading, 'the load is no longer pending').toBe(false);
        expect(st.isOpen, 'the popin is not flagged open').toBe(false);
        expect(st.openDialogs, 'no dialog open').toBe(0);
        expect(st.applied.La || 0, 'the late answer injected nothing').toBe(0);
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });

    test('§07 CONTROL — a 2.5 s wait between the close and the re-open opens the popin on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const hits = await gotoScene(page, { pageHandlers: true });
        await prelude(page, SEL.La, 'La');
        expect(await dispatch(page, 'dialog[open] .gina-popin-close'), 'the close button exists').toBe(true);
        await page.waitForTimeout(2500);
        expect((await readPopin(page, 'L')).isOpen, 'the popin is closed after the wait').toBe(false);
        expect(await dispatch(page, SEL.Lb), 'the trigger exists').toBe(true);
        expect(await opened(page, 'L', 'Lb', 5000), 'the popin opens with Lb').toBe(true);
        await page.waitForTimeout(800);
        const st = await readPopin(page, 'L');
        expect(st.isOpen && st.elActive && st.frag === 'Lb', 'still open with Lb after 800 ms').toBe(true);
        expect(errors).toEqual([]);
        if (process.env.B1181_PREFIX_BUNDLE) expect(hits.n).toBeGreaterThan(0);
    });
});
