'use strict';

/**
 * Playwright RUNTIME e2e for #B803, #B1201, #B804 and #B1011 — popin events, and elements with an `id` of
 * their own in popin content.
 *
 *   01–04 #B803   `gina.popin.on()` hears open, loaded, close, success, error and destroy of every popin
 *   05    #B1201  an open served by the hover preload fires `loaded`, once, the content applied once
 *   06    #B804   a close element with its own `id` closes the popin on each open
 *   07–08 #B1011  a link with its own `id` loads into the popin, as one without; with no `href` it does nothing
 *                 until it is given one
 *   09    CONTROL a popin's own `on()`, whose name the link's load also listens to
 *
 * Red-first: B803_PREFIX_BUNDLE=<a pre-#B803 gina.min.js> serves those bytes to every arm; the arms titled
 * CONTROL pass on both bundles, the others fail.
 *
 * Run: GINA_E2E_PORT=3285 npx playwright test test/e2e/popin-events-own-id-b803.spec.js
 */
const fs = require('fs');
const { test, expect } = require('@playwright/test');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;
const PREFIX = process.env.B803_PREFIX_BUNDLE ? fs.readFileSync(process.env.B803_PREFIX_BUNDLE) : null;

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

const PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>popin events</title><link rel="icon" href="data:,">'
    + '<link rel="stylesheet" href="/css/vendor/gina/gina.min.css"><script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
    + '<script>' + KICKER + '</script></head><body>'
    + '<button id="warm" data-gina-dialog="details" data-gina-dialog-src="/page/host">warm</button>'
    + '<button id="cold" data-gina-dialog="coldpop" data-gina-dialog-src="/page/host" data-gina-dialog-preload="false">cold</button>'
    + '<button id="json" data-gina-dialog="jsonpop" data-gina-dialog-src="/page/json" data-gina-dialog-preload="false">json</button>'
    + '<button id="bad" data-gina-dialog="badpop" data-gina-dialog-src="/page/bad" data-gina-dialog-preload="false">bad</button>'
    + '<button id="inpage" data-gina-dialog="terms">in-page</button><dialog id="terms"><p>terms</p><button class="gina-popin-close own">close</button></dialog>'
    + '<a class="older" href="/page/host" data-gina-popin-name="older">older</a>'
    // an older trigger is warmed on hover when it carries its URL in `data-gina-popin-url`
    + '<a class="olderwarm" href="/page/host" data-gina-popin-name="olderwarm" data-gina-popin-url="/page/host">older, warmed</a></body></html>';

const HOST = '<div class="host"><p><a class="noid" href="/page/inner">no id</a></p><p><a id="consumer-link" class="withid" href="/page/inner">with id</a></p>'
    + '<p><a id="later" class="later">later</a></p><p><button class="gina-popin-close auto">auto</button></p>'
    + '<p><button id="my-close" class="gina-popin-close own">own</button></p></div>';

const EVENTS = ['open', 'loaded', 'close', 'success', 'error', 'destroy'];
const OLDER = '[data-gina-popin-name="older"]';

async function scene(page, context) {
    const gets = [];
    if (PREFIX) {
        await page.route('**/js/gina.min.js', (r) => r.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: PREFIX }));
    }
    await context.route('**/page/*', (r) => {
        const p = new URL(r.request().url()).pathname;
        gets.push(p);
        if (p === '/page/json') { return r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); }
        if (p === '/page/bad') { return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"no"}' }); }
        return r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: p === '/page/host' ? HOST : '<p class="frag">' + p + '</p>' });
    });
    await page.route('**/popin-events', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE }));
    await page.goto(BASE + '/popin-events');
    await page.waitForFunction(() => window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true, null, { timeout: 15000 });
    const ready = await page.evaluate((EVENTS) => new Promise((resolve) => {
        window.__on = [];
        // registered BEFORE the popins exist; the payload is kept as its kind
        EVENTS.forEach((k) => window.gina.popin.on(k, (e, d) => window.__on.push([k, typeof d === 'string' ? 'body' : d && d.name ? d.name : d && 'ok' in d ? 'json' : d && d.status ? d.status : null])));
        setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], (Popin) => { new Popin({ name: 'older' }).on('ready', () => { new Popin({ name: 'olderwarm' }).on('ready', () => resolve('READY')); }); });
    }), EVENTS);
    expect(ready).toBe('READY');
    return gets;
}
const heard = (page) => page.evaluate(() => window.__on);
const dialog = (page) => page.locator('dialog[open]');
const opened = (page) => expect(dialog(page)).toHaveCount(1);
const closed = (page) => expect(dialog(page)).toHaveCount(0);

test.describe('#B803 gina.popin.on() hears every popin', () => {

    for (const [n, what, trigger, name] of [['01', 'a data-gina-dialog trigger', '#cold', 'coldpop'], ['02', 'an older trigger', OLDER, 'older']]) {
        test(n + ' - ' + what + ': open, loaded, close, destroy, with their payloads', async ({ page, context }) => {
            await scene(page, context);
            await page.click(trigger);
            await opened(page);
            await dialog(page).locator('.auto').click();
            await closed(page);
            await page.evaluate((x) => window.gina.popin.destroy(x), name);
            await expect.poll(() => heard(page)).toHaveLength(4);
            const got = await heard(page);
            expect(got.slice().sort()).toEqual([['close', name], ['destroy', name], ['loaded', 'body'], ['open', name]]);
            expect(got.slice(2)).toEqual([['close', name], ['destroy', name]]);
        });
    }

    test('03 - a JSON answer gives success, a failure gives error', async ({ page, context }) => {
        await scene(page, context);
        await page.click('#json');
        await expect.poll(() => heard(page)).toEqual([['success', 'json']]);
        await page.click('#bad');
        await expect.poll(() => heard(page)).toEqual([['success', 'json'], ['error', 500]]);
    });

    test('04 - an in-page dialog, and a second handler for the same event', async ({ page, context }) => {
        await scene(page, context);
        await page.evaluate(() => window.gina.popin.on('open', () => window.__on.push(['open', 'second'])));
        await page.click('#inpage');
        await opened(page);
        await expect.poll(() => heard(page)).toEqual([['open', 'terms'], ['open', 'second']]);
        await dialog(page).locator('.own').click();
        await closed(page);
        await expect.poll(async () => (await heard(page)).map((x) => x[0])).toEqual(['open', 'open', 'close']);
    });
});

test.describe('#B1201 a preloaded open fires loaded', () => {

    for (const [what, trigger] of [['a data-gina-dialog trigger', '#warm'], ['an older trigger', '.olderwarm']]) {
        test('05 - ' + what + ', three opens: one loaded each, the content there once', async ({ page, context }) => {
            const gets = await scene(page, context);
            for (let i = 1; i <= 3; i++) {
                await page.hover(trigger);
                await expect.poll(() => gets.length, { message: 'the hover must warm the content' }).toBeGreaterThanOrEqual(i);
                await page.click(trigger);
                await opened(page);
                await expect.poll(async () => (await heard(page)).filter((x) => x[0] === 'loaded').length).toBe(i);
                await expect(dialog(page).locator('.host')).toHaveCount(1);
                expect((await heard(page)).filter((x) => x[0] === 'open')).toHaveLength(i);
                await dialog(page).locator('.auto').click();
                await closed(page);
                await page.mouse.move(0, 0);
            }
        });
    }
});

test.describe('#B804 and #B1011 an element with its own id in popin content', () => {

    for (const [what, trigger] of [['a data-gina-dialog trigger', '#warm'], ['an older trigger', OLDER]]) {
        for (const [cls, label] of [['own', ''], ['auto', 'CONTROL: ']]) {
            test('06 - ' + label + what + ', close element ' + (cls === 'own' ? 'with its own id' : 'without an id') + ': closes on each of three opens', async ({ page, context }) => {
                await scene(page, context);
                for (let i = 0; i < 3; i++) {
                    await page.click(trigger);
                    await opened(page);
                    await dialog(page).locator('.' + cls).click();
                    await closed(page);
                }
            });
        }
        for (const [cls, label] of [['withid', ''], ['noid', 'CONTROL: ']]) {
            test('07 - ' + label + what + ', link ' + (cls === 'withid' ? 'with its own id' : 'without an id') + ': loads into the popin, on a second open too', async ({ page, context }) => {
                const gets = await scene(page, context);
                for (let i = 1; i <= 2; i++) {
                    await page.click(trigger);
                    await opened(page);
                    await dialog(page).locator('a.' + cls).click();
                    await expect(dialog(page).locator('.frag')).toHaveText('/page/inner');
                    expect(gets.filter((x) => x === '/page/inner')).toHaveLength(i);
                    await page.evaluate((n) => window.gina.popin.close(n), trigger === '#warm' ? 'details' : 'older');
                    await closed(page);
                }
                expect(new URL(page.url()).pathname, 'the page stayed').toBe('/popin-events');
            });
        }
    }

    test('08 - a link with its own id and no href: its click does nothing, then loads the href it is given', async ({ page, context }) => {
        await scene(page, context);
        await page.click('#warm');
        await opened(page);
        await dialog(page).locator('a.later').click();
        await page.waitForTimeout(400); // an absence needs the time in which the popin would have closed
        await expect(dialog(page).locator('.host')).toHaveCount(1);
        await page.evaluate(() => document.getElementById('later').setAttribute('href', '/page/inner'));
        await dialog(page).locator('a.later').click();
        await expect(dialog(page).locator('.frag')).toHaveText('/page/inner');
    });

    test('09 - CONTROL: a popin\'s own on() still hears its open and its close, each once', async ({ page, context }) => {
        await scene(page, context);
        await page.evaluate(() => { window.__own = []; const $p = window.gina.popin.getPopinByName('older'); $p.on('open', () => window.__own.push('open')); $p.on('close', () => window.__own.push('close')); });
        await page.click(OLDER);
        await opened(page);
        await dialog(page).locator('.auto').click();
        await closed(page);
        expect(await page.evaluate(() => window.__own)).toEqual(['open', 'close']);
    });
});
