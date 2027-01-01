'use strict';
// The repo root tracks none of the local tool files (.claude, .envrc, .gemini, .mcp.json, .pre-commit-config.yaml).
// They came in empty with PR #862: a tracked `.claude` file blocks a developer's `.claude/` settings folder (the branch
// cannot be checked out over it), an empty `.mcp.json` is invalid JSON, an empty pre-commit config makes pre-commit
// fail. The server reads none of them (its only static route is public/); Network and Space track none either.
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const names = ['.claude', '.envrc', '.gemini', '.mcp.json', '.pre-commit-config.yaml'];

let tracked;
try {
    tracked = execFileSync('git', ['ls-files', '--', ...names], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n').filter(Boolean);
} catch {
    // No git here (an unpacked release): a tracked one would still sit at the root as a plain file.
    tracked = names.filter(name => { try { return fs.lstatSync(path.join(root, name)).isFile(); } catch { return false; } });
}
assert.deepStrictEqual(tracked, [], `the repo root tracks no local tool files (${tracked.join(', ')})`);
console.log(`none of ${names.join(', ')} is tracked at the repo root`);
