'use strict';

/**
 * Playwright RUNTIME e2e for #B1179 (a) — a validator popin opened by a declarative trigger binds its forms.
 *
 * A popin registered with `new Popin({ name, validator })` and opened by a `data-gina-dialog` trigger is
 * bound by the instance owning the document listener (the boot instance, built without a validator).
 * popinBind read that instance's validator, so the popin's form was never bound: `hasForm` stayed false, no
 * validator record existed, and its submit posted the whole page. popinBind now binds with the validator the
 * popin was registered with, as popinUnbind's teardown already resolves it (#B756).
 *
 * Arms:
 *   §01 a declarative open: the form is bound to the dialog's node and its submit posts by XHR
 *       (RED pre-fix: unbound, a document POST)
 *   §02 CONTROL — a legacy open: bound, XHR, on both sides of the fix
 *   §03 a legacy open + close, then a declarative open: bound (RED pre-fix: unbound)
 *   §04 a declarative open, close, then a legacy open: both opens bound, the second to the current node with one
 *       injection (RED pre-fix: the declarative open unbound)
 *
 * The page answers a document POST 204 (the page stays) and an XHR POST with `{}`.
 * Subtract lever: B1179_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL.
 *
 * Run:
 *   npx playwright test test/e2e/popin-declarative-validator-b1179.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

// the hform whisper carries a non-empty rules set, so the validator boots (gina.validator)
// gina's legacy binder replaces a legacy trigger's id with its own `popin.click.*` id when the popin registers, so
// the legacy trigger is selected by its attribute.
const LEG = '[data-gina-popin-name="K"]';

const PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>declarative validator</title>'
    + '<link rel="icon" href="data:,">'
    + '<link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
    + '<script src="/js/gina.onload.hform.js"></script>'
    + '<script src="/js/gina.min.js"></script>'
    + '<script>' + KICKER + '</script>'
    + '</head><body><h1>declarative validator</h1>'
    + '<button type="button" data-gina-popin-name="K" data-gina-popin-url="/b1179v/fragV">Open K (legacy)</button> '
    + '<button type="button" id="dk" data-gina-dialog="K" data-gina-dialog-src="/b1179v/fragV" data-gina-dialog-modal="true"'
    + ' data-gina-dialog-preload="false">Open K</button>'
    + '</body></html>';

const FRAG_V = '<div data-frag="V" id="fragV"><h2>V</h2>'
    + '<form id="vform" data-gina-form-rule="vform" action="/b1179v/vsave" method="post"><input name="ref" value="x">'
    + '<button id="vform-submit" type="submit">Save</button></form>'
    + '<button class="gina-popin-close" type="button">Close</button></div>';

function initCounters() {
    window.__v = { applied: {} };
    new MutationObserver(function (records) {
        for (var r = 0; r < records.length; r++) {
            for (var i = 0; i < records[r].addedNodes.length; i++) {
                var n = records[r].addedNodes[i];
                if (n.nodeType === 1 && n.hasAttribute('data-frag')) {
                    var k = n.getAttribute('data-frag');
                    window.__v.applied[k] = (window.__v.applied[k] || 0) + 1;
                }
            }
        }
    }).observe(document, { childList: true, subtree: true });
}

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

/** Page, fragment and save routes (POSTs logged by resource type), then popin K registered with gina.validator. */
async function gotoScene(page) {
    const routeHits = await maybeServePrefixBundle(page);
    const posts = [];
    await page.addInitScript(initCounters);
    await page.route('**/b1179-validator', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE }));
    await page.route('**/b1179v/fragV', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FRAG_V }));
    await page.route('**/b1179v/vsave', (r) => {
        const req = r.request();
        posts.push(req.resourceType() + ':' + req.method());
        if (req.resourceType() === 'document') { return r.fulfill({ status: 204, body: '' }); }
        return r.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: '{}' });
    });
    await page.goto(BASE + '/b1179-validator');
    await page.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true
        && window.gina.validator), null, { timeout: 15000 });
    const reg = await page.evaluate(() => new Promise((resolve) => {
        setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (Popin) {
            new Popin({ name: 'K', validator: window.gina.validator }).on('ready', function () { resolve('READY'); });
        });
    }));
    expect(reg, 'popin K must register').toBe('READY');
    return { routeHits, posts };
}

function collectPageErrors(page) {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    return errors;
}

function dispatch(page, sel) {
    return page.evaluate((s) => { var e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);
}

function opened(page, ms) {
    return page.waitForFunction(() => {
        var p = window.gina.popin.getPopinByName('K');
        var el = p ? document.getElementById(p.id) : null;
        return !!(p && p.isOpen === true && el && el.classList.contains('gina-popin-is-active') && el.querySelector('#vform'));
    }, null, { timeout: ms }).then(() => true, () => false);
}

/** The binding state of the form in the open dialog. */
function readForm(page) {
    return page.evaluate(() => {
        var p = window.gina.popin.getPopinByName('K');
        var node = document.querySelector('dialog[open] #vform');
        var v = window.gina.validator;
        var rec = (v && v.$forms) ? v.$forms.vform : null;
        return { hasForm: !!(p && p.hasForm), record: !!rec, recordIsDialogNode: !!(rec && node && rec.target === node),
            applied: window.__v.applied.V || 0 };
    });
}

async function closeK(page) {
    await dispatch(page, 'dialog[open] .gina-popin-close');
    await page.waitForFunction(() => { var p = window.gina.popin.getPopinByName('K'); return !!(p && p.isOpen !== true); }, null, { timeout: 4000 });
    await page.waitForTimeout(300);
}

/** Click the form's submit and let the request land; returns the POSTs it made. */
async function submit(page, posts) {
    const n0 = posts.length;
    await dispatch(page, 'dialog[open] #vform-submit');
    await page.waitForTimeout(1500);
    return posts.slice(n0);
}

test.describe('#B1179 (a) — a validator popin opened declaratively binds its form (real bundle)', () => {

    test('§01 a declarative open binds the form and submits by XHR (RED pre-fix: unbound, a document POST)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const s = await gotoScene(page);
        await dispatch(page, '#dk');
        expect(await opened(page, 5000), 'the popin opens with its form').toBe(true);
        await page.waitForTimeout(300);
        const f = await readForm(page);
        expect(f.hasForm, 'hasForm').toBe(true);
        expect(f.recordIsDialogNode, 'the validator record is the dialog form node').toBe(true);
        const sent = await submit(page, s.posts);
        expect(sent.length, 'one POST').toBe(1);
        expect(sent[0], 'sent by XHR, not by a document navigation').toMatch(/^(xhr|fetch):POST$/);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(s.routeHits.n, 'the pre-fix bundle was not served').toBeGreaterThan(0);
    });

    test('§02 CONTROL — a legacy open binds the form and submits by XHR on both sides', async ({ page }) => {
        const errors = collectPageErrors(page);
        const s = await gotoScene(page);
        expect(await dispatch(page, LEG), 'the legacy trigger exists').toBe(true);
        expect(await opened(page, 5000)).toBe(true);
        await page.waitForTimeout(300);
        const f = await readForm(page);
        expect(f.hasForm).toBe(true);
        expect(f.recordIsDialogNode).toBe(true);
        const sent = await submit(page, s.posts);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatch(/^(xhr|fetch):POST$/);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(s.routeHits.n).toBeGreaterThan(0);
    });

    test('§03 a declarative open after a legacy open + close binds the form (RED pre-fix: unbound)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const s = await gotoScene(page);
        expect(await dispatch(page, LEG), 'the legacy trigger exists').toBe(true);
        expect(await opened(page, 5000)).toBe(true);
        await page.waitForTimeout(300);
        await closeK(page);
        await dispatch(page, '#dk');
        expect(await opened(page, 5000), 'the declarative open opens').toBe(true);
        await page.waitForTimeout(300);
        const f = await readForm(page);
        expect(f.hasForm).toBe(true);
        expect(f.recordIsDialogNode, 'bound to the node now in the dialog').toBe(true);
        const sent = await submit(page, s.posts);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatch(/^(xhr|fetch):POST$/);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(s.routeHits.n).toBeGreaterThan(0);
    });

    test('§04 declarative open, close, legacy open: both bound, the second to the current node, one injection (RED pre-fix)', async ({ page }) => {
        const errors = collectPageErrors(page);
        const s = await gotoScene(page);
        await dispatch(page, '#dk');
        expect(await opened(page, 5000)).toBe(true);
        await page.waitForTimeout(300);
        const first = await readForm(page);
        expect(first.recordIsDialogNode, 'the declarative open binds its form').toBe(true);
        await closeK(page);
        const a0 = (await readForm(page)).applied;
        expect(await dispatch(page, LEG), 'the legacy trigger exists').toBe(true);
        expect(await opened(page, 5000)).toBe(true);
        await page.waitForTimeout(400);
        const second = await readForm(page);
        expect(second.applied - a0, 'one injection for the legacy open').toBe(1);
        expect(second.recordIsDialogNode, 'the record is the node now in the dialog').toBe(true);
        expect(errors).toEqual([]);
        if (process.env.B1179_PREFIX_BUNDLE) expect(s.routeHits.n).toBeGreaterThan(0);
    });
});
