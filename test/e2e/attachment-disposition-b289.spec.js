'use strict';

/**
 * Playwright RUNTIME e2e for #B289 — a link's or a form's answer sent as an attachment is saved, whatever the spelling.
 *
 * The link plugin's answers (`handleXhr`) and the validator's form submits switch an attachment to a blob at the headers
 * and save it. Their test needed a literal `attachment;`: a bare `attachment`, `attachment ;` and another letter case
 * fell through, and the answer was handed over as the page's content. They now share `isAttachmentDisposition`.
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a link, a bare `attachment` (text/csv): saved                                  (RED pre-fix)
 *   §02 a link, `Attachment; filename=…` (another letter case): saved, with its name   (RED pre-fix)
 *   §03 a link, `attachment ; filename=…` (white space before the `;`): saved           (RED pre-fix)
 *   §04 a link, a bare `attachment` sent as text/html: saved, not handed over as HTML  (RED pre-fix)
 *   §05 a form, a bare `attachment` (text/csv): saved                                  (RED pre-fix)
 *   §06 CONTROL — a link, `attachment; filename=…`: saved on both sides
 *   §07 CONTROL — a link, an inline HTML answer: nothing saved
 *   §08 CONTROL — a form, `attachment; filename=…`: saved on both sides
 *
 * Subtract lever: B289_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL.
 *
 * Run:
 *   npx playwright test test/e2e/attachment-disposition-b289.spec.js
 */

const { test, expect } = require('@playwright/test');
const fs = require('fs');

const PORT = process.env.GINA_E2E_PORT || '3179';
const BASE = 'http://localhost:' + PORT;
const CSV = 'id,name\n1,b289\n';

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B289_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B289_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js*', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

function collect(pg) {
    const st = { errors: [], downloads: [], sink: 0 };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('download', (d) => st.downloads.push(d.suggestedFilename()));
    return st;
}

/** The link fixture (/link-shared), its sink answering `answer`; clicks anchor #a1 and waits. */
async function linkArm(pg, st, answer) {
    const hits = await maybeServePrefixBundle(pg);
    await pg.route('**/link/sink*', (r) => { st.sink++; return r.fulfill(answer); });
    await pg.goto(BASE + '/link-shared');
    await pg.waitForFunction(() => window.gina && window.gina.isFrameworkLoaded === true
        && (window.__linkActivated === true || window.__linkActivateError), null, { timeout: 15000 });
    expect(await pg.evaluate(() => window.__linkActivateError || null), 'the link plugin constructs').toBeNull();
    if (process.env.B289_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    expect(await pg.evaluate(() => { const e = document.getElementById('a1'); if (!e) { return false; } e.click(); return true; }), 'link a1 clicked').toBe(true);
    await pg.waitForTimeout(1200);
    expect(st.sink, 'the link loaded its URL by XHR').toBe(1);
}

/** The validator fixture (/autocomplete, form `acform`), its action answering `answer`; one submit. */
async function formArm(pg, st, answer) {
    const hits = await maybeServePrefixBundle(pg);
    await pg.route('**/ac-sink', (r) => { st.sink++; return r.fulfill(answer); });
    await pg.goto(BASE + '/autocomplete');
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true
        && window.gina.validator && window.gina.validator.$forms && window.gina.validator.$forms.acform), null, { timeout: 15000 });
    if (process.env.B289_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    // a Safari user agent keeps an autocomplete="off" field readonly until it is focused (#B996)
    await pg.focus('#ref-input');
    await pg.fill('#ref-input', 'ABC123');
    await pg.waitForTimeout(400);
    await pg.click('#acform-submit');
    await pg.waitForTimeout(1500);
    expect(st.sink, 'the form was sent').toBe(1);
}

const csv = (disposition, type) => ({ status: 200, headers: { 'content-type': type || 'text/csv; charset=utf-8', 'content-disposition': disposition }, body: CSV });

test.describe('#B289 — an attachment in any spelling is saved (real bundle)', () => {

    test('§01 a link, a bare attachment: saved (RED pre-fix: handed over as text)', async ({ page: pg }) => {
        const st = collect(pg);
        await linkArm(pg, st, csv('attachment'));
        expect(st.downloads.length, 'one file saved').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§02 a link, another letter case: saved with its name (RED pre-fix: handed over as text)', async ({ page: pg }) => {
        const st = collect(pg);
        await linkArm(pg, st, csv('Attachment; filename="b289-case.csv"'));
        expect(st.downloads).toEqual(['b289-case.csv']);
        expect(st.errors).toEqual([]);
    });

    test('§03 a link, white space before the semicolon: saved with its name (RED pre-fix: handed over as text)', async ({ page: pg }) => {
        const st = collect(pg);
        await linkArm(pg, st, csv('attachment ; filename="b289-space.csv"'));
        expect(st.downloads).toEqual(['b289-space.csv']);
        expect(st.errors).toEqual([]);
    });

    test('§04 a link, a bare attachment sent as text/html: saved, not handed over as HTML (RED pre-fix: handed over)', async ({ page: pg }) => {
        const st = collect(pg);
        await linkArm(pg, st, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-disposition': 'attachment' },
            body: '<p id="b289-page">a page</p>' });
        expect(st.downloads.length, 'one file saved').toBe(1);
        expect(await pg.evaluate(() => !!document.getElementById('b289-page')), 'not written into the page').toBe(false);
        expect(st.errors).toEqual([]);
    });

    test('§05 a form, a bare attachment: saved (RED pre-fix: handed over as text)', async ({ page: pg }) => {
        const st = collect(pg);
        await formArm(pg, st, csv('attachment'));
        expect(st.downloads.length, 'one file saved').toBe(1);
        expect(st.errors).toEqual([]);
    });

    test('§06 CONTROL — a link, attachment; filename=…: saved on both sides', async ({ page: pg }) => {
        const st = collect(pg);
        await linkArm(pg, st, csv('attachment; filename="b289-ok.csv"'));
        expect(st.downloads).toEqual(['b289-ok.csv']);
        expect(st.errors).toEqual([]);
    });

    test('§07 CONTROL — a link, an inline HTML answer: nothing saved', async ({ page: pg }) => {
        const st = collect(pg);
        await linkArm(pg, st, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<p>inline</p>' });
        expect(st.downloads).toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§08 CONTROL — a form, attachment; filename=…: saved on both sides', async ({ page: pg }) => {
        const st = collect(pg);
        await formArm(pg, st, csv('attachment; filename="b289-form.csv"'));
        expect(st.downloads).toEqual(['b289-form.csv']);
        expect(st.errors).toEqual([]);
    });
});
