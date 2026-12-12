'use strict';
// Size budgets for openvibe.community's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the server as
// it runs (a fresh database), measured without a browser. Budgets sit a little above the 2026-09-26
// measurement; raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

const BUDGETS = {
    htmlRawKB: 57, // 57 openvibe-shared v4.405.0 (2026-12-11: measured 56.9, raised by pin-bump from 56); 56 openvibe-shared v4.345.0 (2026-11-28: measured 55.6, raised by pin-bump from 55.5); 55.5 openvibe-shared v4.336.0 (2026-11-21: measured 55.2, raised by pin-bump from 55); 55 openvibe-shared v4.285.0 (2026-11-16: measured 54.9, raised by pin-bump from 54.5); 54.5 openvibe-shared v4.249.0 (2026-11-14: measured 54.4, raised by pin-bump from 54); 54 openvibe-shared v4.248.0 (2026-11-14: measured 53.7, raised by pin-bump from 52.5); 52.5 openvibe-shared v4.227.0 (2026-11-12: measured 52.2, raised by pin-bump from 52); 52 openvibe-shared v4.201.0 (2026-11-11: measured 51.6, raised by pin-bump from 51.5); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 48.2: measured 47.8 with the home's rows carrying their marks (a state icon on each roadmap row, the site's icon on each thing that happened, a mark and an arrow on each question), 2026-11-10; 46.1: measured 44.1 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
                     // 36.4 with the Part of OpenVibe section (Shared 4.13, 2026-10-26); measured 31.7 on 10-22: the home gained the forum's places, the roadmap, Pulse, real counts and six
                     // questions with their FAQPage JSON-LD; was 26 at 22.0
    htmlBrotliKB: 11.5,   // 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 10.5 measured with the rows' marks, 2026-11-10 (the same icons repeat, so brotli takes most of it); 10.1 with openvibe-shared 4.66.0: the mark with depth and motion, ov-fx loaded on request (2026-10-31); 8.6 with the Part of OpenVibe section (Shared 4.13, 2026-10-26); 7.3 on 10-22 (the same shelves); was 6.5 at 5.7
    jsFiles: 7,   // 6: openvibe-shared/shell adds web-runtime.js (raised with the shell, 2026-10-04)
    jsRawKB: 426.5,   // 426.5: measured 426.4 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 408.2 with openvibe-shared 4.77.0: the navbar loads the glyphs when a page first shows an icon (2026-11-01); 408: 408: /shared/ov-glyphs.js in place of Font Awesome (2026-11-01, plan L54 K4; Font Awesome's CSS and font were external, uncounted, and heavier); 339.1 with openvibe-shared 4.66.0: the mark with depth and motion, ov-fx loaded on request (2026-10-31); 338.3 with openvibe-shared 4.64.0: the look travels between sites, the Look panel in the menu (2026-10-31); 337.5 with openvibe-shared 4.59.0: the Pair mark beside the name, set in the brand face (2026-10-31); 335.4 with openvibe-shared 4.53.0: the footer's columns fold on phones (2026-10-30); 332.4 with openvibe-shared 4.52.0: the Dock's loader and its Chats tab (2026-10-30); 329.8 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); 322 with openvibe-shared 4.43.0 (room.css carries the kit tokens, 4.39.1; the kit's 4.39.0 rules); 314 openvibe-shared 4.25.0: the menu's orb beside the brand, both balances on phones, messages, the account sheet on phones and the bar stepping away on phones; 306.5 openvibe-shared 4.22.0: the navbar's magnifier search button and More dropdown (search.js and loading.js load only when used); 300.7 Shared 4.17.0: OpenCoins and Vibes chips (wallet: true) in the navbar; 286.6 openvibe-shared 4.15 footer: the compact footer opens into the whole one, and the pulse line; 276.8 with shared 4.11.0's seasonal navbar; 267.5 with openvibe-shared 4.9.0 (status text twins in every theme, 2026-10-23); 251.3 (was 208.8 before the shell's web-runtime.js)
    jsBrotliKB: 102.5,   // 102.5: measured 102.2 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 100.5: /shared/ov-glyphs.js in place of Font Awesome (2026-11-01, plan L54 K4); 83.1 with openvibe-shared 4.53.0: the footer's columns fold on phones (2026-10-30); 82.3 with openvibe-shared 4.52.0: the Dock's loader and its Chats tab (2026-10-30); 81.7 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); 80.2 with openvibe-shared 4.43.0 (room.css carries the kit tokens, 4.39.1; the kit's 4.39.0 rules); 78.1 openvibe-shared 4.25.0: the menu's orb beside the brand, both balances on phones, messages, the account sheet on phones and the bar stepping away on phones; 74.4 Shared 4.17.0: OpenCoins and Vibes chips (wallet: true) in the navbar; 71.7 openvibe-shared 4.15 footer: the compact footer opens into the whole one, and the pulse line; 69.1 Shared 4.12.0: the light/dark switch, the seasonal mark and the theme pairs; 65.5 with shared 4.11.0's seasonal navbar; 59.9 (was 48.9)
    cssFiles: 5,   // 5 the short home: + kit.css (numbers, lists, chips, the fold) and room.css (cards and rails), the shared kit's look; 3
    cssRawKB: 187.0, // 187.0 disabled buttons read (2026-12-12: measured 187, Community #580); 186.8 the forum Last post wraps to two lines (2026-12-11: measured 186.8, Community #576); 186.5 the forum index's Who's online and Statistics (2026-12-11: measured 186.3, Community #572); 186 openvibe-shared v4.388.0 (2026-12-10: measured 185.7, raised by pin-bump from 185.5); 185.5 board links 44 px wide (2026-12-09: measured 185.1, UI note #433); 185 openvibe-shared v4.386.0 (2026-12-09: measured 184.8, raised by pin-bump from 184); 184 openvibe-shared v4.378.0 (2026-12-09: measured 184, raised by pin-bump from 183.5); 183.5 a forum's Follow and an author's own Delete (2026-12-09: measured 183.5); 182.8 openvibe-shared v4.364.0 (2026-12-05: measured 182.3: the forum layout, quote blocks, composer skins and GIF panel); 180.5 a comment's Undo bar (2026-11-29: measured 180.1, plan §U.2); 180 openvibe-shared v4.350.0 (2026-11-29: measured 179.6, raised by pin-bump from 179.5); 179.5 openvibe-shared v4.345.0 (2026-11-28: measured 179.2, raised by pin-bump from 178.7); 178.7 the forum's Preview switch (2026-11-18: measured 178.7, plan §Y.1 A9); 177.5 openvibe-shared v4.291.0 (2026-11-17: measured 177.5, raised by pin-bump from 170.5); 170.5 openvibe-shared v4.285.0 (2026-11-16: measured 170.2, raised by pin-bump from 169); 169 openvibe-shared v4.284.0 (2026-11-16: measured 168.8, raised by pin-bump from 166.5); 166.5 openvibe-shared v4.269.0 (2026-11-15: measured 166.1, raised by pin-bump from 166); 166 openvibe-shared v4.256.0 (2026-11-14: measured 165.8, raised by pin-bump from 165); 165 (2026-11-14: measured 164.4 with the page head's row and the phone's clamped intro, raised from 164); 164 openvibe-shared v4.249.0 (2026-11-14: measured 163.7, raised by pin-bump from 162); 162 openvibe-shared v4.248.0 (2026-11-14: measured 161.9, raised by pin-bump from 160); 160: measured 159.4 with the thread's tools row and menus (2026-11-14, one Moderate menu, icon buttons); 154.5 openvibe-contracts v0.419.0 (2026-11-12: measured 154.4, raised by pin-bump from 153.5); 153.5 openvibe-shared v4.229.0 (2026-11-12: measured 153.5, raised by pin-bump from 148.5); 148.5: measured 148.0 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 147.5: measured 146.3 with openvibe-shared 4.169.0 (the kit's switch rows and segmented control) and the paste form, 2026-11-09; 144.2: measured 143.7 with openvibe-shared 4.163.0 and the new paste form's styles (39 lines for the code box, the segments and the sticky action bar, 2026-11-09); 142.2: measured 137.2 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssBrotliKB: 34.5, // 34.5 placeholders in the muted colour (2026-12-09: measured 34.1, UI note #441); 34 openvibe-shared v4.364.0 (2026-12-05: measured 33.5); 33.5 openvibe-shared v4.345.0 (2026-11-28: measured 33.1, raised by pin-bump from 33); 33 openvibe-shared v4.291.0 (2026-11-17: measured 32.8, raised by pin-bump from 32); 32 openvibe-shared v4.285.0 (2026-11-16: measured 31.6, raised by pin-bump from 31.5); 31.5 openvibe-shared v4.284.0 (2026-11-16: measured 31.4, raised by pin-bump from 31.2); 31.2: measured 30.6 with openvibe-shared 4.169.0, 2026-11-09; 30.1: measured 28.9 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    externalFiles: 2,   // 1
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test' },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 150 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
