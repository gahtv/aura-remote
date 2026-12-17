const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { dictionaries, candidateTags, pickLanguage, loadLanguage, tr, translatePage, use, ATTRIBUTES } = require('../server/web/i18n.js');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'server', 'web', file), 'utf8');

function textsInCode() {
  return ['app.js', 'lyrics.js', 'routing.js'].flatMap(file =>
    [...read(file).matchAll(/\btr\((?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)].map(m => m[1] ?? m[2])
  );
}

function textsInPage() {
  const body = read('index.html').split('<body>')[1].replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const attributes = ATTRIBUTES.flatMap(a => [...body.matchAll(new RegExp(` ${a}="([^"]+)"`, 'g'))].map(m => m[1]));
  return [...body.replace(/<[^>]*>/g, '\n').split('\n').map(s => s.trim()), ...attributes]
    .filter(s => /[a-z]{2}/i.test(s) && !s.startsWith('http') && !['Aura', 'Remote'].includes(s));
}

const usedTexts = () => new Set([...textsInCode(), ...textsInPage(), 'Remote']);
const holes = text => (text.match(/\{\w+\}/g) || []).sort();

test('en.json lists every UI string, has no leftovers, and matches its keys', () => {
  const en = dictionaries.en;
  assert.ok(en, 'server/web/i18n/en.json must exist');
  const used = usedTexts();
  assert.deepEqual([...used].filter(text => !(text in en)), []);
  assert.deepEqual(Object.keys(en).filter(text => !used.has(text)), []);
  for (const [key, value] of Object.entries(en)) assert.equal(value, key);
});

for (const [language, texts] of Object.entries(dictionaries)) {
  if (language === 'en') continue;
  test(`${language}.json has no unknown keys and preserves placeholders`, () => {
    const used = usedTexts();
    assert.deepEqual(Object.keys(texts).filter(text => !used.has(text)), []);
    for (const [english, translated] of Object.entries(texts)) {
      if (translated) assert.deepEqual(holes(translated), holes(english), english);
    }
  });
}

test('it.json translates every current UI string', () => {
  const used = usedTexts();
  assert.deepEqual([...used].filter(text => !dictionaries.it[text]), []);
});

test('the first language with a translation wins, and English is one', () => {
  assert.equal(pickLanguage(['it-IT', 'en']), 'it');
  assert.equal(pickLanguage(['en-GB', 'it']), 'en');
  assert.equal(pickLanguage(['xx', 'it']), 'it');
  assert.equal(pickLanguage([undefined]), 'en');
  assert.deepEqual(candidateTags(['en-US', 'it-IT']), []);
  assert.deepEqual(candidateTags(['it-IT', 'fr', 'en']), ['it', 'it-it', 'fr']);
});

test('values are filled in as they are, and missing or empty translations fall back to English', () => {
  use('it');
  assert.equal(tr('Using {device}', { device: '$& {n}' }), 'In uso: $& {n}');
  assert.equal(tr('Not translated {n}', { n: 2 }), 'Not translated 2');
  dictionaries.partial = { 'Mirror': '', 'Play': 'Spielen' };
  use('partial');
  assert.equal(tr('Mirror'), 'Mirror');
  assert.equal(tr('Play'), 'Spielen');
  assert.equal(tr('Cancel'), 'Cancel');
  delete dictionaries.partial;
  use('en');
  assert.equal(tr('Using {device}', { device: 'TV' }), 'Using TV');
});

test('loadLanguage fetches per-locale JSON and falls back to English when unavailable', async () => {
  const requested = [];
  const fetchMock = async url => {
    requested.push(url);
    if (url === 'i18n/de.json') return { ok: true, json: async () => ({ 'Sign in': 'Anmelden' }) };
    return { ok: false, status: 404 };
  };
  assert.equal(await loadLanguage(['xx-YY', 'de-DE', 'en'], fetchMock), 'de');
  assert.deepEqual(requested, ['i18n/xx.json', 'i18n/xx-yy.json', 'i18n/de.json']);
  assert.equal(tr('Sign in'), 'Anmelden');
  assert.equal(tr('Cancel'), 'Cancel');
  delete dictionaries.de;

  requested.length = 0;
  assert.equal(await loadLanguage(['en-GB', 'de'], fetchMock), 'en');
  assert.deepEqual(requested, []);

  assert.equal(await loadLanguage(['zz'], async () => { throw new Error('offline'); }), 'en');
  use('en');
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
