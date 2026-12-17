/* Interface language.
 *
 * Per-locale dictionaries live in server/web/i18n/<locale>.json (en.json is the
 * source file for Weblate). The English text is the key: tr('Queued {n} tracks',
 * { n }) returns its translation for the browser's language, falling back to
 * English when a key or locale is missing. The static page is translated once
 * the locale file loads.
 *
 * Plain script in the browser (window.AuraI18n and tr), CommonJS module under Node.
 */
(function (root) {
  const dictionaries = Object.create(null);

  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(__dirname, 'i18n');
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir).sort()) {
        if (!file.endsWith('.json')) continue;
        const code = file.slice(0, -5).toLowerCase();
        dictionaries[code] = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      }
    }
  }

  // Own keys only, so a text like 'constructor' is never read off Object.prototype.
  const own = (object, key) => (object != null && Object.hasOwn(object, key) ? object[key] : undefined);

  // Ordered candidate locale codes before English (stopping as soon as English matches).
  function candidateTags(languages) {
    const out = [];
    const seen = new Set();
    for (const tag of languages || []) {
      const raw = String(tag || '').trim().toLowerCase().replace(/_/g, '-');
      if (!raw) continue;
      const base = raw.split('-')[0];
      if (base === 'en') break;
      for (const code of raw !== base ? [base, raw] : [base]) {
        if (!seen.has(code)) {
          seen.add(code);
          out.push(code);
        }
      }
    }
    return out;
  }

  // The first of the browser's languages already loaded; English needs none.
  function pickLanguage(languages) {
    for (const tag of languages || []) {
      const raw = String(tag || '').trim().toLowerCase().replace(/_/g, '-');
      if (!raw) continue;
      const base = raw.split('-')[0];
      if (base === 'en') return 'en';
      if (Object.hasOwn(dictionaries, raw)) return raw;
      if (Object.hasOwn(dictionaries, base)) return base;
    }
    return 'en';
  }

  const nav = root.navigator || {};
  const browserLanguages = nav.languages?.length ? nav.languages : [nav.language];
  let language = pickLanguage(browserLanguages);

  function tr(text, values = {}) {
    const translated = language === 'en' ? undefined : own(own(dictionaries, language), text);
    return (translated || text)
      .replace(/\{(\w+)\}/g, (hole, name) => (Object.hasOwn(values, name) ? String(values[name]) : hole));
  }

  const ATTRIBUTES = ['title', 'aria-label', 'placeholder'];

  function translatePage(doc) {
    if (!doc || language === 'en') return;
    doc.documentElement.lang = language;
    const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.nodeValue.trim();
      if (text && !node.parentNode.closest('script, [translate="no"]')) node.nodeValue = node.nodeValue.replace(text, () => tr(text));
    }
    doc.querySelectorAll(ATTRIBUTES.map(a => `[${a}]`).join()).forEach(el => {
      if (el.closest('[translate="no"]')) return;
      ATTRIBUTES.forEach(a => {
        if (el.hasAttribute(a)) el.setAttribute(a, tr(el.getAttribute(a)));
      });
    });
  }

  async function loadLanguage(languages, fetchFn = root.fetch) {
    const candidates = candidateTags(languages);
    if (!candidates.length || typeof fetchFn !== 'function') {
      language = 'en';
      return language;
    }
    for (const code of candidates) {
      if (Object.hasOwn(dictionaries, code)) {
        language = code;
        return code;
      }
      try {
        const res = await fetchFn(`i18n/${encodeURIComponent(code)}.json`);
        if (res && res.ok) {
          const data = await res.json();
          if (data && typeof data === 'object' && !Array.isArray(data)) {
            dictionaries[code] = data;
            language = code;
            return code;
          }
        }
      } catch {
        // Missing or unreachable locale file: fall back to the next candidate or English.
      }
    }
    language = 'en';
    return 'en';
  }

  let pending = false;
  let ready = Promise.resolve(language);

  const api = {
    dictionaries,
    candidateTags,
    pickLanguage,
    loadLanguage,
    tr,
    translatePage,
    ATTRIBUTES,
    use: l => { language = l; },
    get pending() { return pending; },
    get ready() { return ready; },
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.AuraI18n = api;
    root.tr = tr;
    if (candidateTags(browserLanguages).length && typeof root.fetch === 'function') {
      pending = true;
      ready = loadLanguage(browserLanguages).then(lang => {
        pending = false;
        if (lang !== 'en' && root.document) translatePage(root.document);
        return lang;
      });
    } else if (language !== 'en' && root.document) {
      translatePage(root.document);
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
