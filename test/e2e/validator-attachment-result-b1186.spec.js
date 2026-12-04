'use strict';

/**
 * Playwright RUNTIME e2e for #B1186 — a form's answer saved as an attachment reaches `success`, whatever its type.
 *
 * The validator's form submit saves an attachment answer as a file. It then tested the answer's type and read the body as
 * JSON or HTML, which throws on a file saved from a blob request: an attachment typed JSON or HTML was saved, then
 * `error.<id>` fired with a 422. Both tests now read the body only when no file was saved, as the link plugin's
 * `handleXhr` does, and the saved file's summary (`status`, `size`, `type`) reaches `success.<id>`.
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a JSON-typed attachment with a filename: saved, then success             (RED pre-fix: saved, then a 422 error)
 *   §02 an HTML-typed attachment with a filename: saved, then success            (RED pre-fix: saved, then a 422 error)
 *   §03 a JSON-typed bare `attachment`: saved, then success                      (RED pre-fix: handled as inline JSON, or saved then a 422)
 *   §04 CONTROL — a CSV attachment with a filename: saved, then success
 *   §05 CONTROL — an inline JSON answer: nothing saved, success with the parsed answer
 *   §06 CONTROL — a 409 JSON answer: nothing saved, error with its status (the error listener is live)
 *
 * Subtract lever: B1186_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL.
 *
 * Run:
 *   npx playwright test test/e2e/validator-attachment-result-b1186.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1186_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1186_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js*', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/**
 * The validator fixture (/autocomplete, form `acform`), its action answering `answer`; one submit. Returns what the page
 * saw: the files saved, and the form's result events as [name, status, size] (size null when the detail has none).
 */
async function formArm(pg, answer) {
    const st = { errors: [], downloads: [], sink: 0 };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('download', (d) => st.downloads.push(d.suggestedFilename()));
    const hits = await maybeServePrefixBundle(pg);
    await pg.route('**/ac-sink', (r) => { st.sink++; return r.fulfill(answer); });
    await pg.goto(BASE + '/autocomplete');
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true
        && window.gina.validator && window.gina.validator.$forms && window.gina.validator.$forms.acform), null, { timeout: 15000 });
    if (process.env.B1186_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    expect(await pg.evaluate(() => {
        const f = document.getElementById('acform');
        if (!f) { return false; }
        window.__b1186 = [];
        const one = (name) => (e) => {
            const d = (e && e.detail) || {};
            window.__b1186.push([name, (typeof d.status !== 'undefined') ? d.status : null, (typeof d.size === 'number') ? d.size : null]);
        };
        f.addEventListener('success.acform', one('success'));
        f.addEventListener('error.acform', one('error'));
        return true;
    }), 'the result listeners are on the form').toBe(true);
    // a Safari user agent keeps an autocomplete="off" field readonly until it is focused (#B996)
    await pg.focus('#ref-input');
    await pg.fill('#ref-input', 'ABC123');
    await pg.waitForTimeout(400);
    await pg.click('#acform-submit');
    await pg.waitForTimeout(1500);
    expect(st.sink, 'the form was sent').toBe(1);
    st.events = await pg.evaluate(() => window.__b1186);
    return st;
}

const answer = (status, type, disposition, body) => ({ status: status,
    headers: Object.assign({ 'content-type': type }, disposition ? { 'content-disposition': disposition } : {}), body: body });

const JSON_BODY = '{"b1186":1}';
const HTML_BODY = '<p id="b1186-page">b1186</p>';
const CSV_BODY  = 'id\n1\n';

test.describe('#B1186 — a form answer saved as an attachment reaches success (real bundle)', () => {

    test('§01 a JSON-typed attachment with a filename: saved, then success (RED pre-fix: saved, then a 422 error)', async ({ page: pg }) => {
        const st = await formArm(pg, answer(200, 'application/json; charset=utf-8', 'attachment; filename="b1186.json"', JSON_BODY));
        expect(st.downloads).toEqual(['b1186.json']);
        expect(st.events, 'success with the saved file\'s summary, no error').toEqual([['success', 200, JSON_BODY.length]]);
        expect(st.errors).toEqual([]);
    });

    test('§02 an HTML-typed attachment with a filename: saved, then success (RED pre-fix: saved, then a 422 error)', async ({ page: pg }) => {
        const st = await formArm(pg, answer(200, 'text/html; charset=utf-8', 'attachment; filename="b1186.html"', HTML_BODY));
        expect(st.downloads).toEqual(['b1186.html']);
        expect(st.events, 'success with the saved file\'s summary, no error').toEqual([['success', 200, HTML_BODY.length]]);
        expect(await pg.evaluate(() => !!document.getElementById('b1186-page')), 'not written into the page').toBe(false);
        expect(st.errors).toEqual([]);
    });

    test('§03 a JSON-typed bare attachment: saved, then success (RED pre-fix: handled as inline JSON, or saved then a 422)', async ({ page: pg }) => {
        const st = await formArm(pg, answer(200, 'application/json; charset=utf-8', 'attachment', JSON_BODY));
        expect(st.downloads.length, 'one file saved').toBe(1);
        expect(st.events, 'success with the saved file\'s summary, no error').toEqual([['success', 200, JSON_BODY.length]]);
        expect(st.errors).toEqual([]);
    });

    test('§04 CONTROL — a CSV attachment with a filename: saved, then success', async ({ page: pg }) => {
        const st = await formArm(pg, answer(200, 'text/csv; charset=utf-8', 'attachment; filename="b1186.csv"', CSV_BODY));
        expect(st.downloads).toEqual(['b1186.csv']);
        expect(st.events).toEqual([['success', 200, CSV_BODY.length]]);
        expect(st.errors).toEqual([]);
    });

    test('§05 CONTROL — an inline JSON answer: nothing saved, success with the parsed answer', async ({ page: pg }) => {
        const st = await formArm(pg, answer(200, 'application/json; charset=utf-8', null, JSON_BODY));
        expect(st.downloads).toEqual([]);
        expect(st.events).toEqual([['success', 200, null]]);
        expect(st.errors).toEqual([]);
    });

    test('§06 CONTROL — a 409 JSON answer: nothing saved, error with its status', async ({ page: pg }) => {
        const st = await formArm(pg, answer(409, 'application/json; charset=utf-8', null, '{"message":"b1186 conflict"}'));
        expect(st.downloads).toEqual([]);
        expect(st.events).toEqual([['error', 409, null]]);
        expect(st.errors).toEqual([]);
    });
});
