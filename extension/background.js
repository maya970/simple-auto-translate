const ENDPOINT = "https://translate.googleapis.com/translate_a/single";
const MAX_ENCODED_PER_REQUEST = 6000;
const MAX_ITEMS_PER_REQUEST = 50;
const MAX_PARALLEL = 3;
const CACHE_MAX = 5000;

const cache = new Map();
let running = 0;
const waiters = [];
let coolUntil = 0;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender).then(sendResponse, (err) =>
    sendResponse({ ok: false, error: String(err?.message || err), code: err?.code || "ERROR" })
  );
  return true;
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "toggle-translate" && tab?.id != null) {
    chrome.tabs.sendMessage(tab.id, { type: "toggle" }).catch(() => {});
  }
});

async function handle(msg, sender) {
  switch (msg?.type) {
    case "translate":
      return { ok: true, ...(await translateTexts(msg.texts || [], msg.targetLang)) };
    case "detect":
      return { ok: true, lang: await detect(msg.text || "") };
    case "badge":
      if (sender.tab?.id != null) await setBadge(sender.tab.id, !!msg.on);
      return { ok: true };
    default:
      return { ok: false, error: "unknown message" };
  }
}

async function translateTexts(texts, targetLang) {
  const out = new Array(texts.length);
  const pending = [];
  texts.forEach((text, i) => {
    const hit = cache.get(cacheKey(targetLang, text));
    if (hit !== undefined) out[i] = hit;
    else pending.push(i);
  });

  let detectedLang = "";
  for (const batch of makeBatches(pending, texts)) {
    const res = await requestBatch(
      batch.map((i) => texts[i]),
      targetLang
    );
    detectedLang = detectedLang || res.lang;
    batch.forEach((i, j) => {
      out[i] = res.items[j];
      remember(targetLang, texts[i], res.items[j]);
    });
  }
  return { translations: out, detectedLang };
}

async function detect(text) {
  if (!text.trim()) return "";
  const data = await callGoogle(text.slice(0, 500), "en");
  return data?.[2] || "";
}

function makeBatches(indices, texts) {
  const batches = [];
  let current = [];
  let size = 0;
  for (const i of indices) {
    const encoded = encodeURIComponent(texts[i]).length + 3;
    if (
      current.length &&
      (size + encoded > MAX_ENCODED_PER_REQUEST || current.length >= MAX_ITEMS_PER_REQUEST)
    ) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(i);
    size += encoded;
  }
  if (current.length) batches.push(current);
  return batches;
}

// Texts never contain "\n" (the content script collapses whitespace), so a
// newline-joined request can be split back by line.
async function requestBatch(list, targetLang) {
  const data = await callGoogle(list.join("\n"), targetLang);
  const lang = data?.[2] || "";
  const parts = joinSegments(data).split("\n");
  if (parts.length === list.length) {
    return { items: parts.map((p) => p.trim()), lang };
  }
  const items = [];
  for (const text of list) {
    items.push(joinSegments(await callGoogle(text, targetLang)).trim());
  }
  return { items, lang };
}

async function callGoogle(q, targetLang) {
  if (Date.now() < coolUntil) throw codeError("翻译服务暂时限流", "RATE_LIMIT");
  const url =
    `${ENDPOINT}?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang || "zh-CN")}` +
    `&dt=t&q=${encodeURIComponent(q)}`;
  const res = await withSlot(() => fetch(url, { credentials: "omit" }));
  if (res.status === 429) {
    coolUntil = Date.now() + 60_000;
    throw codeError("翻译服务暂时限流", "RATE_LIMIT");
  }
  if (!res.ok) throw codeError(`翻译服务返回 ${res.status}`, "HTTP");
  return res.json();
}

function joinSegments(data) {
  return (data?.[0] || []).map((seg) => (seg && seg[0]) || "").join("");
}

async function withSlot(fn) {
  if (running >= MAX_PARALLEL) await new Promise((resolve) => waiters.push(resolve));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiters.shift()?.();
  }
}

function cacheKey(lang, text) {
  return `${lang}\u0000${text}`;
}

function remember(lang, text, translation) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(cacheKey(lang, text), translation);
}

async function setBadge(tabId, on) {
  await chrome.action.setBadgeText({ tabId, text: on ? "译" : "" });
  if (on) await chrome.action.setBadgeBackgroundColor({ tabId, color: "#1a73e8" });
}

function codeError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}
