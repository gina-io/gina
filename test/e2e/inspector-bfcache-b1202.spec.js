'use strict';

/**
 * Playwright RUNTIME e2e for #B1202 — the Inspector bar must not keep a dev page out of the browser's
 * back/forward cache.
 *
 * The bar opened `BroadcastChannel('gina-inspector-' + <tab id>)` and never closed it. The next page of the
 * same tab posts on the same channel, and a browser drops a cached page a message reaches.
 *
 *   01  the channel is closed on `pagehide`, and opened again, the page's data published, on a restore; every
 *       engine, with the two events dispatched by hand
 *   02  Chromium: Back restores a page with the bar, as it does one without the bar's channel (the control, read
 *       first; the arm is skipped, and says why, where the browser does not restore that one either)
 *
 * Playwright turns the back/forward cache off; this file turns it on again. A restored page is read from
 * another tab, through `localStorage`.
 *
 * Red-first: run it on a dist whose html/statusbar.html predates #B1202: both arms fail.
 *
 * Run: GINA_E2E_PORT=3285 npx playwright test test/e2e/inspector-bfcache-b1202.spec.js
 */
const { test, expect } = require('@playwright/test');

const BASE = 'http://localhost:' + (process.env.GINA_E2E_PORT || '3179');

test.use({ launchOptions: Object.assign({ ignoreDefaultArgs: ['--disable-back-forward-cache'] },
    process.env.PW_CHROME ? { executablePath: process.env.PW_CHROME } : {}) });

/** Leaves the bar's page for another one with the bar, goes Back, and returns what the first page's pageshow read. */
async function backTo(page, context) {
    await page.addInitScript(() => {
        if (!/first/.test(location.search)) { return; }
        window.addEventListener('pageshow', (e) => {
            const nav = performance.getEntriesByType('navigation')[0];
            localStorage.setItem('shown', JSON.stringify((JSON.parse(localStorage.getItem('shown') || '[]')).concat([{ persisted: e.persisted, why: nav && nav.notRestoredReasons ? JSON.stringify(nav.notRestoredReasons.reasons) : null }])));
        });
    });
    await page.goto(BASE + '/inspector-host?first');
    await page.goto(BASE + '/inspector-host?second');
    await page.waitForTimeout(300); // the second page's post has reached the channel
    const reader = await context.newPage();
    await reader.goto(BASE + '/link/sink');
    await page.evaluate(() => { history.back(); }).catch(() => { /* the page is gone */ });
    await expect.poll(() => reader.evaluate(() => (JSON.parse(localStorage.getItem('shown') || '[]')).length)).toBe(2);
    return reader.evaluate(() => JSON.parse(localStorage.getItem('shown')));
}

test.describe('#B1202 the Inspector bar and the back/forward cache', () => {

    test('01 - the bar leaves its channel with the page, and takes it back with the page\'s data', async ({ page }) => {
        await page.goto(BASE + '/inspector-host');
        const got = await page.evaluate(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const ch = new BroadcastChannel('gina-inspector-' + sessionStorage.getItem('__gina_tab_id'));
            const seen = []; ch.onmessage = (e) => seen.push(e.data.type);
            const ask = async () => { seen.length = 0; ch.postMessage({ type: 'request' }); await wait(250); return seen.slice(); };
            const out = { before: await ask() };
            window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
            out.away = await ask();
            seen.length = 0;
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
            await wait(250);
            out.published = seen.slice();
            out.after = await ask();
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
            out.twice = await ask();
            return out;
        });
        expect(got).toEqual({ before: ['data'], away: [], published: ['data'], after: ['data'], twice: ['data'] });
    });

    test('02 - Back restores a page with the bar, as it does one without the bar\'s channel', async ({ browser, browserName }) => {
        test.skip(browserName !== 'chromium', 'read through Chromium\'s notRestoredReasons');
        // the control comes first: a browser that restores nothing here says nothing about the bar
        const without = await browser.newContext(), bare = await without.newPage();
        await bare.addInitScript(() => { delete window.BroadcastChannel; });
        const control = await backTo(bare, without);
        await without.close();
        test.skip(control[1].persisted !== true, 'this browser did not restore the page without the channel either: ' + control[1].why);
        const context = await browser.newContext(), page = await context.newPage();
        const shown = await backTo(page, context);
        await context.close();
        expect(shown.map((x) => x.persisted), JSON.stringify(shown)).toEqual([false, true]);
    });
});
