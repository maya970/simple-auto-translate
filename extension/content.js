(() => {
  if (window.__simpleAutoTranslateLoaded) return;
  window.__simpleAutoTranslateLoaded = true;
  if (!/html/i.test(document.contentType || "")) return;

  const DEFAULTS = { targetLang: "zh-CN", autoTranslate: true, neverSites: [] };
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT", "OPTION",
    "CODE", "PRE", "KBD", "SAMP", "VAR", "CANVAS", "IFRAME", "OBJECT", "EMBED", "HEAD", "TITLE"
  ]);
  const SKIP_ANCESTORS =
    'script,style,noscript,template,textarea,select,code,pre,kbd,samp,svg,math,' +
    '[translate="no"],.notranslate,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';
  const HAS_LETTER = /\p{L}/u;
  const SAME_SCRIPT = {
    zh: /^[\p{Script=Han}\p{P}\p{S}\p{N}\s]+$/u,
    ja: /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{P}\p{S}\p{N}\s]+$/u,
    ko: /^[\p{Script=Hangul}\p{Script=Han}\p{P}\p{S}\p{N}\s]+$/u
  };
  const MAX_TEXT = 3000;
  const BATCH_CHARS = 3000;
  const BATCH_ITEMS = 60;
  const MAX_IN_FLIGHT = 2;
  // Stop re-translating a node the page keeps rewriting, so we never fight the site.
  const MAX_TRANSLATIONS_PER_NODE = 5;

  const state = { active: false, targetLang: DEFAULTS.targetLang, generation: 0 };
  let records = new WeakMap(); // Text -> { original, translated }
  let translateCount = new WeakMap();
  let pendingByElement = new WeakMap(); // Element -> Set<Text> waiting to become visible
  let queued = new WeakSet();
  const translatedNodes = new Set();
  const queue = [];
  const pendingRoots = new Set();
  let inFlight = 0;
  let failures = 0;
  let flushTimer = 0;
  let scanTimer = 0;
  const builtin = { detector: null, translators: new Map() };

  const visibility = new IntersectionObserver(onVisible, { rootMargin: "600px 0px" });
  const mutations = new MutationObserver(onMutations);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case "getState":
        sendResponse({ active: state.active, translated: countTranslated() });
        return;
      case "toggle":
        if (state.active) restore();
        else start(true);
        sendResponse({ ok: true });
        return;
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes.targetLang && state.active) {
      restore();
      start(true);
    }
  });

  start(false);

  async function start(manual) {
    if (state.active) return;
    let settings;
    try {
      settings = await chrome.storage.sync.get(DEFAULTS);
    } catch {
      return;
    }
    state.targetLang = settings.targetLang || DEFAULTS.targetLang;

    if (!manual) {
      if (!settings.autoTranslate) return;
      if ((settings.neverSites || []).includes(location.hostname)) return;
      const lang = await detectPageLang();
      if (!lang || baseLang(lang) === baseLang(state.targetLang)) return;
    }

    state.active = true;
    state.generation++;
    failures = 0;
    send({ type: "badge", on: true });
    mutations.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true
    });
    pendingRoots.add(document.body || document.documentElement);
    scan();
  }

  function restore() {
    state.active = false;
    mutations.disconnect();
    visibility.disconnect();
    clearTimeout(flushTimer);
    clearTimeout(scanTimer);
    queue.length = 0;
    pendingRoots.clear();

    for (const node of translatedNodes) {
      const rec = records.get(node);
      if (rec && node.isConnected && node.nodeValue === rec.translated) {
        node.nodeValue = rec.original;
      }
    }
    translatedNodes.clear();
    records = new WeakMap();
    translateCount = new WeakMap();
    pendingByElement = new WeakMap();
    queued = new WeakSet();
    send({ type: "badge", on: false });
  }

  async function detectPageLang() {
    const root = document.body;
    if (!root) return "";
    let sample = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.parentElement && !n.parentElement.closest(SKIP_ANCESTORS) && HAS_LETTER.test(n.nodeValue)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP
    });
    while (sample.length < 400 && walker.nextNode()) {
      sample += " " + walker.currentNode.nodeValue.replace(/\s+/g, " ").trim();
    }
    if (sample.trim().length < 20) return "";
    const res = await send({ type: "detect", text: sample });
    if (res?.ok && res.lang) return res.lang;
    return (await builtinDetect(sample)) || document.documentElement.lang || "";
  }

  // Chrome's on-device Translator / LanguageDetector (Chrome 138+), used when
  // the Google endpoint is rate-limited or unreachable.
  async function builtinDetect(text) {
    try {
      if (!("LanguageDetector" in self)) return "";
      builtin.detector ||= await LanguageDetector.create();
      const [top] = await builtin.detector.detect(text);
      return top && top.confidence > 0.5 ? top.detectedLanguage : "";
    } catch {
      return "";
    }
  }

  async function builtinTranslate(texts) {
    if (!("Translator" in self)) return null;
    const lower = state.targetLang.toLowerCase();
    const target = lower === "zh-tw" || lower === "zh-hk" ? "zh-Hant" : baseLang(lower);
    const source = await builtinDetect(texts.join(" ").slice(0, 1000));
    if (!source || baseLang(source) === baseLang(target)) return null;
    const key = `${source}>${target}`;
    try {
      let translator = builtin.translators.get(key);
      if (!translator) {
        const options = { sourceLanguage: source, targetLanguage: target };
        if ((await Translator.availability(options)) === "unavailable") return null;
        translator = await Translator.create(options);
        builtin.translators.set(key, translator);
      }
      const out = [];
      for (const text of texts) out.push(await translator.translate(text));
      return out;
    } catch {
      return null;
    }
  }

  function onMutations(list) {
    if (!state.active) return;
    for (const m of list) {
      if (m.type === "characterData") {
        const rec = records.get(m.target);
        if (rec && m.target.nodeValue === rec.translated) continue;
        pendingRoots.add(m.target);
      } else {
        for (const node of m.addedNodes) pendingRoots.add(node);
      }
    }
    if (pendingRoots.size && !scanTimer) scanTimer = setTimeout(scan, 250);
  }

  function scan() {
    scanTimer = 0;
    if (!state.active) return;
    const roots = [...pendingRoots];
    pendingRoots.clear();
    for (const root of roots) {
      if (!root.isConnected) continue;
      const parent = root.nodeType === Node.ELEMENT_NODE ? root : root.parentElement;
      if (!parent || parent.closest(SKIP_ANCESTORS)) continue;
      if (root.nodeType === Node.TEXT_NODE) {
        if (acceptText(root)) watch(root);
      } else if (root.nodeType === Node.ELEMENT_NODE) {
        collect(root);
      }
    }
  }

  function collect(root) {
    if (isSkippedElement(root)) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          return isSkippedElement(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return acceptText(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    while (walker.nextNode()) watch(walker.currentNode);
  }

  function isSkippedElement(el) {
    if (el.namespaceURI !== HTML_NS) return true;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute("translate") === "no") return true;
    return el.classList.contains("notranslate");
  }

  function acceptText(node) {
    if (!node.parentElement || queued.has(node)) return false;
    const rec = records.get(node);
    if (rec && node.nodeValue === rec.translated) return false;
    if ((translateCount.get(node) || 0) >= MAX_TRANSLATIONS_PER_NODE) return false;
    return shouldTranslate(node.nodeValue);
  }

  function shouldTranslate(text) {
    if (!text) return false;
    const core = text.trim();
    if (!core || core.length > MAX_TEXT || !HAS_LETTER.test(core)) return false;
    const sameScript = SAME_SCRIPT[baseLang(state.targetLang)];
    return !(sameScript && sameScript.test(core));
  }

  // Only text that is on (or near) the screen gets sent for translation.
  function watch(node) {
    const el = node.parentElement;
    let set = pendingByElement.get(el);
    if (!set) {
      set = new Set();
      pendingByElement.set(el, set);
      visibility.observe(el);
    }
    set.add(node);
  }

  function onVisible(entries) {
    if (!state.active) return;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target;
      visibility.unobserve(el);
      const nodes = pendingByElement.get(el);
      pendingByElement.delete(el);
      if (!nodes) continue;
      for (const node of nodes) {
        if (!queued.has(node)) {
          queued.add(node);
          queue.push(node);
        }
      }
    }
    scheduleFlush(30);
  }

  function scheduleFlush(delay) {
    if (!flushTimer && queue.length) flushTimer = setTimeout(flush, delay);
  }

  async function flush() {
    flushTimer = 0;
    if (!state.active || inFlight >= MAX_IN_FLIGHT) return;

    const batch = [];
    let chars = 0;
    while (queue.length && batch.length < BATCH_ITEMS && chars < BATCH_CHARS) {
      const node = queue.shift();
      queued.delete(node);
      if (!node.isConnected) continue;
      const value = node.nodeValue;
      const rec = records.get(node);
      if (rec && value === rec.translated) continue;
      if (!shouldTranslate(value)) continue;
      const m = value.match(/^(\s*)([\s\S]*?)(\s*)$/);
      const core = m[2].replace(/\s+/g, " ");
      batch.push({ node, value, lead: m[1], core, trail: m[3] });
      chars += core.length;
    }
    if (!batch.length) {
      scheduleFlush(0);
      return;
    }

    inFlight++;
    scheduleFlush(0);
    const generation = state.generation;
    let retryDelay = 0;
    try {
      const texts = batch.map((b) => b.core);
      const res = await send({ type: "translate", texts, targetLang: state.targetLang });
      let translations = res?.ok ? res.translations : null;
      if (!translations && res) translations = await builtinTranslate(texts);
      if (!state.active || generation !== state.generation) return;
      if (translations) {
        failures = 0;
        apply(batch, translations);
      } else if (res && ++failures < 3) {
        for (const b of batch) {
          queued.add(b.node);
          queue.push(b.node);
        }
        retryDelay = res.code === "RATE_LIMIT" ? 60_000 : 5_000;
      } else if (!res) {
        restore();
      }
    } finally {
      inFlight--;
      if (state.active) scheduleFlush(retryDelay);
    }
  }

  function apply(batch, translations) {
    batch.forEach((item, i) => {
      const text = translations[i];
      const { node } = item;
      if (!text || !node.isConnected || node.nodeValue !== item.value) return;
      const translated = item.lead + text + item.trail;
      if (translated === item.value) return;
      records.set(node, { original: item.value, translated });
      translateCount.set(node, (translateCount.get(node) || 0) + 1);
      node.nodeValue = translated;
      translatedNodes.add(node);
    });
  }

  function countTranslated() {
    let n = 0;
    for (const node of translatedNodes) {
      if (!node.isConnected) {
        translatedNodes.delete(node);
        continue;
      }
      const rec = records.get(node);
      if (rec && node.nodeValue === rec.translated) n++;
    }
    return n;
  }

  function baseLang(code) {
    return String(code || "").toLowerCase().split("-")[0];
  }

  async function send(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch {
      return null;
    }
  }
})();
