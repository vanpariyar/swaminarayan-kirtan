/* global FlexSearch */
// FlexSearch data plane. Builds per-language, per-book page + section indexes
// lazily on first use. Supports searching any selected book (or "home" for all
// books) in either plain English (IAST transliteration) or Gujarati script.
// UI lives in search-dialog.js and consumes this via `window.hextraSearch`.

// Render per-book search JSON assets for every language and book section.
// {{ $langScopes := dict }}
// {{ range hugo.Sites }}
//   {{ $lang := .Language.Lang }}
//   {{ $scopes := dict }}
//   {{ range .Home.Sections.ByWeight }}
//     {{ if .Section }}
//       {{ $secFile := printf "%s.%s.search-data.json" $lang .Section }}
//       {{ $secData := resources.Get "json/search-data.json" | resources.ExecuteAsTemplate $secFile . }}
//       {{ if hugo.IsProduction }}
//         {{ $secData = $secData | minify | fingerprint }}
//       {{ end }}
//       {{ $scopes = merge $scopes (dict .Section $secData.RelPermalink) }}
//     {{ end }}
//   {{ end }}
//   {{ $langScopes = merge $langScopes (dict $lang $scopes) }}
// {{ end }}

(function () {
  const currentLang = '{{ .Language.Lang }}';
  const langSearchURLs = JSON.parse('{{ $langScopes | jsonify }}');
  const currentScopesMap = langSearchURLs[currentLang] || {};
  const bookScopes = Object.keys(currentScopesMap);
  const indexCache = new Map();

  function getDefaultScope() {
    const dialog = document.getElementById('hextra-search-dialog');
    const s = dialog && dialog.dataset ? dialog.dataset.defaultScope : '';
    if (s === 'home') return 'home';
    return s && currentScopesMap[s] ? s : 'home';
  }

  /**
   * Determines which language indexes to query based on script present in query
   * so plain-English searches work on every book even on the Gujarati site.
   * @param {string} query
   * @returns {string[]}
   */
  function getQueryLangs(query) {
    const hasLatin = /[A-Za-z]/.test(query);
    const hasIndic = /[\u0A80-\u0AFF\u0900-\u097F]/.test(query);
    const langs = [];
    if (hasLatin && langSearchURLs.en) langs.push('en');
    if (hasIndic && langSearchURLs.gj) langs.push('gj');
    if (!langs.length) langs.push(currentLang);
    return langs;
  }

  /**
   * Normalizes transliterated IAST and plain-English phonetic variants
   * (e.g. shri/śrī, krishna/kṛṣṇa, chintamani/cintāmaṇi, gadhda/gaḍhaḍā,
   * vachnamrut/vacanāmṛt) while preserving Gujarati script (\u0A80-\u0AFF).
   */
  const tokenRegex = new RegExp(
    '[\u{4E00}-\u{9FFF}\u{3040}-\u{309F}\u{30A0}-\u{30FF}\u{AC00}-\u{D7A3}\u{3400}-\u{4DBF}\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B820}-\u{2CEAF}\u{2CEB0}-\u{2EBEF}\u{30000}-\u{3134F}\u{31350}-\u{323AF}\u{2EBF0}-\u{2EE5F}\u{F900}-\u{FAFF}\u{2F800}-\u{2FA1F}]|[0-9A-Za-z\u{0A80}-\u{0AFF}а-яÀ-ſЀ-ӿ؀-ۿঀ-৿Ḁ-ỿ֐-׿]+',
    'mug'
  );

  function encode(str) {
    let s = ('' + str).toLowerCase();
    s = s.replace(/jñ/g, 'gn');
    s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    s = s
      .replace(/sh/g, 's')
      .replace(/chh?/g, 'c')
      .replace(/gy/g, 'gn')
      .replace(/w/g, 'v')
      .replace(/oo/g, 'u')
      .replace(/ee/g, 'i')
      .replace(/aa/g, 'a')
      .replace(/([bcdfghjklmnpqrstvxyz])r[iu]/g, '$1r')
      // Match Gujarati schwa-dropped Latin spellings (krishna/kṛṣṇanā, gadhda/gadhada, bhaktchintamani/bhaktacintāmaṇi, vachnamrut/vacanāmṛt)
      .replace(/[a-z]{5,}/g, (w) => w[0] + w.slice(1).replace(/a/g, ''));
    return s.match(tokenRegex) || [];
  }

  /**
   * Preloads and caches the FlexSearch index for a single (lang, book) scope.
   * Passing "home" resolves immediately so all book indexes load only when queried.
   * @param {string} [scope]
   * @param {string} [lang]
   * @returns {Promise<Object|null>}
   */
  function preloadIndex(scope, lang) {
    const targetLang = lang && langSearchURLs[lang] ? lang : currentLang;
    const urls = langSearchURLs[targetLang] || {};
    const key = scope === 'home'
      ? 'home'
      : (scope && urls[scope] ? scope : getDefaultScope());
    if (key === 'home' || !urls[key]) return Promise.resolve(null);

    const cacheKey = `${targetLang}:${key}`;
    if (indexCache.has(cacheKey)) return indexCache.get(cacheKey);

    const searchDataURL = urls[key];
    const attempt = (async () => {
      const tokenize = '{{- site.Params.search.flexsearch.tokenize | default "forward" -}}';

      const pageIndex = new FlexSearch.Document({
        tokenize,
        encode,
        cache: 100,
        document: {
          id: 'id',
          store: ['title', 'breadcrumbs'],
          index: 'content',
        },
      });

      const sectionIndex = new FlexSearch.Document({
        tokenize,
        encode,
        cache: 100,
        document: {
          id: 'id',
          store: ['title', 'content', 'url', 'display', 'crumb'],
          index: 'content',
          tag: [{
            field: 'pageId',
          }],
        },
      });

      const resp = await fetch(searchDataURL);
      const data = await resp.json();

      let pageId = 0;
      for (const route in data) {
        let pageContent = '';
        ++pageId;
        const urlParts = route.split('/').filter((x) => x !== '' && !x.startsWith('#'));

        let crumb = '';
        const crumbParts = [];
        let searchUrl = '/';
        for (let i = 0; i < urlParts.length; i++) {
          const urlPart = urlParts[i];
          searchUrl += urlPart + '/';

          const crumbData = data[searchUrl];
          if (!crumbData) {
            continue;
          }

          let title = data[searchUrl].title;
          if (title === '_index') {
            title = urlPart.split('-').map((x) => x).join(' ');
          }
          crumbParts.push(title);
          crumb += title;

          if (i < urlParts.length - 1) {
            crumb += ' > ';
          }
        }

        for (const heading in data[route].data) {
          const separator = heading.indexOf('#');
          const hash = separator === -1 ? heading : heading.slice(0, separator);
          const text = separator === -1 ? '' : heading.slice(separator + 1);

          const url = hash ? `${route}#${hash}` : route;
          const title = text || data[route].title;

          const content = data[route].data[heading] || '';
          const paragraphs = content.split('\n').filter(Boolean);

          sectionIndex.add({
            id: url,
            url,
            title,
            crumb,
            pageId: `page_${pageId}`,
            content: title,
            ...(paragraphs[0] && { display: paragraphs[0] }),
          });

          for (let i = 0; i < paragraphs.length; i++) {
            sectionIndex.add({
              id: `${url}_${i}`,
              url,
              title,
              crumb,
              pageId: `page_${pageId}`,
              content: paragraphs[i],
            });
          }

          pageContent += ` ${title} ${content}`;
        }

        pageIndex.add({
          id: pageId,
          title: data[route].title,
          breadcrumbs: crumbParts.slice(0, -1),
          content: pageContent,
        });
      }

      return { pageIndex, sectionIndex };
    })();

    const wrapped = attempt.catch((err) => {
      if (indexCache.get(cacheKey) === wrapped) indexCache.delete(cacheKey);
      throw err;
    });
    indexCache.set(cacheKey, wrapped);
    return wrapped;
  }

  /**
   * Run the FlexSearch query against one book's indexes and return raw groups with score metadata.
   * @param {string} query
   * @param {Object} indexes
   * @returns {Array}
   */
  function queryBookGroups(query, { pageIndex, sectionIndex }) {
    const maxPageResults = parseInt('{{- site.Params.search.flexsearch.maxPageResults | default 25 -}}', 10);
    const maxSectionResults = parseInt('{{- site.Params.search.flexsearch.maxSectionResults | default 10 -}}', 10);
    const rawPageResults = pageIndex.search(query, maxPageResults, { enrich: true, suggest: true });
    const pageResults = (rawPageResults && rawPageResults[0] && rawPageResults[0].result) || [];

    const groups = [];
    for (let i = 0; i < pageResults.length; i++) {
      const result = pageResults[i];
      let titleScore = 0;

      const rawSectionResults = sectionIndex.search(query, {
        enrich: true,
        suggest: true,
        tag: { pageId: `page_${result.id}` },
      });
      const sectionResults = (rawSectionResults && rawSectionResults[0] && rawSectionResults[0].result) || [];
      const occurred = {};
      const group = {
        _page_rk: i,
        _titleScore: 0,
        route: '',
        title: result.doc.title,
        breadcrumbs: result.doc.breadcrumbs || [],
        matches: [],
      };

      const nResults = Math.min(sectionResults.length, maxSectionResults);
      for (let j = 0; j < nResults; j++) {
        const { doc } = sectionResults[j];
        if (doc.display !== undefined) titleScore++;
        const { url, title } = doc;
        const content = doc.display || doc.content;

        if (occurred[url + '@' + content]) continue;
        occurred[url + '@' + content] = true;
        if (!group.route) group.route = url.split('#')[0];
        group.matches.push({
          route: url,
          title,
          content,
        });
      }

      group._titleScore = titleScore;
      if (group.matches.length) groups.push(group);
    }

    return groups.sort((a, b) => {
      if (b._titleScore !== a._titleScore) return b._titleScore - a._titleScore;
      return a._page_rk - b._page_rk;
    });
  }

  function assignOptionIds(groups) {
    let optionId = 0;
    return groups.map((res) => ({
      id: `hextra-search-opt-${optionId++}`,
      route: res.route,
      title: res.title,
      breadcrumbs: res.breadcrumbs,
      matches: res.matches.map((match) => ({
        id: `hextra-search-opt-${optionId++}`,
        route: match.route,
        title: match.title,
        content: match.content,
      })),
    }));
  }

  window.hextraSearch = {
    preload: preloadIndex,
    async search(query, scope) {
      const key = scope || getDefaultScope();
      const targetLangs = getQueryLangs(query);
      const scopesToQuery = key === 'home' ? bookScopes : [key];
      const maxTotal = parseInt('{{- site.Params.search.flexsearch.maxPageResults | default 25 -}}', 10);

      const pairs = [];
      targetLangs.forEach((lang) => {
        scopesToQuery.forEach((s) => {
          pairs.push(preloadIndex(s, lang));
        });
      });

      const loaded = await Promise.all(pairs);
      const combined = [];
      loaded.forEach((indexes) => {
        if (indexes) combined.push(...queryBookGroups(query, indexes));
      });
      combined.sort((a, b) => {
        if (b._titleScore !== a._titleScore) return b._titleScore - a._titleScore;
        return a._page_rk - b._page_rk;
      });
      return assignOptionIds(combined.slice(0, maxTotal));
    },
  };
})();
