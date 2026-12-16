const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { dictionaries, pickLanguage, tr, translatePage, use, ATTRIBUTES } = require('../server/web/i18n.js');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'server', 'web', file), 'utf8');

function textsInCode() {
  return [...read('app.js').matchAll(/\btr\((?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)].map(m => m[1] ?? m[2]);
}

function textsInPage() {
  const body = read('index.html').split('<body>')[1].replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const attributes = ATTRIBUTES.flatMap(a => [...body.matchAll(new RegExp(` ${a}="([^"]+)"`, 'g'))].map(m => m[1]));
  return [...body.replace(/<[^>]*>/g, '\n').split('\n').map(s => s.trim()), ...attributes]
    .filter(s => /[a-z]{2}/i.test(s) && !s.startsWith('http') && !['Aura', 'Remote'].includes(s));
}

for (const [language, texts] of Object.entries(dictionaries)) {
  test(`${language} translates every text, keeps its placeholders and has no leftovers`, () => {
    const used = new Set([...textsInCode(), ...textsInPage(), 'Remote']);
    assert.deepEqual([...used].filter(text => !(text in texts)), []);
    assert.deepEqual(Object.keys(texts).filter(text => !used.has(text)), []);
    const holes = text => (text.match(/\{\w+\}/g) || []).sort();
    for (const [english, translated] of Object.entries(texts)) assert.deepEqual(holes(translated), holes(english), english);
  });
}

test('the first language with a translation wins, and English is one', () => {
  assert.equal(pickLanguage(['it-IT', 'en']), 'it');
  assert.equal(pickLanguage(['en-GB', 'it']), 'en');
  assert.equal(pickLanguage(['xx', 'it']), 'it');
  assert.equal(pickLanguage([undefined]), 'en');
});

test('values are filled in as they are, and unknown text stays English', () => {
  use('it');
  assert.equal(tr('Using {device}', { device: '$& {n}' }), 'In uso: $& {n}');
  assert.equal(tr('Not translated {n}', { n: 2 }), 'Not translated 2');
  use('en');
  assert.equal(tr('Using {device}', { device: 'TV' }), 'Using TV');
});

test('keys inherited from Object.prototype are never used as texts or values', () => {
  assert.equal(pickLanguage(['constructor', 'toString', 'it']), 'it');
  use('it');
  assert.equal(tr('constructor'), 'constructor');
  assert.equal(tr('toString'), 'toString');
  assert.equal(tr('Using {device}', {}), 'In uso: {device}');
  assert.equal(tr('Hi {constructor}'), 'Hi {constructor}');
  use('en');
});

test('attributes inside translate="no" stay as they are', () => {
  const element = (attributes, untranslated) => ({
    attributes,
    closest: selector => (selector === '[translate="no"]' && untranslated ? {} : null),
    hasAttribute: a => a in attributes,
    getAttribute: a => attributes[a],
    setAttribute(a, v) { attributes[a] = v; },
  });
  const kept = element({ title: 'Back' }, true);
  const translated = element({ title: 'Back', 'aria-label': 'Home' }, false);
  const doc = {
    documentElement: {},
    body: {},
    createTreeWalker: () => ({ nextNode: () => false }),
    querySelectorAll: () => [kept, translated],
  };
  use('it');
  translatePage(doc);
  use('en');
  assert.equal(doc.documentElement.lang, 'it');
  assert.deepEqual(kept.attributes, { title: 'Back' });
  assert.deepEqual(translated.attributes, { title: 'Indietro', 'aria-label': 'Home' });
});
