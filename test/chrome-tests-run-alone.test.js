'use strict';
// Every test file that starts Chrome runs alone (test/run.js `serial`): side by side they ran out of their 60 s on CI.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { options } = require('./run');

const files = fs.readdirSync(__dirname).filter(file => /\.test\.js$/.test(file));
const chrome = files.filter(file => /\b(?:h|harness)\.launch\(/.test(fs.readFileSync(path.join(__dirname, file), 'utf8')));
assert(chrome.length >= 7, `the Chrome tests are found (${chrome.join(', ')})`);
assert(options.serial instanceof RegExp, 'test/run.js names the files that run alone');
for (const file of chrome) assert(options.serial.test(file), `${file} starts Chrome, so it runs alone`);
for (const file of files.filter(file => !chrome.includes(file))) assert(!options.serial.test(file), `${file} starts no Chrome, so it runs in parallel`);
console.log(`${chrome.length} Chrome test files run one at a time; the other ${files.length - chrome.length} run in parallel`);
