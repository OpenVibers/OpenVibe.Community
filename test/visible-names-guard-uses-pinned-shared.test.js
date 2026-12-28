'use strict';
// The visible-names guard must run the audit from the pinned openvibe-shared release, whatever the
// environment says: a variable naming another folder must not swap in other code (in CI or anywhere).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-name-audit-stub-'));
try {
    fs.writeFileSync(path.join(stub, 'name-display-audit.js'),
        "module.exports = { auditTree: () => [{ file: 'stub', line: 1, expression: 'stub', reason: 'STUB AUDIT LOADED' }] };\n");
    for (const env of [{ OV_SHARED_NAME_AUDIT_ROOT: stub }, { OV_SHARED_NAME_AUDIT_ROOT: stub, CI: 'true' }]) {
        const run = spawnSync(process.execPath, [path.join(__dirname, 'visible-names-use-display-spelling.test.js')],
            { env: { ...process.env, ...env }, encoding: 'utf8' });
        const output = `${run.stdout}\n${run.stderr}`;
        assert.doesNotMatch(output, /STUB AUDIT LOADED/, `guard loaded the audit from ${JSON.stringify(env)}`);
        assert.equal(run.status, 0, output);
        assert.match(run.stdout, /Visible names prefer display spelling/);
    }
} finally {
    fs.rmSync(stub, { recursive: true, force: true });
}
console.log('The visible-names guard uses the pinned Shared audit and ignores a path override');
