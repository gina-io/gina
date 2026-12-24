'use strict';

/**
 * Playwright RUNTIME e2e for #B283 — the opt-in time limit of a `data-gina-link` request.
 *
 * A link request that never ended kept its link busy for good, with no event. The limit, in
 * milliseconds, is `data-gina-link-timeout` on the link, else `new LinkHandler({ timeout })`, else none
 * (the default). At the limit the request stops, `error` fires with
 * `{ status: 408, error: 'Request Timeout' }`, the link's error callback runs and the link is released.
 *
 * Red-first: B283_PREFIX_BUNDLE=<a pre-#B283 gina.min.js> serves those bytes to every arm. 01, 02 and 05
 * then fail (no event ever comes); 03, 04, 06 and 07 pass on both bundles: a link's `0`, the default, an
 * answer in time and a replaced request.
 *
 * The request that never ends goes to the server's /link/hold, which accepts it and never answers: WebKit
 * fires no `timeout` event for a request held by page.route, with or without gina.
 *
 * Run: GINA_E2E_PORT=3283 npx playwright test test/e2e/link-timeout-b283.spec.js
 */
const fs = require('fs');
const { test, expect } = require('@playwright/test');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;
const PREFIX = process.env.B283_PREFIX_BUNDLE ? fs.readFileSync(process.env.B283_PREFIX_BUNDLE) : null;
const LIMIT = 700;
const TIMED_OUT = { status: 408, error: 'Request Timeout' };

const KICKER = '(function(){var t=0;function k(){try{if(window.gina&&window.gina.config'
    + '&&typeof window.onGinaLoaded===\'function\'&&!window.gina.isFrameworkLoaded){'
    + 'window.onGinaLoaded(window.gina);}}catch(e){}if((!window.gina||!window.gina.isFrameworkLoaded)'
    + '&&t++<100){setTimeout(k,50);}}k();}());';

/** A page with a link `#held` (its attributes given) and a link `#other`, both bound by a handler built with `options`. */
async function scene(page, attrs, options) {
    if (PREFIX) {
        await page.route('**/js/gina.min.js', (r) => r.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: PREFIX }));
    }
    // the page comes from the server itself: a routed document may not read a loopback answer (runtime-server.js, /x76-page)
    const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>link limit</title><link rel="icon" href="data:,">'
        + '<script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script><script>' + KICKER + '</script></head><body>'
        + '<a id="held" data-gina-link data-gina-link-event-on-error="onHeldError" ' + attrs + '>Held</a> '
        + '<a id="other" data-gina-link href="/link/sink">Other</a>'
        + '<script>window.__cb=[];window.onHeldError=function(e,d){window.__cb.push(d);};</script></body></html>';
    await page.goto(BASE + '/x76-page?b64=' + Buffer.from(html).toString('base64url'));
    await page.waitForFunction(() => window.gina && window.gina.isFrameworkLoaded === true, null, { timeout: 15000 });
    const bound = await page.evaluate((o) => {
        window.__ev = [];
        var LinkHandler = window.require('gina/link');
        new LinkHandler(o).on('ready', function () {});
        ['success', 'error'].forEach(function (k) {
            document.addEventListener(k + '.' + window.gina.link.id, function (e) {
                window.__ev.push({ kind: k, detail: JSON.parse(JSON.stringify(e.detail || null)), after: Math.round(performance.now() - window.__clickAt) });
            }, true);
        });
        document.addEventListener('click', function () { window.__clickAt = performance.now(); }, true);
        return Object.keys(window.gina.link.$links).length;
    }, options);
    expect(bound, 'both links must be bound').toBe(2);
}

const read = (page) => page.evaluate(() => ({
    events: window.__ev, callback: window.__cb, loading: document.getElementById('held').getAttribute('data-gina-loading')
}));
const firstEvent = (page) => page.waitForFunction(() => window.__ev.length > 0, null, { timeout: 5000 });

async function expectTimedOut(page) {
    await firstEvent(page);
    const s = await read(page);
    expect(s.events.map((e) => [e.kind, e.detail])).toEqual([['error', TIMED_OUT]]);
    expect(s.events[0].after, 'not before the limit').toBeGreaterThanOrEqual(LIMIT - 20);
    expect(s.callback, 'the link\'s own error callback').toEqual([TIMED_OUT]);
    await expect(page.locator('#held'), 'the link is released').toHaveAttribute('data-gina-loading', 'false');
}

test.describe('#B283 the time limit of a link request', () => {

    test('01 - the handler\'s `timeout` stops a request that never answers', async ({ page }) => {
        await scene(page, 'href="/link/hold"', { timeout: LIMIT });
        await page.click('#held');
        await expectTimedOut(page);
    });

    test('02 - `data-gina-link-timeout` does it for one link, without a handler limit, and wins over one', async ({ page }) => {
        await scene(page, 'href="/link/hold" data-gina-link-timeout="' + LIMIT + '"', { timeout: 60000 });
        await page.click('#held');
        await expectTimedOut(page);
    });

    test('03 - a link\'s `0` means no limit for it, whatever the handler says', async ({ page }) => {
        await scene(page, 'href="/link/hold" data-gina-link-timeout="0"', { timeout: LIMIT });
        await page.click('#held');
        await page.waitForTimeout(LIMIT * 2); // an absence needs the time in which the limit would have fired
        expect(await read(page)).toEqual({ events: [], callback: [], loading: 'true' });
    });

    test('04 - CONTROL: without a limit nothing changes, the request is left to run', async ({ page }) => {
        await scene(page, 'href="/link/hold"', {});
        await page.click('#held');
        await page.waitForTimeout(LIMIT * 2);
        expect(await read(page)).toEqual({ events: [], callback: [], loading: 'true' });
    });

    test('05 - the limit covers the download: a file that stops halfway fails, and nothing is saved', async ({ page }) => {
        const saved = [];
        page.on('download', (d) => saved.push(d.suggestedFilename()));
        await scene(page, 'href="/link/stall"', { timeout: LIMIT });
        await page.click('#held');
        await expectTimedOut(page);
        expect(saved).toEqual([]);
    });

    test('06 - CONTROL: an answer in time succeeds, and no error follows at the limit', async ({ page }) => {
        await scene(page, 'href="/link/sink"', { timeout: LIMIT });
        await page.click('#held');
        await firstEvent(page);
        await page.waitForTimeout(LIMIT * 2);
        const s = await read(page);
        expect(s.events.map((e) => e.kind)).toEqual(['success']);
        expect(s.loading).toBe('false');
    });

    test('07 - CONTROL: a request replaced by another click fires nothing at its limit', async ({ page }) => {
        await scene(page, 'href="/link/hold"', { timeout: LIMIT });
        await page.click('#held');
        await page.click('#other');
        await firstEvent(page);
        await page.waitForTimeout(LIMIT * 2);
        const s = await read(page);
        expect(s.events.map((e) => e.kind)).toEqual(['success']);
        expect(s.callback).toEqual([]);
        expect(s.loading).toBe('false');
    });
});
