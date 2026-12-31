#!/usr/bin/env node
/**
 * Runs every test in test/ — the files named *.test.js — each in its own process, and fails
 * if any of them fails. They use in-process mocks of OpenVibe.Live and OpenVibe.Network only;
 * none of them needs the network or a running site.
 *
 *   npm test                 # everything
 *   npm test -- seo proxy    # only files whose name contains one of the words
 *   npm test -- --strict     # a skipped test fails the run too
 *
 * A test that cannot run something here prints `<label>: skipped (<why>)`: that file is listed with
 * ○ and not counted as passed (openvibe-shared/test-runner).
 */
'use strict';
// The files that start Chrome run one at a time, after the others. Three of them at once beside PostgreSQL on a
// four-core runner took 54 s and 60+ s of their 60 s (main c4e0a05, 12-31): Chrome's first page waited 11 s to start.
const serial = /-chrome\.test\.js$|^composer\.test\.js$/;
const options = { dir: __dirname, timeoutMs: 60000, pad: 32, serial };
module.exports = { options };
if (require.main === module) require('openvibe-shared/test-runner').main(options);
