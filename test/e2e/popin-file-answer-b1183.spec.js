'use strict';

/**
 * Playwright RUNTIME e2e for #B1183 — a popin load whose URL answers with a file saves the file; it never writes it.
 *
 * Before the fix the popin wrote every 2xx answer but JSON with `innerHTML`: a file's bytes were parsed as HTML in the
 * page, so an event-handler attribute inside them ran, a `<script src>` inside them was re-created on the open, and the
 * preload cached such an answer the same way. Now only an answer declared as HTML is written, JSON keeps its protocol, an
 * empty answer is applied as before, and any other 2xx answer is saved from the same request (a temporary `<a download>`),
 * the popin left as it was. A warm stops at the headers on a file answer.
 *
 * Arms (« RED pre-fix » fails on the pre-fix bundle; « CONTROL » passes on both):
 *   §01 a link in an open popin, a text/plain attachment holding an `onerror` attribute: saved, not run   (RED pre-fix)
 *   §02 the same link shape, a ZIP whose entry name holds the attribute: saved, not run                  (RED pre-fix)
 *   §03 a legacy trigger whose URL is a PDF attachment holding a `<script src>`: saved, no script, closed (RED pre-fix)
 *   §04 a declarative trigger with its default preload, hovered then clicked: saved, not run, not opened  (RED pre-fix)
 *   §05 a declarative trigger clicked while its warm is in flight (a slow answer): saved, not opened      (RED pre-fix)
 *   §06 an inline text/plain answer holding markup: saved, no element created                            (RED pre-fix)
 *   §07 an inline SVG answer: saved, no SVG element created                                              (RED pre-fix)
 *   §08 an HTML body sent with no Content-Type: saved, not rendered                                      (RED pre-fix)
 *   §09 an HTML page sent as an attachment: saved, not rendered                                          (RED pre-fix)
 *   §10 JSON sent as text/json: saved, not printed into the popin                                        (RED pre-fix)
 *   §11 dev mode: a file answer logs a warning naming its URL                                            (RED pre-fix)
 *   §12 CONTROL — an HTML fragment loads into the popin
 *   §13 CONTROL — an XHTML answer loads into the popin
 *   §14 CONTROL — a JSON answer keeps its protocol: nothing saved, the popin kept
 *   §15 CONTROL — a 204 is applied as before: nothing saved
 *   §16 CONTROL — a `download` link is saved by the browser, with no XHR
 *   §17 CONTROL — a failed load (404): nothing saved, the popin kept
 *
 * Subtract lever: B1183_PREFIX_BUNDLE=<path to a pre-fix gina.min.js> serves that file at the bundle URL.
 *
 * Run:
 *   npx playwright test test/e2e/popin-file-answer-b1183.spec.js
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
const PUSH = 'window.__x=(window.__x||[]);window.__x.push';
const img = (tag) => '<img src="/b1183/px404" onerror="' + PUSH + "('" + tag + "')" + '">';
const HTML = 'text/html; charset=utf-8';

// the content of popin L: one link per arm (no id: popinBind binds each)
const LINKS = { f1: '/b1183/file/notes.txt', f2: '/b1183/file/names.zip', f6: '/b1183/file/plain.txt', f7: '/b1183/file/pic.svg',
    f8: '/b1183/raw/untyped', f9: '/b1183/file/page.html', f10: '/b1183/file/data.json', c12: '/b1183/frag/Lb', c13: '/b1183/raw/xhtml',
    c14: '/b1183/raw/json', c15: '/b1183/raw/204', c17: '/b1183/raw/404' };
const FRAG_LA = '<div data-frag="La"><h2>La</h2><p>'
    + Object.keys(LINKS).map((k) => '<a class="' + k + '" href="' + LINKS[k] + '">' + k + '</a>').join(' ')
    + ' <a class="c16" href="/b1183/file/notes.txt" download>c16</a></p>' + CLOSE + '</div>';
const FRAG_LB = '<div data-frag="Lb"><h2>Lb</h2><p>b</p>' + CLOSE + '</div>';

const FILES = {
    'notes.txt': { type: 'text/plain; charset=utf-8', disp: 'attachment; filename="notes.txt"', body: 'TXTMARK notes ' + img('f1') + '\n' },
    'names.zip': { type: 'application/zip', disp: 'attachment; filename="names.zip"', body: 'PK\u0003\u0004ZIPMARK ' + img('f2') + '.txt\u0000' },
    'doc.pdf': { type: 'application/pdf', disp: 'attachment; filename="doc.pdf"', body: '%PDF-1.4\n(<script src="/b1183/marker.js"></script>)\n%%EOF\n' },
    'doc2.pdf': { type: 'application/pdf', disp: 'attachment; filename="doc2.pdf"', body: '%PDF-1.4\n(' + img('f4') + ')\n%%EOF\n' },
    'slow.pdf': { type: 'application/pdf', disp: 'attachment; filename="slow.pdf"', body: '%PDF-1.4\n(' + img('f5') + ')\n%%EOF\n', delay: 700 },
    'plain.txt': { type: 'text/plain; charset=utf-8', disp: null, body: 'PLAINMARK <b id="b1183-b">bold</b>\n' },
    'pic.svg': { type: 'image/svg+xml', disp: null, body: '<svg id="b1183-svg" xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>' },
    'page.html': { type: HTML, disp: 'attachment; filename="page.html"', body: '<div id="b1183-page" data-frag="page">a page</div>' },
    'data.json': { type: 'text/json', disp: null, body: '{"b1183":"JSONMARK"}' }
};

const BODY = '<div id="blk">'
    + '<button type="button" data-gina-popin-name="L" data-gina-popin-url="/b1183/frag/La" data-gina-dialog-preload="false">Open L</button> '
    + '<button type="button" data-gina-popin-name="M" data-gina-popin-url="/b1183/file/doc.pdf" data-gina-dialog-preload="false">Open M</button> '
    + '<button type="button" data-gina-dialog="D" data-gina-dialog-src="/b1183/file/doc2.pdf">Open D</button> '
    + '<button type="button" data-gina-dialog="E" data-gina-dialog-src="/b1183/file/slow.pdf">Open E</button></div>';
const DOC = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>b1183</title>'
    + '<link rel="icon" href="data:,"><link rel="stylesheet" href="/css/vendor/gina/gina.min.css">'
    + '<script src="/js/gina.onload.js"></script><script src="/js/gina.min.js"></script>'
    + '<script>' + KICKER + '</script></head><body><h1>b1183</h1>' + BODY + '</body></html>';

async function maybeServePrefixBundle(pg) {
    const hits = { n: 0 };
    if (process.env.B1183_PREFIX_BUNDLE) {
        const body = fs.readFileSync(process.env.B1183_PREFIX_BUNDLE);
        await pg.route('**/js/gina.min.js', async (route) => {
            hits.n++;
            await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body });
        });
    }
    return hits;
}

/** The page, every route, and popins L and M registered. Returns the request log and the route hits. */
async function scene(pg) {
    const hits = await maybeServePrefixBundle(pg);
    const log = [];
    await pg.route(/\/b1183(\/.*)?(\?.*)?$/, async (route) => {
        const req = route.request();
        const p = new URL(req.url()).pathname;
        log.push(p + (req.headers()['x-requested-with'] ? ' xhr' : '') + ' ' + req.resourceType());
        if (p === '/b1183') { return route.fulfill({ status: 200, contentType: HTML, body: DOC }); }
        if (p === '/b1183/marker.js') { return route.fulfill({ status: 200, contentType: 'application/javascript', body: PUSH + "('f3');" }); }
        if (p === '/b1183/px404') { return route.fulfill({ status: 404, contentType: 'text/plain', body: 'no' }); }
        if (p === '/b1183/frag/La') { return route.fulfill({ status: 200, contentType: HTML, body: FRAG_LA }); }
        if (p === '/b1183/frag/Lb') { return route.fulfill({ status: 200, contentType: HTML, body: FRAG_LB }); }
        if (p === '/b1183/raw/untyped') { return route.fulfill({ status: 200, headers: {}, body: '<div id="b1183-untyped" data-frag="untyped">untyped html</div>' }); }
        if (p === '/b1183/raw/xhtml') { return route.fulfill({ status: 200, contentType: 'application/xhtml+xml', body: FRAG_LB }); }
        if (p === '/b1183/raw/json') { return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: '{"b1183":"protocol"}' }); }
        if (p === '/b1183/raw/204') { return route.fulfill({ status: 204, headers: {}, body: '' }); }
        if (p === '/b1183/raw/404') { return route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'no such page' }); }
        const m = /^\/b1183\/file\/([A-Za-z0-9._-]+)$/.exec(p);
        if (m && FILES[m[1]]) {
            const f = FILES[m[1]];
            const headers = { 'content-type': f.type };
            if (f.disp) { headers['content-disposition'] = f.disp; }
            if (f.delay) { await new Promise((res) => setTimeout(res, f.delay)); }
            return route.fulfill({ status: 200, headers: headers, body: f.body });
        }
        return route.fulfill({ status: 404, contentType: 'text/plain', body: 'no route' });
    });
    await pg.goto(BASE + '/b1183');
    await pg.waitForFunction(() => !!(window.gina && window.gina.isFrameworkLoaded === true && window.gina.hasPopinHandler === true),
        null, { timeout: 15000 });
    if (process.env.B1183_PREFIX_BUNDLE) { expect(hits.n, 'the pre-fix bundle was served').toBeGreaterThan(0); }
    const reg = await pg.evaluate(() => new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 8000);
        window.require(['gina/popin'], function (P) {
            let ready = 0;
            ['L', 'M'].forEach((n) => { new P({ name: n }).on('ready', () => { if (++ready === 2) { clearTimeout(timer); resolve('READY'); } }); });
        });
    }));
    expect(reg, 'popins L and M register').toBe('READY');
    await pg.waitForTimeout(150);
    return log;
}

function collect(pg) {
    const st = { errors: [], downloads: [], warns: [] };
    pg.on('pageerror', (e) => st.errors.push(String((e && e.message) || e)));
    pg.on('download', (d) => st.downloads.push(d.suggestedFilename()));
    pg.on('console', (m) => { if (m.type() === 'warning') { st.warns.push(m.text()); } });
    return st;
}

const click = (pg, sel) => pg.evaluate((s) => { const e = document.querySelector(s); if (!e) { return false; } e.click(); return true; }, sel);

const read = (pg) => pg.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const f = d ? d.querySelector('[data-frag]') : null;
    return {
        x: (window.__x || []).slice(),
        open: document.querySelectorAll('dialog[open]').length,
        frag: f ? f.getAttribute('data-frag') : null,
        text: d ? (d.textContent || '').replace(/\s+/g, ' ').slice(0, 80) : null,
        b: !!document.getElementById('b1183-b'),
        svg: !!document.getElementById('b1183-svg'),
        untyped: !!document.getElementById('b1183-untyped'),
        page: !!document.getElementById('b1183-page'),
        heads: Array.prototype.filter.call(document.head.querySelectorAll('script[src]'), (s) => /b1183/.test(s.getAttribute('src'))).length
    };
});

/** Opens L on its fragment, clicks the link of class `cls` inside it, waits, and returns the state. */
async function linkArm(pg, cls, wait) {
    expect(await click(pg, '#blk [data-gina-popin-name="L"]'), 'trigger L clicked').toBe(true);
    await pg.waitForSelector('dialog[open] [data-frag="La"]', { timeout: 8000 });
    await pg.waitForTimeout(300);
    expect(await click(pg, 'dialog[open] a.' + cls), 'link ' + cls + ' clicked').toBe(true);
    await pg.waitForTimeout(wait || 1200);
    return read(pg);
}

/** `name` null: one file saved, whatever name the browser gives it (an untyped answer named from its URL). */
function expectSaved(st, s, name) {
    if (name === null) { expect(st.downloads.length, 'one file is saved').toBe(1); }
    else { expect(st.downloads, 'the file is saved').toContain(name); }
    expect(s.x, 'nothing inside the file ran').toEqual([]);
    expect(st.errors).toEqual([]);
}

test.describe('#B1183 — a popin load that answers with a file (real bundle)', () => {

    test('§01 a link in an open popin, a text/plain attachment holding an onerror attribute: saved, not run (RED pre-fix: it runs)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f1');
        expectSaved(st, s, 'notes.txt');
        expect(s.frag, 'the popin keeps its content').toBe('La');
    });

    test('§02 a link, a ZIP whose entry name holds the attribute: saved, not run (RED pre-fix: it runs)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f2');
        expectSaved(st, s, 'names.zip');
        expect(s.frag).toBe('La');
    });

    test('§03 a legacy trigger whose URL is a PDF attachment holding a <script src>: saved, no script, not opened (RED pre-fix: the script runs)', async ({ page: pg }) => {
        const st = collect(pg); const log = await scene(pg);
        expect(await click(pg, '#blk [data-gina-popin-name="M"]'), 'trigger M clicked').toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expectSaved(st, s, 'doc.pdf');
        expect(s.heads, 'no script re-created in head').toBe(0);
        expect(s.open, 'no dialog open').toBe(0);
        expect(log.filter((r) => /marker\.js/.test(r))).toEqual([]);
        expect(await pg.evaluate(() => document.querySelector('#blk [data-gina-popin-name="M"]').hasAttribute('disabled')), 'the trigger is released').toBe(false);
    });

    test('§04 a declarative trigger with its default preload, hovered then clicked: saved, not run, not opened (RED pre-fix: it runs)', async ({ page: pg }) => {
        const st = collect(pg); const log = await scene(pg);
        await pg.hover('#blk [data-gina-dialog="D"]');
        await pg.waitForTimeout(900);
        expect(await click(pg, '#blk [data-gina-dialog="D"]'), 'trigger D clicked').toBe(true);
        await pg.waitForTimeout(1500);
        const s = await read(pg);
        expectSaved(st, s, 'doc2.pdf');
        expect(s.open, 'D is not opened').toBe(0);
        expect(log.filter((r) => /doc2\.pdf xhr/.test(r)).length, 'the warm, then the click\'s own load').toBe(2);
    });

    test('§05 a declarative trigger clicked while its warm is in flight: the click loads it again and saves it (RED pre-fix: written)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await pg.hover('#blk [data-gina-dialog="E"]');
        await pg.waitForTimeout(150);
        expect(await click(pg, '#blk [data-gina-dialog="E"]'), 'trigger E clicked').toBe(true);
        await pg.waitForTimeout(2600);
        const s = await read(pg);
        expectSaved(st, s, 'slow.pdf');
        expect(s.open, 'E is not opened').toBe(0);
    });

    test('§06 an inline text/plain answer holding markup: saved, no element created (RED pre-fix: parsed)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f6');
        expectSaved(st, s, 'plain.txt');
        expect(s.b).toBe(false);
        expect(s.frag).toBe('La');
    });

    test('§07 an inline SVG answer: saved, no SVG element created (RED pre-fix: drawn)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f7');
        expectSaved(st, s, 'pic.svg');
        expect(s.svg).toBe(false);
    });

    test('§08 an HTML body sent with no Content-Type: saved, not rendered (RED pre-fix: rendered)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f8');
        expectSaved(st, s, null);
        expect(s.untyped).toBe(false);
    });

    test('§09 an HTML page sent as an attachment: saved, not rendered (RED pre-fix: rendered)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f9');
        expectSaved(st, s, 'page.html');
        expect(s.page).toBe(false);
    });

    test('§10 JSON sent as text/json: saved, not printed into the popin (RED pre-fix: printed)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'f10');
        expectSaved(st, s, 'data.json');
        expect(s.frag).toBe('La');
    });

    test('§11 dev mode: a file answer logs a warning naming its URL (RED pre-fix: no warning)', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await pg.evaluate(() => { window.gina.config.envIsDev = true; });
        await linkArm(pg, 'f6');
        expect(st.warns.filter((w) => w.indexOf('/b1183/file/plain.txt') > -1 && w.indexOf('download') > -1).length).toBe(1);
    });

    test('§12 CONTROL — an HTML fragment loads into the popin', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'c12');
        expect(s.frag).toBe('Lb');
        expect(st.downloads).toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§13 CONTROL — an XHTML answer loads into the popin', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'c13');
        expect(s.frag).toBe('Lb');
        expect(st.downloads).toEqual([]);
    });

    test('§14 CONTROL — a JSON answer keeps its protocol: nothing saved, nothing written', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'c14');
        expect(st.downloads).toEqual([]);
        expect(s.text === null || s.text.indexOf('protocol') === -1, 'the JSON is not printed').toBe(true);
        expect(st.errors).toEqual([]);
    });

    test('§15 CONTROL — a 204 is applied as before: nothing saved', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        await linkArm(pg, 'c15');
        expect(st.downloads).toEqual([]);
        expect(st.errors).toEqual([]);
    });

    test('§16 CONTROL — a download link is saved by the browser, with no XHR', async ({ page: pg }) => {
        const st = collect(pg); const log = await scene(pg);
        const s = await linkArm(pg, 'c16');
        expect(st.downloads).toContain('notes.txt');
        expect(log.filter((r) => /notes\.txt xhr/.test(r))).toEqual([]);
        expect(s.frag).toBe('La');
    });

    test('§17 CONTROL — a failed load (404): nothing saved, the popin keeps its content', async ({ page: pg }) => {
        const st = collect(pg); await scene(pg);
        const s = await linkArm(pg, 'c17');
        expect(st.downloads).toEqual([]);
        expect(s.frag).toBe('La');
        expect(st.errors).toEqual([]);
    });
});
