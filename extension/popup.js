(async () => {
  const DEFAULTS = { targetLang: "zh-CN", autoTranslate: true, neverSites: [] };
  const $ = (id) => document.getElementById(id);
  const statusEl = $("status");
  const toggleBtn = $("toggle");

  const settings = await chrome.storage.sync.get(DEFAULTS);
  $("target").value = settings.targetLang;
  $("auto").checked = settings.autoTranslate;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = "";
  try {
    const url = new URL(tab?.url || "");
    if (url.protocol === "http:" || url.protocol === "https:") host = url.hostname;
  } catch {
    /* not a web page */
  }

  $("never").disabled = !host;
  $("never").checked = !!host && settings.neverSites.includes(host);
  if (host) $("never-label").textContent = `${host} 不自动翻译`;

  async function getPageState() {
    try {
      return await chrome.tabs.sendMessage(tab.id, { type: "getState" });
    } catch {
      return null;
    }
  }

  // Tabs opened before the extension was installed have no content script yet.
  async function ensureContentScript() {
    let state = await getPageState();
    if (state || !host) return state;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    } catch {
      return null;
    }
    return getPageState();
  }

  async function refresh() {
    const state = await ensureContentScript();
    if (!state) {
      statusEl.textContent = "此页面无法翻译（浏览器内置页面或扩展商店）";
      toggleBtn.disabled = true;
      return;
    }
    toggleBtn.disabled = false;
    toggleBtn.textContent = state.active ? "显示原文" : "翻译本页";
    statusEl.textContent = state.active
      ? `已翻译 ${state.translated} 段文字`
      : "当前显示原文";
  }

  toggleBtn.addEventListener("click", async () => {
    toggleBtn.disabled = true;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "toggle" });
    } catch {
      /* page went away */
    }
    setTimeout(refresh, 600);
  });

  $("target").addEventListener("change", (e) => {
    chrome.storage.sync.set({ targetLang: e.target.value });
  });

  $("auto").addEventListener("change", (e) => {
    chrome.storage.sync.set({ autoTranslate: e.target.checked });
  });

  $("never").addEventListener("change", async (e) => {
    const { neverSites } = await chrome.storage.sync.get(DEFAULTS);
    const next = new Set(neverSites);
    if (e.target.checked) next.add(host);
    else next.delete(host);
    await chrome.storage.sync.set({ neverSites: [...next] });
  });

  refresh();
})();
