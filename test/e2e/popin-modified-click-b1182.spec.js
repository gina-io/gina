'use strict';

/**
 * Playwright RUNTIME e2e for #B1182 — a Cmd/Ctrl, Shift or Alt click on a popin link is the browser's.
 *
 * The popin guide says that gina intercepts the plain left-click only. No click listener of the popin
 * plugin read a modifier key, so such a click opened the dialog, or loaded a popin's link into it, and the
 * browser opened no tab, window or download. The rule now holds on the new triggers (AJAX and in-page),
 * the older `data-gina-popin-name` ones, their child elements, and the links in popin content. A button
 * trigger, an `<a href="#">` placeholder and a close element have nothing to open in a tab and keep their
 * action; a disabled link still does nothing.
 *
 * On every engine an arm reads the click itself (`defaultPrevented`, read once its dispatch is over) and
 * the dialogs; what the browser then opens is asserted on Chromium, where Cmd/Ctrl opens a tab, Shift a
 * window and Alt saves the link. WebKit on Linux follows an Alt click in the page itself, as a plain link:
 * the page that held the click is gone then, and its new URL is the proof that gina left the click alone.
 *
 * Red-first: B1182_PREFIX_BUNDLE=<a pre-#B1182 gina.min.js> serves those bytes to every arm. The « left to
 * the browser » arms then fail; the CONTROL arms pass on both bundles.
 *
 * Run: GINA_E2E_PORT=3283 npx playwright test test/e2e/popin-modified-click-b1182.spec.js
 */
const fs = require('fs');
const { test, expect } = require('@playwright/test');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;
const PREFIX = process.env.B1182_PREFIX_BUNDLE ? fs.readFileSync(process.env.B1182_PREFIX_BUNDLE) : null;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

// the last click, kept from the capture phase so that its `defaultPrevented` can be read after its dispatch
const CLICK_SPY = 'document.addEventListener("click",function(e){window.__click=e;},true);';

const PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>modified clicks</title><link rel="icon" href="data:,">'
    + '<link rel="stylesheet" href="/css/vendor/gina/gina.min.css"><script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
    + '<script>' + CLICK_SPY + KICKER + '</script></head><body><h1>modified clicks</h1>'
    + '<p><a id="ajax" href="/page/ajax" data-gina-dialog="ajaxpop" data-gina-dialog-src="/page/ajax">ajax</a></p>'
    + '<p><a href="/page/child" data-gina-dialog="childpop" data-gina-dialog-src="/page/child"><span id="ajax-child">child</span></a></p>'
    + '<p><a id="inpage" href="#terms" data-gina-dialog="terms">in-page</a></p><dialog id="terms"><p>terms</p></dialog>'
    + '<p><a class="older" href="/page/older" data-gina-popin-name="older">older</a></p>'
    + '<p><a href="/page/olderchild" data-gina-popin-name="olderchild"><span id="older-child">child</span></a></p>'
    + '<p><button id="button" data-gina-dialog="buttonpop" data-gina-dialog-src="/page/button">button</button></p>'
    + '<p><a id="placeholder" href="#" data-gina-dialog="placeholderpop" data-gina-dialog-src="/page/placeholder">placeholder</a></p>'
    + '<p><button id="host" data-gina-dialog="host" data-gina-dialog-src="/page/host">host</button></p></body></html>';

const HOST = '<div id="host-content"><p><a class="in" href="/page/inner">inner</a></p><p><a class="off" href="/page/off" disabled>off</a></p>'
    + '<p><a class="gina-popin-close" href="/page/closed">close</a></p></div>';

async function scene(page, context) {
    if (PREFIX) {
        await page.route('**/js/gina.min.js', (r) => r.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: PREFIX }));
    }
    await context.route('**/page/*', (r) => r.fulfill({
        status: 200, contentType: 'text/html; charset=utf-8',
        body: /\/host$/.test(r.request().url()) ? HOST : '<p class="frag">' + new URL(r.request().url()).pathname + '</p>'
    }));
    await page.route('**/modified-clicks', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE }));
    await page.goto(BASE + '/modified-clicks');
    await page.waitForFunction(() => window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true, null, { timeout: 15000 });
    const ready = await page.evaluate(() => new Promise((resolve) => {
        setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (Popin) {
            new Popin({ name: 'older' }).on('ready', function () {
                new Popin({ name: 'olderchild' }).on('ready', function () { resolve('READY'); });
            });
        });
    }));
    expect(ready).toBe('READY');
}

const openDialogs = (page) => page.locator('dialog[open]').count();
/** Whether gina cancelled the last click, read in a new task, once its dispatch is over; `null` when the page was replaced. */
const cancelled = (page) => page.evaluate(() => new Promise((r) => setTimeout(() => r(window.__click ? window.__click.defaultPrevented : null), 0)))
    .catch((e) => { if (/context was destroyed|navigation/i.test(e.message)) { return null; } throw e; });

/** Clicks `selector` with `key` held and expects the browser, and the browser only, to act on `url`. */
async function expectBrowser(page, context, browserName, selector, key, url) {
    const before = await openDialogs(page);
    const acted = browserName !== 'chromium' ? null
        : key === 'Alt' ? page.waitForEvent('download', { timeout: 5000 }).catch(() => null)
        : context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await page.locator(selector).click({ modifiers: [key] });
    const stopped = await cancelled(page);
    if (stopped === null && key === 'Alt') { await page.waitForURL(url); }
    else { expect(stopped, 'gina must leave the click alone').toBe(false); }
    if (acted) {
        const got = await acted;
        expect(got, 'the browser must open a tab or a window, or save the link').not.toBeNull();
        if (key !== 'Alt') { await got.waitForURL(url); }
        else { expect(got.url()).toMatch(url); }
    }
    await expect(page.locator('dialog[open]'), 'no dialog opens').toHaveCount(before);
}

const TRIGGERS = [
    ['a new AJAX trigger', '#ajax', /\/page\/ajax$/],
    ['a child of a new trigger', '#ajax-child', /\/page\/child$/],
    ['an in-page trigger', '#inpage', /#terms$/],
    ['an older trigger', '[data-gina-popin-name="older"]', /\/page\/older$/],
    ['a child of an older trigger', '#older-child', /\/page\/olderchild$/]
];

test.describe('#B1182 a modified click on a popin link is left to the browser', () => {

    TRIGGERS.forEach(([what, selector, url], i) => {
        const keys = /in-page/.test(what) ? ['ControlOrMeta', 'Shift'] : ['ControlOrMeta', 'Shift', 'Alt'];
        keys.forEach((key) => {
            test('0' + (i + 1) + ' - ' + what + ', ' + key, async ({ page, context, browserName }) => {
                await scene(page, context);
                await expectBrowser(page, context, browserName, selector, key, url);
            });
        });
        test('0' + (i + 1) + ' - CONTROL: ' + what + ', a plain click opens the dialog', async ({ page, context }) => {
            await scene(page, context);
            await page.locator(selector).click();
            await expect(page.locator('dialog[open]')).toHaveCount(1);
            expect(await cancelled(page)).toBe(true);
        });
    });

    test('06 - a link in popin content: the popin keeps its content and can still be closed', async ({ page, context, browserName }) => {
        await scene(page, context);
        await page.click('#host');
        await expect(page.locator('dialog[open] #host-content')).toBeVisible();
        for (const key of ['ControlOrMeta', 'Shift']) {
            await expectBrowser(page, context, browserName, 'dialog[open] a.in', key, /\/page\/inner$/);
        }
        await expect(page.locator('dialog[open] #host-content'), 'nothing was loaded into the popin').toBeVisible();
        await page.evaluate(() => window.gina.popin.close('host'));
        await expect(page.locator('dialog[open]'), 'no load is pending, so close() works').toHaveCount(0);
    });

    test('07 - CONTROL: a plain click on that link loads it into the popin', async ({ page, context }) => {
        await scene(page, context);
        await page.click('#host');
        await page.click('dialog[open] a.in');
        await expect(page.locator('dialog[open] .frag')).toHaveText('/page/inner');
    });

    test('08 - CONTROL: a disabled link in popin content does nothing, whatever key is held', async ({ page, context }) => {
        await scene(page, context);
        await page.click('#host');
        await page.locator('dialog[open] a.off').click({ modifiers: ['ControlOrMeta'], force: true });
        expect(await cancelled(page)).toBe(true);
        await expect(page.locator('dialog[open] #host-content')).toBeVisible();
        expect(context.pages().length).toBe(1);
    });

    test('09 - CONTROL: a close element closes the popin, whatever key is held', async ({ page, context }) => {
        await scene(page, context);
        await page.click('#host');
        await page.locator('dialog[open] a.gina-popin-close').click({ modifiers: ['ControlOrMeta'] });
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        expect(context.pages().length).toBe(1);
    });

    ['#button', '#placeholder'].forEach((selector, i) => {
        test('1' + i + ' - CONTROL: ' + selector + ' has nothing to open in a tab: it opens its dialog, whatever key is held', async ({ page, context }) => {
            await scene(page, context);
            await page.locator(selector).click({ modifiers: ['Shift'] });
            await expect(page.locator('dialog[open]')).toHaveCount(1);
            expect(context.pages().length).toBe(1);
        });
    });
});
