'use strict';

// A deterministic, small view of public paste text. No model call or markup rendering.
const visible = (p) => p && p.type === 'paste' && p.visibility === 'public' && !p.locked && !Number(p.burn_after_read) && !p.deleted_at;
const snippet = (s, n) => String(s == null ? '' : s).slice(0, n);

function kindOf(text, language) {
    const lang = String(language || '').toLowerCase();
    if (/^(?:md|markdown)$/.test(lang) || /^\s*#{1,6}\s+/m.test(text)) return 'markdown';
    if (/^(?:csv|tsv|json|jsonl)$/.test(lang) || (/^[^\n,]+,[^\n,]+\n[^\n,]+,[^\n,]+/m.test(text))) return 'table';
    if (/^(?:log|logs)$/.test(lang) || /^(?:\[?\d{4}-\d\d-\d\d|INFO\b|WARN\b|ERROR\b)/m.test(text)) return 'log';
    if (/^(?:js|jsx|ts|tsx|javascript|typescript|python|py|go|rust|java|css|html|sql|bash|sh|yaml|yml|xml|c|cpp|csharp|php|ruby)$/.test(lang)) return 'code';
    if (/^\s*(?:[-*•]|\d+[.)])\s+/m.test(text)) return 'list';
    return 'text';
}

function build(p, bestLines) {
    if (!visible(p)) return null;
    const source = String(p.content || '').replace(/\r\n?/g, '\n');
    const all = source.split('\n');
    const kind = kindOf(source.slice(0, 2000), p.language);
    const heading = all.findIndex((line) => /^\s*#{1,6}\s+\S/.test(line));
    const func = all.findIndex((line) => /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+\w+|def\s+\w+|func\s+\w+|(?:const|let)\s+\w+\s*=\s*(?:async\s*)?\(|class\s+\w+)/.test(line));
    let start = 0;
    if (Array.isArray(bestLines) && Number.isInteger(bestLines[0]) && bestLines[0] >= 1 && bestLines[0] <= all.length) start = bestLines[0] - 1;
    else if (heading >= 0) start = heading;
    else if (func >= 0) start = func;
    else {
        let max = 0;
        for (let i = 0; i < Math.min(all.length, 500); i++) {
            const score = all.slice(i, i + 6).filter((line) => /^[+-](?![+-])/.test(line)).length;
            if (score > max) { max = score; start = i; }
        }
        if (!max) start = Math.max(0, all.findIndex((line) => line.trim()));
    }
    const suggestedEnd = Array.isArray(bestLines) && Number.isInteger(bestLines[1]) && bestLines[1] >= start + 1
        ? Math.min(all.length, bestLines[1]) : all.length;
    const chosen = [];
    let remaining = 390;
    for (const line of all.slice(start, Math.min(start + 6, suggestedEnd))) {
        if (remaining <= 0) break;
        const cut = snippet(line, Math.min(100, remaining));
        chosen.push(cut); remaining -= cut.length;
    }
    if (!chosen.some((line) => line.trim())) chosen.push('Preview');
    const result = { kind, title: snippet(p.title || 'Untitled', 80), lines: chosen, highlight: [start + 1, start + chosen.length], language: snippet(p.language || 'text', 32) };
    while (JSON.stringify(result).length > 600 && result.lines.length) {
        const last = result.lines.length - 1;
        result.lines[last] = result.lines[last].slice(0, -10);
        if (!result.lines[last]) result.lines.pop();
        result.highlight[1] = start + result.lines.length;
    }
    return result;
}

function stored(p) {
    if (!visible(p) || !p.preview_data) return null;
    try { return JSON.parse(p.preview_data); } catch { return null; }
}

// One transaction-sized page per tick. The guarded UPDATE cannot cache a newly hidden paste.
async function backfillBatch(db, limit = 25) {
    const count = Math.max(1, Math.min(50, Math.floor(Number(limit) || 25)));
    const rows = await db.prepare(`SELECT id, type, visibility, locked, burn_after_read, deleted_at, title, content, language, revision
        FROM pastes WHERE preview_data IS NULL AND type = 'paste' AND visibility = 'public'
        AND locked = false AND burn_after_read = 0 AND deleted_at IS NULL AND content IS NOT NULL
        ORDER BY id LIMIT ?`).all(count);
    for (const row of rows) {
        const preview = build(row);
        if (preview) await db.prepare(`UPDATE pastes SET preview_data = ? WHERE id = ? AND preview_data IS NULL
            AND visibility = 'public' AND locked = false AND burn_after_read = 0 AND deleted_at IS NULL
            AND revision = ? AND title = ? AND language IS NOT DISTINCT FROM ?`).run(JSON.stringify(preview), row.id, row.revision, row.title, row.language);
    }
    return rows.length;
}

function start(db, { intervalMs = 30_000, log = console } = {}) {
    let busy = false;
    const run = async () => {
        if (busy) return;
        busy = true;
        try { await backfillBatch(db); } catch (err) { log.warn('[Pastes] preview backfill failed:', err.message); } finally { busy = false; }
    };
    const timer = setInterval(run, Math.max(15_000, intervalMs));
    if (timer.unref) timer.unref();
    setTimeout(run, 1000).unref?.();
    return timer;
}

module.exports = { build, stored, backfillBatch, start, kindOf };
