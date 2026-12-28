'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
// Always the pinned release's audit: no environment variable may swap in code from another folder.
const { auditTree } = require('openvibe-shared/name-display-audit');
const failures = auditTree(path.resolve(__dirname, '..'), { exceptions: require('./name-display-exceptions.json') });
assert.deepEqual(failures, [], failures.map(f => `${f.file}:${f.line}: ${f.expression} — ${f.reason}`).join('\n'));
console.log('Visible names prefer display spelling; all intentional handle exceptions still apply');
