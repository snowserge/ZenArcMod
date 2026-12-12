// ==UserScript==
// @name           ZenArcMod
// @version        2.6.2
// @description    Keep pinned tabs; unload to Zen's native empty screen.
// @include        chrome://browser/content/browser.xhtml
// ==/UserScript==
// MIT License. See LICENSE.txt. Loaded per browser window by Sine.
(() => {
  "use strict";
  const win = window;
  const S = Services;
  const VERSION = "2.6.2";
  const TAG = "[ZenArcMod]";
  if (win.location?.href !== "chrome://browser/content/browser.xhtml") return;
  if (win.__zenSafeClose) {
    Components.utils.reportError(TAG + " Another copy is active. Remove the old AutoConfig mod and restart.");
    return;
  }
  let disposed = false, quitting = false, installed = false;
  let lastError = "", cancelLanding = null;
  const PREFIX = "zen-safe-close.";
  const DEFAULTS = {"ublockSync":false,"ublockSyncResolution":"pause","enabled":true,"protectPinned":true,"emptyScreen":true,"neutralFocus":true,"preserveScroll":true,"hideClose":true,"hideUnload":false,"visuals":true,"includeFolders":true,"inactive":"unloaded","effect":"sepia","opacity":"1","strength":"1","saturation":"0.6","gestures":true,"newGesture":"D","closeGesture":"DR","gestureDistance":"24","settleTime":"200","menuDelay":"500","visualScope":"pinned","density":"roomy","showLoadedInFolders":false,"rememberLoadedTabs":false,"collapseSleepingFoldersAtStartup":true,"trail":true,"trailColor":"#168f85","trailWidth":"12","manageSyncIntervals":true,"syncActiveInterval":"120","syncIdleInterval":"600","syncImmediateInterval":"90","folderPopup":false};
  let config = {}, configRevision = 0, configErrors = [];
  let onConfigChanged = () => {};
  function readConfig() {
    const next = {};
    for (const [key, value] of Object.entries(DEFAULTS)) {
      try {
        next[key] = typeof value === "boolean"
          ? S.prefs.getBoolPref(PREFIX + key, value)
          : S.prefs.getStringPref(PREFIX + key, value);
      } catch (_) { next[key] = value; }
    }
    function number(key, min, max) {
      const raw = String(next[key]).trim().replace(",", ".");
      const n = raw === "" ? NaN : Number(raw);
      next[key] = Math.min(max, Math.max(min,
        Number.isFinite(n) ? n : Number(DEFAULTS[key])));
    }
    number("opacity", 0.1, 1);
    number("strength", 0, 1);
    number("saturation", 0, 2);
    number("gestureDistance", 8, 200);
    number("trailWidth", 2, 24);
    if (!/^#[0-9a-f]{6}$/i.test(next.trailColor)) next.trailColor = DEFAULTS.trailColor;
    number("settleTime", 0, 1000);
    number("menuDelay", 0, 1500);
    for (const key of ["syncActiveInterval", "syncIdleInterval", "syncImmediateInterval"]) {
      number(key, 60, 86400);
      next[key] = Math.round(next[key]);
    }
    if (!["roomy", "cosy", "compact"].includes(next.density)) next.density = "roomy";
    if (!["unloaded", "unselected"].includes(next.inactive)) next.inactive = "unloaded";
    if (!["pinned", "all"].includes(next.visualScope)) next.visualScope = "pinned";
    if (!["sepia", "grayscale", "none"].includes(next.effect)) next.effect = "sepia";
    const directions = { "↑": "U", "↓": "D", "←": "L", "→": "R" };
    const normalize = value => String(value).toUpperCase()
      .replace(/[↑↓←→]/g, ch => directions[ch])
      .replace(/[\s,>\-]/g, "").replace(/(.)\1+/g, "$1");
    next.newGesture = normalize(next.newGesture);
    next.closeGesture = normalize(next.closeGesture);
    configErrors = [];
    if (![next.newGesture, next.closeGesture].every(value => /^[UDLR]{0,12}$/.test(value))) {
      configErrors.push("Gesture: use only U, D, L, R or arrow symbols (up to 12 directions).");
    }
    if (next.newGesture && next.newGesture === next.closeGesture) {
      configErrors.push("New tab and close tab gestures must be different.");
    }
    next.gesturesValid = configErrors.length === 0;
    config = Object.freeze(next);
    configRevision++;
  }
  try {
    const branch = S.prefs.getDefaultBranch("");
    for (const [key, value] of Object.entries(DEFAULTS)) {
      if (typeof value === "boolean") branch.setBoolPref(PREFIX + key, value);
      else branch.setStringPref(PREFIX + key, value);
    }
  } catch (_) {}
  readConfig();
  const prefObserver = { observe() { if (!disposed) { readConfig(); onConfigChanged(); } } };
  S.prefs.addObserver(PREFIX, prefObserver);
  const pending = new Set(), originals = [];
  const enabled = () => !disposed && !quitting &&
    config.enabled;
  function warn(error) {
    lastError = String(error);
    try { Components.utils.reportError(TAG + " " + lastError); } catch (_) {}
    try {
      const box = win.gBrowser.getNotificationBox(win.gBrowser.selectedBrowser);
      const notification = box.appendNotification("zen-safe-close-warning", {
        label: "ZenArcMod: pinned tab kept. " + lastError,
        priority: box.PRIORITY_WARNING_MEDIUM
      }, []);
      notification?.catch?.(() => {});
    } catch (_) {}
  }
  const belongs = tab => tab?.isConnected && tab.ownerDocument?.defaultView === win;
  const protect = tab => enabled() && config.protectPinned && belongs(tab) && tab.pinned;
  const complex = tab => tab.splitView || tab.splitview ||
    tab.group?.hasAttribute("split-view-group") || tab.hasAttribute("glance-id") ||
    tab.hasAttribute("zen-glance-tab");
  function wrap(object, name, factory) {
    if (typeof object?.[name] !== "function") throw new Error(name + " unavailable");
    const original = object[name], replacement = factory(original);
    object[name] = replacement;
    if (object[name] !== replacement) throw new Error("Cannot wrap " + name);
    originals.push([object, name, original, replacement]);
  }
  function captureScroll() {
    const ws = win.gZenWorkspaces, arrow = win.gBrowser.tabContainer?.arrowScrollbox;
    const nodes = new Set();
    for (const box of [ws?.activeScrollbox, arrow]) {
      if (!box) continue;
      for (const node of [box, box.scrollbox, box._scrollbox,
        box.shadowRoot?.querySelector?.("scrollbox")]) {
        if (node && Number.isFinite(node.scrollTop) && Number.isFinite(node.scrollLeft)) nodes.add(node);
      }
    }
    return [...nodes].map(node => ({ node, top: node.scrollTop, left: node.scrollLeft }));
  }
  function chooseEmptyScreen() {
    const gb = win.gBrowser, ws = win.gZenWorkspaces, empty = ws?._emptyTab;
    // Deliberately never call selectEmptyTab(): its fallback creates an ordinary tab.
    if (!S.prefs.getBoolPref("zen.urlbar.replace-newtab", true) ||
        win.gZenVerticalTabsManager?._canReplaceNewTab === false) {
      throw new Error("Enable zen.urlbar.replace-newtab and restart Zen");
    }
    if (!belongs(empty) || empty.pinned || empty.closing || empty.group ||
        !empty.hasAttribute("zen-empty-tab") ||
        empty.linkedBrowser?.currentURI?.spec !== "about:blank") {
      throw new Error("Native Zen empty screen unavailable; no extra tab was created");
    }
    if (config.neutralFocus && typeof S.focus?.clearFocus !== "function") throw new Error("clearFocus unavailable");
    cancelLanding?.();
    const workspace = ws.activeWorkspace, snapshot = config.preserveScroll ? captureScroll() : [];
    let cancelled = false, frame = null, timer = null;
    const intentEvents = ["keydown", "pointerdown", "mousedown", "wheel", "touchstart"];
    const valid = () => !cancelled && enabled() && !win.closed &&
      gb.selectedTab === empty && ws.activeWorkspace === workspace;
    function restoreScroll() {
      for (const {node, top, left} of snapshot) {
        if (node.isConnected === false) continue;
        if (typeof node.scrollTo === "function") node.scrollTo({ top, left, behavior: "instant" });
        else { node.scrollTop = top; node.scrollLeft = left; }
      }
    }
    function settle() {
      if (!valid()) { cancel(); return; }
      try { if (config.neutralFocus) S.focus.clearFocus(win); restoreScroll(); } catch (error) { warn(error); }
    }
    function focusIn(event) {
      if (!valid()) return;
      // Suppress only native URL-bar focus restoration, not arbitrary controls.
      if (config.neutralFocus && (event.target === win.gURLBar?.inputField ||
          win.gURLBar?.contains?.(event.target))) settle();
    }
    function switched() {
      if (valid()) settle(); else cancel();
    }
    function cancel() {
      if (cancelled) return;
      cancelled = true;
      if (frame !== null) win.cancelAnimationFrame(frame);
      if (timer !== null) win.clearTimeout(timer);
      for (const type of intentEvents) win.removeEventListener(type, cancel, true);
      win.removeEventListener("focusin", focusIn, true);
      win.removeEventListener("TabSwitchDone", switched, true);
      if (cancelLanding === cancel) cancelLanding = null;
    }
    cancelLanding = cancel;
    for (const type of intentEvents) win.addEventListener(type, cancel, true);
    win.addEventListener("focusin", focusIn, true);
    win.addEventListener("TabSwitchDone", switched, true);
    try {
      gb.selectedTab = empty;
      if (gb.selectedTab !== empty) throw new Error("Zen refused to select its native empty screen");
      settle();
      if (config.settleTime === 0) { cancel(); return empty; }
      frame = win.requestAnimationFrame(() => {
        settle();
        if (!cancelled) frame = win.requestAnimationFrame(settle);
      });
      // Short, cancellable settling window for asynchronous native focus/scroll.
      // Real user input cancels it before Ctrl+L, clicks or wheel actions run.
      timer = win.setTimeout(cancel, config.settleTime);
      return empty;
    } catch (error) {
      cancel(); throw error;
    }
  }
  function chooseLanding(tabs) {
    const gb = win.gBrowser;
    if (!config.emptyScreen) {
      if (!tabs.includes(gb.selectedTab)) return;
      const other = Array.from(gb.visibleTabs || gb.tabs).find(tab =>
        belongs(tab) && !tabs.includes(tab) &&
        tab !== win.gZenWorkspaces?._emptyTab &&
        !tab.hidden && !tab.closing && !tab.hasAttribute("pending"));
      if (other) { gb.selectedTab = other; return; }
    }
    chooseEmptyScreen();
  }
  function handle(tabs) {
    const gb = win.gBrowser;
    const targets = [...new Set(tabs)].filter(tab => protect(tab) && !pending.has(tab));
    if (!targets.length) return Promise.resolve();
    const supported = targets.filter(tab => !complex(tab));
    if (supported.length !== targets.length) warn("Split View / Glance: automatic unload unsupported");
    if (!supported.length) return Promise.resolve();
    for (const tab of supported) pending.add(tab);
    const epoch = configRevision;
    try { chooseLanding(supported); }
    catch (error) {
      supported.forEach(tab => pending.delete(tab));
      warn(error); return Promise.resolve();
    }
    return (async () => {
      try {
        const unload = supported.filter(tab => protect(tab) && !tab.hasAttribute("pending"));
        if (!unload.length) return;
        for (const name of ["runBeforeUnloadForTabs", "prepareDiscardBrowser", "discardBrowser"]) {
          if (typeof gb[name] !== "function") throw new Error(name + " unavailable");
        }
        if (await gb.runBeforeUnloadForTabs(unload)) throw new Error("Unload cancelled by the page or user");
        if (epoch !== configRevision || !enabled()) return;
        await Promise.all(unload.filter(tab => protect(tab) && tab !== gb.selectedTab)
          .map(tab => gb.prepareDiscardBrowser(tab)));
        if (epoch !== configRevision || !enabled()) return;
        const objectSignature = /^[^(]*\(\s*[^,]+,\s*\{/.test(
          Function.prototype.toString.call(gb.discardBrowser));
        for (const tab of unload) {
          // Recheck after async work; never steal a user's newer selection.
          if (!protect(tab) || tab.closing || tab === gb.selectedTab || tab.hasAttribute("pending")) continue;
          const ok = gb.discardBrowser(tab, objectSignature
            ? { forceDiscard: true, renderDiscarded: true } : true);
          if (!ok || !tab.hasAttribute("pending")) throw new Error("Zen refused to discard; pinned tab kept");
        }
      } catch (error) { if (!disposed) warn(error); }
      finally { supported.forEach(tab => pending.delete(tab)); }
    })();
  }
  function command(event) {
    const gb = win.gBrowser, tab = gb?.selectedTab;
    if (event.target?.id !== "cmd_close" || !enabled()) return;
    if (tab === win.gZenWorkspaces?._emptyTab) {
      // Closing an empty view should not jump to another tab or close the window.
      event.preventDefault(); event.stopImmediatePropagation(); return;
    }
    if (!protect(tab)) return;
    const tabs = tab.multiselected ? Array.from(gb.selectedTabs) : [tab];
    const pins = tabs.filter(protect), ordinary = tabs.filter(item => !protect(item));
    event.preventDefault(); event.stopImmediatePropagation();
    handle(pins);
    if (ordinary.length) gb.removeTabs(ordinary);
  }
  const startObserver = { observe(subject) { if (subject === win) install(); } };
  const quitObserver = { observe() { quitting = true; cancelLanding?.(); } };
  let watchingStartup = false, watchingQuit = false;
  function destroy() {
    if (disposed) return;
    disposed = true;
    S.prefs.removeObserver(PREFIX, prefObserver);
    cancelLanding?.();
    if (watchingStartup) S.obs.removeObserver(startObserver, "browser-delayed-startup-finished");
    if (watchingQuit) S.obs.removeObserver(quitObserver, "quit-application-granted");
    win.removeEventListener("command", command, true);
    win.removeEventListener("unload", destroy);
    for (const [object, name, original, replacement] of originals.reverse()) {
      if (object[name] === replacement) object[name] = original;
    }
    if (win.__zenSafeClose === api) delete win.__zenSafeClose;
  }
  // Share ownership through live browser windows on every OS. Keep the bag on
  // the window across Sine hot reloads; surviving windows retain the same bag
  // when the first window closes. Never depend on macOS's hidden DOM window.
  let sharedHost = win.__zenSafeCloseSharedHost;
  if (!sharedHost) {
    for (const other of S.wm?.getEnumerator("navigator:browser") || []) {
      if (other.__zenSafeCloseSharedHost) { sharedHost = other.__zenSafeCloseSharedHost; break; }
    }
    win.__zenSafeCloseSharedHost = sharedHost ||= {};
  }
  const api = {
    sharedHost,
    version: VERSION, closePinned: handle, uninstall: destroy,
    get config() { return config; },
    setConfig(values) {
      for (const [key, value] of Object.entries(values)) {
        if (!Object.hasOwn(DEFAULTS, key)) throw new Error("Unknown setting: " + key);
        if (typeof DEFAULTS[key] === "boolean" && typeof value !== "boolean") {
          throw new Error("Boolean required: " + key);
        }
        if (typeof DEFAULTS[key] !== "boolean" &&
            typeof value !== "string" && typeof value !== "number") {
          throw new Error("Text or number required: " + key);
        }
      }
      for (const [key, value] of Object.entries(values)) {
        if (typeof DEFAULTS[key] === "boolean") S.prefs.setBoolPref(PREFIX + key, value);
        else S.prefs.setStringPref(PREFIX + key, String(value));
      }
    },
    get status() {
      return { version: VERSION, installed, enabled: enabled(), pending: pending.size,
        nativeEmptyAvailable: belongs(win.gZenWorkspaces?._emptyTab),
        configErrors: [...configErrors], configRevision,
        lastError, hooks: originals.map(item => item[1]),
        folderLayout: win.__zenSafeCloseLoadedFolders?.status, sessionMemory: win.__zenSafeCloseSessionMemory?.status,
        startupFolders: win.__zenSafeCloseStartupFolderRule?.status,
        browserSettings: win.__zenSafeCloseBrowserSettings?.status,
        ublockSync: win.__zenSafeCloseUBlockSync?.status,
        nativeSync: win.__zenSafeCloseNativeSync?.status };
    }
  };
  function install() {
    if (disposed || installed || win.closed) return;
    if (watchingStartup) {
      S.obs.removeObserver(startObserver, "browser-delayed-startup-finished");
      watchingStartup = false;
    }
    try {
      const gb = win.gBrowser, manager = win.gZenPinnedTabManager;
      if (!gb || !manager) throw new Error("Zen browser API unavailable");
      wrap(gb, "removeTab", original => function(tab, ...args) {
        if (win.__zenSafeCloseNativeSync?.allows(tab)) return original.call(this, tab, ...args);
        if (enabled() && tab === win.gZenWorkspaces?._emptyTab) return undefined;
        if (protect(tab) && !args[0]?.adoptedBy) { handle([tab]); return undefined; }
        return original.call(this, tab, ...args);
      });
      wrap(gb, "removeTabs", original => function(tabs, ...args) {
        const all = Array.from(tabs);
        if (!enabled()) return original.call(this, tabs, ...args);
        const protectedHere = tab => protect(tab) && !win.__zenSafeCloseNativeSync?.allows(tab);
        const pins = all.filter(protectedHere);
        const ordinary = all.filter(tab => !protectedHere(tab) && tab !== win.gZenWorkspaces?._emptyTab);
        if (!pins.length && ordinary.length === all.length) return original.call(this, tabs, ...args);
        if (pins.length) handle(pins);
        if (ordinary.length) return original.call(this, ordinary, ...args);
        return undefined;
      });
      wrap(manager, "onCloseTabShortcut", original => function(...args) {
        const [event, tab = gb.selectedTab] = args;
        const all = Array.isArray(tab) ? tab : [tab], pins = all.filter(protect);
        if (!pins.length) return original.apply(this, args);
        event?.preventDefault?.(); event?.stopImmediatePropagation?.();
        return handle(pins);
      });
      win.addEventListener("command", command, true);
      S.obs.addObserver(quitObserver, "quit-application-granted");
      watchingQuit = true;
      installed = true;
      win.dispatchEvent(new win.CustomEvent("ZenSafeCloseConfigChanged"));
    } catch (error) { warn(error); destroy(); }
  }
  onConfigChanged = () => {
    cancelLanding?.();
    win.dispatchEvent(new win.CustomEvent("ZenSafeCloseConfigChanged"));
  };
  win.__zenSafeClose = api;
  win.addEventListener("unload", destroy, { once: true });
  // Sine invokes this callback on disable, remove and hot reload.
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(destroy);
  if (win.gBrowserInit?.delayedStartupFinished) install();
  else {
    S.obs.addObserver(startObserver, "browser-delayed-startup-finished");
    watchingStartup = true;
  }
})();

(() => {
  "use strict";
  const win = window;
  const api = win.__zenSafeClose;
  if (!api) return;
  win.__zenSafeCloseVisuals?.destroy();
  const ATTR = "data-zsc-unloaded";
  const style = document.createElementNS("http://www.w3.org/1999/xhtml", "style");
  style.id = "zen-safe-close-visuals";
  function render() {
    const c = api.config;
    const rules = [];
    if (c.enabled) {
      // Roomy uses Zen's native dimensions; remove our overrides completely.
      const density = {
        cosy: { height: 32, margin: 1 },
        compact: { height: 28, margin: 0 }
      }[c.density];
      if (density) {
        const tab = '#tabbrowser-tabs .tabbrowser-tab' +
          ':not([zen-essential="true"]):not([zen-empty-tab])' +
          ':not([zen-glance-tab]):not(.tabbrowser-tab .tabbrowser-tab)';
        rules.push(`
          @media -moz-pref("zen.tabs.vertical") {
            ${tab} {
              --tab-min-height: ${density.height}px !important;
              --tab-margin-block: ${density.margin}px !important;
              --tab-padding-block-start: 0px !important;
              --tab-padding-block-end: 0px !important;
              padding-block: 0 !important;
              margin-block: 0 !important;
            }
            ${tab} > .tab-stack > .tab-background {
              min-height: ${density.height}px !important;
              margin-block: ${density.margin}px !important;
            }
          }
        `);
      }
      // Folder slash is structural, independent of Zen's URL-change/reset state.
      // Own only a decorative pseudo-element; leave reset button behavior intact.
      const folderTab = ':root[zen-sidebar-expanded="true"] #tabbrowser-tabs zen-folder ' +
        '.tabbrowser-tab:not([zen-essential]):not([zen-empty-tab]):not([zen-glance-tab])' +
        ':not(.tabbrowser-tab .tabbrowser-tab)';
      const folderLabel = folderTab + ' > .tab-stack > .tab-content > .tab-label-container';
      rules.push(`
        ${folderLabel} {
          position: relative;
          padding-inline-start: 10px;
        }
        ${folderLabel}::before {
          content: "/";
          position: absolute;
          inset-inline-start: 0;
          top: 50%;
          transform: translateY(-50%);
          pointer-events: none;
          color: inherit;
        }
        ${folderTab} > .tab-stack > .tab-content > .tab-reset-pin-button::after {
          content: none !important;
        }
      `);
      if (c.hideClose) rules.push(".tabbrowser-tab[pinned] .tab-close-button { display: none !important; }");
      if (c.hideUnload) rules.push(".tabbrowser-tab[pinned] .tab-reset-button { display: none !important; }");
      if (c.visuals) {
        const filter = c.effect === "sepia"
          ? "sepia(" + c.strength + ") saturate(" + c.saturation + ")"
          : c.effect === "grayscale" ? "grayscale(" + c.strength + ")" : "none";
        const selector = c.visualScope === "pinned"
          ? ".tabbrowser-tab[pinned][data-zsc-unloaded]" : ".tabbrowser-tab[data-zsc-unloaded]";
        // Zen animates the outer tab's opacity/height when folding active folders.
        // Keep appearance on its contents so native collapse can hide the row.
        rules.push(selector + " > .tab-stack { filter: " + filter +
          " !important; opacity: " + c.opacity + " !important; }");
      }
    }
    style.textContent = rules.join("\n");
  }
  render();
  document.documentElement.appendChild(style);
  let stopped = false;
  let frame = null;
  function refresh() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    if (stopped) return;
    for (const tab of win.gBrowser?.tabs || []) {
      const c = api.config;
      let folder = !!tab.closest?.("zen-folder");
      for (let group = tab.group; group && !folder; group = group.group) {
        folder = !!group.isZenFolder && group.localName !== "zen-workspace-collapsible-pins";
      }
      const inactive = c.inactive === "unselected"
        ? tab !== win.gBrowser.selectedTab : tab.hasAttribute("pending") &&
          !win.__zenSafeCloseSessionMemory?.isRememberedLoaded?.(tab);
      const target = c.visualScope === "all" || tab.pinned;
      const dim = c.enabled && c.visuals && target && inactive &&
        !tab.hasAttribute("zen-empty-tab") && (c.includeFolders || !folder);
      tab.toggleAttribute(ATTR, dim);
    }
  }
  function schedule() {
    if (!stopped && frame === null) frame = win.requestAnimationFrame(refresh);
  }
  const events = ["TabSelect", "TabOpen", "TabPinned", "TabUnpinned", "TabBrowserDiscarded",
    "SSTabRestored", "TabGrouped", "TabUngrouped", "FolderGrouped", "FolderUngrouped", "ZenSafeCloseSessionStateChanged"];
  for (const name of events) win.addEventListener(name, schedule, true);
  function changed() { render(); refresh(); }
  win.addEventListener("ZenSafeCloseConfigChanged", changed);
  const observer = new MutationObserver(records => {
    if (records.some(record => record.type === "attributes" ||
        [...record.addedNodes, ...record.removedNodes].some(node =>
          node.nodeType === 1 &&
          (node.matches(".tabbrowser-tab, zen-folder, tab-group") ||
           node.querySelector(".tabbrowser-tab"))))) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["pending", "pinned"]
  });
  const originalUninstall = api.uninstall;
  function destroy() {
    if (stopped) return;
    stopped = true;
    if (frame !== null) win.cancelAnimationFrame(frame);
    observer.disconnect();
    win.removeEventListener("ZenSafeCloseConfigChanged", changed);
    for (const name of events) win.removeEventListener(name, schedule, true);
    win.removeEventListener("unload", destroy);
    style.remove();
    for (const tab of win.gBrowser?.tabs || []) tab.removeAttribute(ATTR);
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseVisuals?.destroy === destroy) delete win.__zenSafeCloseVisuals;
  }
  function combinedUninstall() {
    destroy();
    return originalUninstall.call(api);
  }
  api.uninstall = combinedUninstall;
  if (typeof win.addUnloadListener === "function") {
    win.addUnloadListener(combinedUninstall);
  }
  win.addEventListener("unload", destroy, { once: true });
  win.__zenSafeCloseVisuals = { refresh, destroy };
  refresh();
})();

(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api || !win.gBrowser) return;
  win.__zenSafeCloseNativeSync?.destroy();
  const SYNC = "__zenSafeCloseNativeSyncOwners";
  const host = api.sharedHost;
  const shared = host[SYNC] ||= { owners: new Set(), ids: new Map(), hooks: [], errors: [] };
  let stopped = false;
  // These IDs exist only while Zen applies a native removal. Never persist a
  // personal tab list, and never authorize unrelated tabs during async sync.
  function authorize(ids, run) {
    const targets = [...new Set(ids.filter(id => typeof id === "string" && id))];
    for (const id of targets) shared.ids.set(id, (shared.ids.get(id) || 0) + 1);
    const release = () => {
      for (const id of targets) {
        const count = shared.ids.get(id) - 1;
        if (count) shared.ids.set(id, count); else shared.ids.delete(id);
      }
      if (!shared.owners.size && !shared.ids.size && host[SYNC] === shared) delete host[SYNC];
    };
    let result;
    try { result = run(); }
    catch (error) { release(); throw error; }
    if (result && typeof result.then === "function") return Promise.resolve(result).finally(release);
    release();
    return result;
  }
  function hook(module, name, factory) {
    if (shared.hooks.some(item => item[0] === module && item[1] === name)) return;
    const original = module?.[name];
    if (typeof original !== "function") throw new Error(name + " unavailable");
    const replacement = factory(original);
    module[name] = replacement;
    if (module[name] !== replacement) throw new Error("Cannot wrap " + name);
    shared.hooks.push([module, name, original, replacement]);
  }
  shared.owners.add(api);
  shared.errors = [];
  for (const [uri, exported, name, ids] of [
    ["resource:///modules/zen/ZenWindowSync.sys.mjs", "ZenWindowSync", "on_TabClose",
      event => [event?.target?.id]],
    ["resource:///modules/zen/ZenSpacesSyncApplier.sys.mjs", "ZenSpacesSyncApplier", "applyBatch",
      records => Array.from(records || []).filter(record => record?.deleted).map(record => record.id)]
  ]) {
    try {
      const module = ChromeUtils.importESModule(uri)[exported];
      hook(module, name, original => function(...args) {
        return authorize(ids(args[0]), () => original.apply(this, args));
      });
    } catch (error) {
      // Older Zen releases may not have the cloud-sync module yet.
      shared.errors.push(exported + ": " + String(error));
      Components.utils.reportError("[ZenArcMod sync] " + error);
    }
  }
  const originalUninstall = api.uninstall;
  function destroy() {
    if (stopped) return;
    stopped = true;
    shared.owners.delete(api);
    if (!shared.owners.size) {
      for (const [module, name, original, replacement] of shared.hooks.splice(0).reverse()) {
        if (module[name] === replacement) module[name] = original;
      }
      // Preserve in-flight tombstones across Sine hot reload, until finally().
      if (!shared.ids.size && host[SYNC] === shared) delete host[SYNC];
    }
    win.removeEventListener("unload", destroy);
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseNativeSync?.destroy === destroy) delete win.__zenSafeCloseNativeSync;
  }
  function combinedUninstall() { destroy(); return originalUninstall.call(api); }
  api.uninstall = combinedUninstall;
  win.addEventListener("unload", destroy, { once: true });
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(combinedUninstall);
  win.__zenSafeCloseNativeSync = {
    allows: tab => !stopped && !!tab?.id && shared.ids.has(tab.id), destroy,
    get status() { return { hooks: shared.hooks.map(item => item[1]),
      activeRemovals: shared.ids.size, errors: [...shared.errors] }; }
  };
})();

(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api || !win.gBrowser) return;
  win.__zenSafeCloseSessionMemory?.destroy();
  const KEY = "zen-safe-close.loaded.v1";
  const BACKUP = "zen-safe-close-internal.sessionRestorePolicy";
  const POLICY = { "browser.startup.page": 3, "browser.sessionstore.restore_on_demand": true,
    "browser.sessionstore.restore_pinned_tabs_on_demand": true };
  const readPolicy = name => typeof POLICY[name] === "boolean"
    ? Services.prefs.getBoolPref(name, false) : Services.prefs.getIntPref(name, 1);
  const setPolicy = (name, value) => typeof POLICY[name] === "boolean"
    ? Services.prefs.setBoolPref(name, value) : Services.prefs.setIntPref(name, value);
  let stopped = false, quitting = false, ready = false, busy = false, active = false;
  let timer = null, epoch = 0, owner = false, lastError = "";
  const seen = new Set(), queue = [], intended = new Set(), requests = new Map();
  let published = new Set();
  const initialResume = !!api.config.rememberLoadedTabs;
  let resumeExisting = initialResume;
  let ss, privateWindow;
  try {
    ss = win.SessionStore || ChromeUtils.importESModule("resource:///modules/sessionstore/SessionStore.sys.mjs").SessionStore;
    privateWindow = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs")
      .PrivateBrowsingUtils.isWindowPrivate(win);
  } catch (error) { Components.utils.reportError("[ZenArcMod session] " + error); return; }
  // Never write private browsing metadata or change policy from a private window.
  if (privateWindow) return;
  const host = api.sharedHost;
  // Module timers survive the browser window that released the last owner.
  const timers = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  const shared = host.__zenSafeCloseSessionOwners ||= { owners: new Set(), restoreTimer: null };
  const enabled = () => !stopped && api.config.enabled && api.config.rememberLoadedTabs;
  function report(error) { lastError = String(error); Components.utils.reportError("[ZenArcMod session] " + lastError); }
  const eligible = tab => tab?.isConnected && !tab.closing && !tab.hasAttribute("zen-empty-tab") &&
    !tab.hasAttribute("glance-id") && !tab.hasAttribute("zen-glance-tab");
  function isRememberedLoaded(tab) {
    return active && enabled() && eligible(tab) && (intended.has(tab) ||
      (resumeExisting && ss.getCustomTabValue(tab, KEY) === "1"));
  }
  function publishState() {
    const next = new Set(Array.from(win.gBrowser.tabs || []).filter(tab =>
      tab.hasAttribute("pending") && isRememberedLoaded(tab)));
    if (next.size === published.size && [...next].every(tab => published.has(tab))) return;
    published = next;
    win.dispatchEvent(new win.CustomEvent("ZenSafeCloseSessionStateChanged"));
  }
  function write(tab, value) {
    if (eligible(tab) && ss.getCustomTabValue(tab, KEY) !== value) ss.setCustomTabValue(tab, KEY, value);
  }
  function restorePolicy() {
    if (shared.owners.size) return;
    const raw = Services.prefs.getStringPref(BACKUP, "");
    if (!raw) return;
    try {
      const saved = JSON.parse(raw);
      for (const name of Object.keys(POLICY)) {
        const entry = saved[name];
        if (!entry || typeof entry.value !== typeof POLICY[name] || typeof entry.hadUser !== "boolean") throw new Error("Invalid restore-policy backup");
      }
      for (const name of Object.keys(POLICY)) {
        // Don't overwrite a newer external preference change.
        if (readPolicy(name) !== POLICY[name]) continue;
        if (saved[name].hadUser) setPolicy(name, saved[name].value);
        else Services.prefs.clearUserPref(name);
      }
      Services.prefs.clearUserPref(BACKUP);
    } catch (error) { report(error); }
  }
  function acquirePolicy() {
    if (owner) return true;
    if (shared.restoreTimer !== null) { timers.clearTimeout(shared.restoreTimer); shared.restoreTimer = null; }
    try {
      let raw = Services.prefs.getStringPref(BACKUP, "");
      if (!raw) {
        const saved = {};
        for (const name of Object.keys(POLICY)) saved[name] = { hadUser: Services.prefs.prefHasUserValue(name),
          value: readPolicy(name) };
        Services.prefs.setStringPref(BACKUP, JSON.stringify(saved));
      } else {
        const saved = JSON.parse(raw);
        if (Object.keys(POLICY).some(name => typeof saved[name]?.value !== typeof POLICY[name] || typeof saved[name]?.hadUser !== "boolean")) throw new Error("Invalid restore-policy backup");
      }
      // Persist while the option is on, including across shutdown: SessionStore
      // reads these before a Sine window script can run on the next launch.
      for (const name of Object.keys(POLICY)) setPolicy(name, POLICY[name]);
      shared.owners.add(win); owner = true; return true;
    } catch (error) { report(error); restorePolicy(); return false; }
  }
  function releasePolicy(preserve) {
    if (!owner) return;
    shared.owners.delete(win); owner = false;
    if (!preserve && !shared.owners.size && shared.restoreTimer === null) {
      // A same-turn Sine hot reload can reacquire ownership before restoring
      // policy; avoid briefly letting native queues load all sleeping tabs.
      shared.restoreTimer = timers.setTimeout(() => { shared.restoreTimer = null; restorePolicy(); }, 0);
    }
  }
  function cancelRequests() {
    epoch++;
    if (timer !== null) win.clearTimeout(timer);
    timer = null;
    queue.length = 0;
    for (const request of requests.values()) win.clearTimeout(request.timer);
    requests.clear(); intended.clear();
  }
  function schedule() {
    if (!stopped && timer === null) timer = win.setTimeout(() => { timer = null; scan(); publishState(); pump(); }, 0);
  }
  function finish(tab) {
    const request = requests.get(tab);
    if (request) { win.clearTimeout(request.timer); requests.delete(tab); }
    if (!tab.hasAttribute("pending")) intended.delete(tab);
    schedule();
  }
  function pump() {
    if (!active || !enabled() || !ready || api.status?.installed === false || busy || quitting || win.closed) return;
    while (requests.size < 2 && queue.length) {
      const tab = queue.shift();
      if (!eligible(tab) || !intended.has(tab) || !tab.hasAttribute("pending")) continue;
      const generation = epoch;
      const request = { timer: win.setTimeout(() => {
        if (generation !== epoch) return;
        requests.delete(tab);
        // Keep the saved intention on a failed/slow load, rather than replacing
        // it with startup's temporary pending state. No automatic retry loop.
        schedule();
      }, 20000) };
      requests.set(tab, request);
      try {
        // Firefox's lazy-browser reload waits for SSTabRestoring before reloading
        // the saved session-history entry. It does not select/create a tab.
        win.gBrowser.getBrowserForTab(tab).reload();
      } catch (error) {
        win.clearTimeout(request.timer); requests.delete(tab); report(error);
      }
    }
  }
  function scan() {
    if (!active || !enabled() || !ready || api.status?.installed === false || busy || quitting || win.closed) return;
    const tabs = Array.from(win.gBrowser.tabs || []).filter(eligible);
    for (const tab of tabs) {
      if (!seen.has(tab)) {
        seen.add(tab);
        if (resumeExisting && ss.getCustomTabValue(tab, KEY) === "1" && tab.hasAttribute("pending")) {
          intended.add(tab); queue.push(tab);
        }
      }
      const value = tab.hasAttribute("pending") ? "0" : "1";
      // Restoring tabs are pending temporarily. Preserve their previous intent
      // until completion or an explicit discard by the user/browser.
      write(tab, intended.has(tab) && value === "0" ? "1" : value);
      if (value === "1") intended.delete(tab);
    }
    for (const tab of seen) if (!tabs.includes(tab)) { seen.delete(tab); intended.delete(tab); finishRemoved(tab); }
  }
  function finishRemoved(tab) {
    const request = requests.get(tab);
    if (request) { win.clearTimeout(request.timer); requests.delete(tab); }
  }
  function refresh() {
    if (enabled()) {
      if (!acquirePolicy()) return;
      if (!active) { active = true; seen.clear(); }
      publishState();
      if (ready) schedule();
    } else {
      const wasActive = active;
      active = false; resumeExisting = false;
      cancelRequests(); seen.clear(); releasePolicy(false);
      if (!owner && !shared.owners.size && shared.restoreTimer === null) restorePolicy();
      publishState();
      if (wasActive && ready) for (const tab of win.gBrowser.tabs || []) {
        try { ss.deleteCustomTabValue(tab, KEY); } catch (error) { report(error); }
      }
    }
  }
  function restored(event) {
    const tab = event.target;
    if (!eligible(tab)) return;
    if (active && ready && api.status?.installed !== false && !busy && !quitting && !win.closed && !tab.hasAttribute("pending")) {
      intended.delete(tab); write(tab, "1"); finish(tab);
    }
    schedule();
  }
  function restoring(event) {
    // SessionStore may replace custom values after TabOpen. Re-read the restored
    // value once history is ready; a request already in flight must not queue twice.
    const tab = event.target;
    if (!requests.has(tab) && !intended.has(tab)) seen.delete(tab);
    schedule();
  }
  function discarded(event) {
    const tab = event.target;
    if (!active || !ready || !eligible(tab)) return;
    intended.delete(tab); seen.add(tab); finishRemoved(tab);
    write(tab, "0"); publishState(); schedule();
  }
  const handlers = [
    ["ZenSafeCloseConfigChanged", refresh], ["TabOpen", schedule], ["TabClose", schedule],
    ["SSTabRestoring", restoring], ["SSTabRestored", restored], ["TabSelect", schedule],
    ["TabBrowserDiscarded", discarded],
    ["SSWindowStateBusy", () => { busy = true; }],
    ["SSWindowStateReady", () => { busy = false; schedule(); }]
  ];
  for (const [type, fn] of handlers) win.addEventListener(type, fn, true);
  const observer = new MutationObserver(records => { if (records.some(r => r.type === "attributes")) schedule(); });
  observer.observe(win.gBrowser.tabContainer, { subtree: true, attributes: true, attributeFilter: ["pending"] });
  const quitObserver = { observe() {
    // Metadata is normally updated live. Snapshot before shutdown tears browsers
    // down, while retaining intentions for any unfinished startup loads.
    scan(); quitting = true; cancelRequests();
  } };
  Services.obs.addObserver(quitObserver, "quit-application-granted");
  const originalUninstall = api.uninstall;
  function destroy(closingWindow = false) {
    if (stopped) return;
    const preserve = closingWindow || quitting || win.closed;
    if (preserve) scan();
    stopped = true; active = false; cancelRequests();
    publishState();
    observer.disconnect();
    for (const [type, fn] of handlers) win.removeEventListener(type, fn, true);
    Services.obs.removeObserver(quitObserver, "quit-application-granted");
    win.removeEventListener("unload", unload);
    releasePolicy(preserve);
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseSessionMemory?.destroy === destroy) delete win.__zenSafeCloseSessionMemory;
  }
  function unload() { destroy(true); }
  function combinedUninstall() { destroy(); return originalUninstall.call(api); }
  api.uninstall = combinedUninstall;
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(combinedUninstall);
  win.addEventListener("unload", unload, { once: true });
  win.__zenSafeCloseSessionMemory = { destroy, isRememberedLoaded,
    get status() { return { active, ready, queued: queue.length, restoring: requests.size, lastError }; } };
  refresh();
  Promise.resolve(ss.promiseAllWindowsRestored || ss.promiseInitialized).then(() => {
    if (stopped) return;
    ready = true; refresh();
  }).catch(report);
})();


(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api || !win.gBrowser) return;
  win.__zenSafeCloseLoadedFolders?.destroy();
  const FLAG = "data-zsc-loaded-folders";
  const RESTORE = "__zenSafeClosePendingFolderRestore";
  const HIDE = "data-zsc-folder-hidden", BOX = "data-zsc-folder-container";
  const START = "data-zsc-folder-start", MOTION = "data-zsc-folder-motion";
  const motions = new Map(), motionBoxes = new Set();
  const methods = ["animateCollapse", "animateExpand", "animateSelect", "animateUnload", "animateUnloadAll"];
  let stopped = false, active = false, frame = null, manager = null;
  const hooks = [], ownedFolders = new Set();
  let touched = new Set(), cancelPosition = null;
  let managedTabs = new Set();
  let cleaned = new WeakSet();
  const isFolder = node => node?.localName === "zen-folder";
  const enabled = () => !stopped && api.config.enabled && api.config.showLoadedInFolders;
  const loaded = tab => !tab.closing && !tab.hasAttribute("zen-empty-tab") &&
    (!tab.hasAttribute("pending") || win.__zenSafeCloseSessionMemory?.isRememberedLoaded?.(tab));
  const style = document.createElementNS("http://www.w3.org/1999/xhtml", "style");
  style.id = "zen-safe-close-loaded-folders";
  style.textContent = `
    /* Zen 1.26 uses #tabbrowser-tabs .tabbrowser-tab { display: flex !important; }.
       Match its ID scope so hidden rows win; keep motion at the same scope so
       collapsing rows remain visible only until their animation finishes. */
    [${FLAG}] #tabbrowser-tabs [${HIDE}] { display: none !important; }
    [${FLAG}] #tabbrowser-tabs [${BOX}]:not([${HIDE}]),
    [${FLAG}] #tabbrowser-tabs [${BOX}][${MOTION}] { display: flex !important; flex-direction: column; }
    [${FLAG}] #tabbrowser-tabs [${START}] { margin-top: 0 !important; }
    /* Temporary layout ownership only while a row is entering/leaving. */
    [${FLAG}] #tabbrowser-tabs [${MOTION}] { display: flex !important; min-height: 0 !important; overflow: clip !important; }
    [${FLAG}] #tabbrowser-tabs, [${FLAG}] #tabbrowser-tabs * { overflow-anchor: none !important; }
  `;
  document.documentElement.appendChild(style);
  function mark(node, attr, value) {
    if (!node) return;
    touched.add(node);
    if (node.hasAttribute(attr) !== !!value) node.toggleAttribute(attr, !!value);
  }
  function clearLayout(node, start = false) {
    if (!node || cleaned.has(node)) return;
    cleaned.add(node);
    // Only native folder-animation properties; keep appearance on .tab-stack.
    for (const animation of node.getAnimations?.() || []) {
      if (motions.get(node)?.animation === animation) continue;
      const keys = animation.effect?.getKeyframes?.() || [];
      if (keys.some(key => ["opacity", "height", "minHeight", "marginTop"].some(p => p in key))) animation.cancel();
    }
    for (const prop of ["opacity", "height", "min-height", ...(start ? ["margin-top"] : [])]) node.style.removeProperty(prop);
  }
  function folders() {
    return Array.from(win.gBrowser.tabContainer?.querySelectorAll("zen-folder") || [])
      .filter(folder => folder.isConnected && !folder.closest?.("[drag-image]"));
  }
  function collapsedParent(node) {
    for (let group = node.group; group; group = group.group) {
      if (isFolder(group) && group.collapsed) return true;
    }
    return false;
  }
  function render() {
    if (!active || !enabled()) return;
    for (const [node, entry] of motions) {
      if (!node.isConnected || (!inside(node, entry.group) && !inside(entry.group, node))) cancelMotion(node);
    }
    releaseMotionBoxes();
    for (const [node, previous] of scrollerStyles) {
      if (node.isConnected === false) { releaseScroller(node, previous); scrollerStyles.delete(node); }
    }
    const position = preservePosition ? null : viewportPosition();
    const all = folders();
    const previousTouched = touched;
    touched = new Set();
    for (const folder of ownedFolders) if (!all.includes(folder)) ownedFolders.delete(folder);
    for (const box of observedSizes) if (box.isConnected === false) { sizes?.unobserve(box); observedSizes.delete(box); }
    const folderTabs = new Set();
    for (const folder of all) {
      ownedFolders.add(folder);
      const tabs = Array.from(folder.tabs || []), live = tabs.filter(loaded);
      tabs.forEach(tab => folderTabs.add(tab));
      const visible = folder.collapsed ? live : [];
      const previous = folder.activeTabs || [];
      folder.toggleAttribute("has-active", !!visible.length);
      if (previous.length !== visible.length || previous.some((tab, i) => tab !== visible[i])) folder.activeTabs = visible;
      const hideFolder = collapsedParent(folder) && !live.length;
      clearLayout(folder);
      clearLayout(folder.labelElement?.parentElement);
      mark(folder, HIDE, hideFolder);
      const box = folder.groupContainer;
      if (box) {
        if (sizes && !observedSizes.has(box)) { sizes.observe(box); observedSizes.add(box); }
        clearLayout(box);
        box.removeAttribute("hidden");
        box.style.removeProperty("overflow-y");
        mark(box, BOX, true);
        mark(box, HIDE, (folder.collapsed || collapsedParent(folder)) && !live.length);
      }
      const start = folder.groupStartElement;
      clearLayout(start, true);
      mark(start, START, true);
      manager.updateFolderIcon?.(folder);
    }
    // Final pass after native activeTabs setters: every collapsed ancestor must
    // contain the loaded descendant in its list for tab.visible to stay true.
    for (const tab of managedTabs) {
      if (!folderTabs.has(tab)) { tab.removeAttribute("folder-active"); clearLayout(tab); }
    }
    managedTabs = folderTabs;
    for (const tab of folderTabs) {
      clearLayout(tab);
      const inCollapsed = collapsedParent(tab);
      tab.toggleAttribute("folder-active", loaded(tab) && inCollapsed);
      mark(tab, HIDE, inCollapsed && !loaded(tab));
      const split = tab.group?.hasAttribute("split-view-group") ? tab.group : null;
      if (split) {
        clearLayout(split);
        mark(split, HIDE, collapsedParent(split) && !Array.from(split.tabs || []).some(loaded));
      }
    }
    // Reconcile only nodes that left the managed tree. Never briefly unhide
    // pending rows or remove container layout during an ordinary refresh.
    for (const node of previousTouched) {
      if (!touched.has(node)) {
        for (const attr of [HIDE, BOX, START]) node.removeAttribute(attr);
        cleaned.delete(node);
      }
    }
    win.gBrowser.tabContainer?._invalidateCachedVisibleTabs?.();
    if (preservePosition) preservePosition(); else position?.restore();
  }
  function schedule() {
    if (!stopped && frame === null) frame = win.requestAnimationFrame(() => { frame = null; refresh(); });
  }
  const scrollerStyles = new Map();
  let preservePosition = null;
  function onAnchoredScroll() { if (preservePosition) schedule(); }
  function ownScroller(node) {
    if (!node?.style || scrollerStyles.has(node)) return;
    scrollerStyles.set(node, { value: node.style.getPropertyValue("overflow-anchor"),
      priority: node.style.getPropertyPriority("overflow-anchor") });
    // Document selectors do not cross the arrowscrollbox shadow boundary.
    node.style.setProperty("overflow-anchor", "none", "important");
    node.addEventListener?.("scroll", onAnchoredScroll, { passive: true });
  }
  function scrollNodes(header) {
    const nodes = new Set();
    for (let node = header.parentElement; node;
         node = node.assignedSlot || node.parentElement || node.getRootNode?.().host) {
      if (node.clientHeight > 0 && ["auto", "scroll"].includes(win.getComputedStyle(node).overflowY)) nodes.add(node);
    }
    for (const box of [win.gZenWorkspaces?.activeScrollbox, win.gBrowser.tabContainer?.arrowScrollbox]) {
      for (const node of [box?.scrollbox, box?._scrollbox, box?.shadowRoot?.querySelector?.("scrollbox"), box]) {
        if (node && Number.isFinite(node.scrollTop) && (node.clientHeight > 0 || node.scrollTop !== 0)) nodes.add(node);
      }
    }
    const result = [...nodes].filter(node => node.isConnected !== false && Number.isFinite(node.scrollTop));
    result.forEach(ownScroller);
    return result;
  }
  function snapshotPosition(group) {
    const header = group.labelElement?.parentElement;
    const before = header?.getBoundingClientRect?.();
    if (!before || !Number.isFinite(before.top)) return null;
    const nodes = scrollNodes(header);
    if (!nodes.length) return null;
    const viewport = nodes[0].getBoundingClientRect?.();
    if (viewport && (before.bottom <= viewport.top || before.top >= viewport.bottom)) return null;
    const workspace = win.gZenWorkspaces?.activeWorkspace;
    const snapshot = nodes.map(node => ({ node, left: node.scrollLeft }));
    function valid() {
      return active && enabled() && !win.closed && header.isConnected !== false &&
        win.gZenWorkspaces?.activeWorkspace === workspace;
    }
    function move(node, top, left) {
      // scrollTop assignment can obey smooth-scroll CSS and finish much later.
      if (typeof node.scrollTo === "function") node.scrollTo({ top, left, behavior: "instant" });
      else { node.scrollTop = top; if (Number.isFinite(left)) node.scrollLeft = left; }
    }
    return {
      valid,
      restore() {
        if (!valid()) return;
        for (const { node, left } of snapshot) {
          if (node.isConnected === false) continue;
          const delta = header.getBoundingClientRect().top - before.top;
          const horizontal = Number.isFinite(left) && Math.abs(node.scrollLeft - left) > 0.5;
          if (Math.abs(delta) > 0.5 || horizontal) move(node, node.scrollTop + delta, left);
        }
      }
    };
  }
  function holdPosition(group) {
    cancelPosition?.();
    const snapshot = snapshotPosition(group);
    if (!snapshot) return;
    const inputs = ["wheel", "touchstart", "pointerdown", "mousedown", "keydown", "TabSelect", "blur", "resize", "sizemodechange"];
    let id = null, cancelled = false, remaining = 2;
    function cancel() {
      if (cancelled) return;
      cancelled = true;
      if (id !== null) win.cancelAnimationFrame(id);
      for (const type of inputs) win.removeEventListener(type, cancel, true);
      if (cancelPosition === cancel) { cancelPosition = null; preservePosition = null; }
    }
    function restorePosition() {
      if (cancelled || !snapshot.valid()) { cancel(); return; }
      snapshot.restore();
    }
    cancelPosition = cancel;
    preservePosition = restorePosition;
    for (const type of inputs) win.addEventListener(type, cancel, true);
    restorePosition();
    function settled() {
      id = null;
      restorePosition();
      if (!cancelled && --remaining > 0) id = win.requestAnimationFrame(settled);
      // Keep the anchor until newer input, but never poll on an endless frame
      // loop. Later pending/resize events restore it during their own render.
    }
    if (!cancelled) id = win.requestAnimationFrame(settled);
  }
  function viewportPosition() {
    const workspace = win.gZenWorkspaces?.activeWorkspaceElement;
    for (const group of folders()) {
      if (workspace?.contains && !workspace.contains(group)) continue;
      const snapshot = snapshotPosition(group);
      if (snapshot) return snapshot;
    }
    return null;
  }
  function releaseScroller(node, previous) {
    node.removeEventListener?.("scroll", onAnchoredScroll);
    if (node.style.getPropertyValue("overflow-anchor") !== "none" ||
        node.style.getPropertyPriority("overflow-anchor") !== "important") return;
    if (previous.value) node.style.setProperty("overflow-anchor", previous.value, previous.priority);
    else node.style.removeProperty("overflow-anchor");
  }
  function releaseScrollers() {
    for (const [node, previous] of scrollerStyles) releaseScroller(node, previous);
    scrollerStyles.clear();
  }

  function inside(node, group) {
    for (let owner = node.group; owner; owner = owner.group) if (owner === group) return true;
    return false;
  }
  function motionDisabled() {
    return manager?._dontAnimateFolder ||
      win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  }
  function measure(node) {
    const rect = node.getBoundingClientRect(), css = win.getComputedStyle(node);
    return { height: rect.height > 0 ? (parseFloat(css.height) || rect.height) : 0,
      opacity: css.opacity || "1", marginTop: css.marginTop || "0px",
      marginBottom: css.marginBottom || "0px" };
  }
  function releaseMotionBoxes() {
    const needed = new Set([...motions.values()].flatMap(entry => entry.boxes));
    for (const box of motionBoxes) if (!needed.has(box)) {
      box.removeAttribute(MOTION); motionBoxes.delete(box);
    }
  }
  function cancelMotion(node) {
    const entry = motions.get(node);
    if (!entry) return;
    motions.delete(node); node.removeAttribute(MOTION);
    entry.animation.cancel();
  }
  function stopMotions() {
    for (const node of [...motions.keys()]) cancelMotion(node);
    releaseMotionBoxes();
  }
  function captureMotion(group) {
    if (motionDisabled()) { stopMotions(); return null; }
    const nodes = new Set([...managedTabs, ...ownedFolders]);
    for (const tab of managedTabs) {
      if (tab.group?.hasAttribute("split-view-group")) nodes.add(tab.group);
    }
    const before = new Map();
    // Read every start value before cancelling any in-flight animation.
    for (const node of nodes) {
      if ((!inside(node, group) && !(motions.has(node) && inside(group, node))) ||
          !node.isConnected || !node.getBoundingClientRect || !node.animate) continue;
      before.set(node, { hidden: node.hasAttribute(HIDE), moving: motions.has(node), ...measure(node) });
    }
    for (const node of before.keys()) cancelMotion(node);
    releaseMotionBoxes();
    return before;
  }
  function animateLayout(before, group) {
    if (!before) return;
    const changed = [...before.keys()].filter(node =>
      before.get(node).moving || before.get(node).hidden !== node.hasAttribute(HIDE));
    // Animate a hidden branch as one unit, never both it and its descendants.
    const rows = changed.filter(node => !changed.some(parent => parent !== node && inside(node, parent)));
    const targets = new Map(rows.map(node => [node, node.hasAttribute(HIDE)
      ? { height: 0, opacity: 0, marginTop: "0px", marginBottom: "0px" }
      : measure(node)]));
    const boxesForRow = new Map();
    for (const node of rows) {
      const boxes = []; boxesForRow.set(node, boxes);
      for (let folder = node.group; folder; folder = folder.group) {
        const box = folder.groupContainer;
        if (box?.hasAttribute(HIDE)) { box.setAttribute(MOTION, ""); motionBoxes.add(box); boxes.push(box); }
      }
    }
    for (const node of rows) {
      const previous = before.get(node), target = targets.get(node);
      const from = previous.hidden && !previous.moving
        ? { height: 0, opacity: 0, marginTop: "0px", marginBottom: "0px" } : previous;
      if (Math.abs(from.height - target.height) < 0.5 && from.opacity == target.opacity) continue;
      node.setAttribute(MOTION, "");
      try {
        const frame = value => ({ height: value.height + "px", opacity: value.opacity,
          marginTop: value.marginTop, marginBottom: value.marginBottom });
        const animation = node.animate([frame(from), frame(target)], { duration: 180, easing: "ease-in-out" });
        const entry = { animation, group, boxes: boxesForRow.get(node) };
        motions.set(node, entry);
        const finish = () => {
          if (motions.get(node) !== entry) return;
          motions.delete(node); node.removeAttribute(MOTION);
          releaseMotionBoxes(); schedule();
        };
        animation.finished.then(finish, finish);
      } catch (error) {
        node.removeAttribute(MOTION);
        Components.utils.reportError("[ZenArcMod folder animation] " + error);
      }
    }
    releaseMotionBoxes();
    preservePosition?.();
  }

  function installHooks() {
    const next = win.gZenFolders;
    if (manager === next && hooks.length) return true;
    if (!next || methods.some(name => typeof next[name] !== "function")) return false;
    manager = next;
    for (const name of methods) {
      const original = manager[name];
      const replacement = function(group, ...args) {
        if (!active || !enabled() || !isFolder(group)) return original.call(this, group, ...args);
        if (win.__zenSafeCloseApplyingStartupFolders) { schedule(); return Promise.resolve(false); }
        const toggling = ["animateExpand", "animateCollapse"].includes(name);
        const before = toggling ? captureMotion(group) : null;
        if (toggling) holdPosition(group);
        render();
        animateLayout(before, group);
        schedule(); // Native callers may clear activeTabs after awaiting us.
        // animateSelect's false means keep the folder collapsed, even if all
        // its tabs are loaded. No mutation of tab selection is needed.
        return Promise.resolve(false);
      };
      manager[name] = replacement;
      hooks.push([manager, name, original, replacement]);
    }
    return true;
  }
  function nativeRestore(all) {
    // Capture native functions, not wrappers belonging to a later generation.
    for (const folder of all.slice().reverse()) {
      if (!folder.isConnected) continue;
      const name = folder.collapsed ? "animateCollapse" : "animateExpand";
      const original = hooks.find(([object, method]) => object === manager && method === name)?.[2] || manager?.[name];
      try { Promise.resolve(original?.call(manager, folder)).catch(error => Components.utils.reportError(error)); }
      catch (error) { Components.utils.reportError(error); }
    }
  }
  function deferNativeRestore(all) {
    win[RESTORE]?.cancel();
    const pending = {
      timer: null,
      cancel() {
        if (pending.timer !== null) win.clearTimeout(pending.timer);
        pending.timer = null;
        if (win[RESTORE] === pending) delete win[RESTORE];
      }
    };
    win[RESTORE] = pending;
    pending.timer = win.setTimeout(() => {
      if (win[RESTORE] !== pending) return;
      pending.cancel();
      if (!win.closed && !win.__zenSafeCloseLoadedFolders?.status.active) nativeRestore(all);
    }, 0);
  }
  function restore(native = "now") {
    stopMotions();
    cancelPosition?.();
    active = false;
    document.documentElement.removeAttribute(FLAG);
    releaseScrollers();
    for (const node of touched) {
      for (const attr of [HIDE, BOX, START]) node.removeAttribute(attr);
    }
    touched.clear();
    const all = [...ownedFolders].filter(folder => folder.isConnected);
    const tabs = new Set(all.flatMap(folder => Array.from(folder.tabs || [])));
    for (const folder of all) { folder.removeAttribute("has-active"); folder.activeTabs = []; }
    for (const tab of tabs) { tab.removeAttribute("folder-active"); cleaned.delete(tab); clearLayout(tab); }
    // Disable the option immediately, but give Sine's same-turn replacement a
    // chance to take ownership before starting asynchronous native animations.
    if (native === "defer") deferNativeRestore(all);
    else if (native === "now") nativeRestore(all);
    ownedFolders.clear();
    managedTabs.clear();
    cleaned = new WeakSet();
    for (const folder of all) {
      cleaned.delete(folder); cleaned.delete(folder.groupContainer);
      if (folder.labelElement?.parentElement) cleaned.delete(folder.labelElement.parentElement);
    }
  }
  function refresh() {
    if (enabled() && installHooks()) {
      win[RESTORE]?.cancel();
      active = true;
      document.documentElement.setAttribute(FLAG, "true");
      render();
    } else if (active) restore();
  }
  const events = ["TabSelect", "TabOpen", "TabClose", "TabBrowserDiscarded", "SSTabRestored",
    "TabGrouped", "TabUngrouped", "FolderGrouped", "FolderUngrouped", "TabGroupCreate",
    "TabGroupCollapse", "TabGroupExpand", "TabGroupAnimationComplete", "ZenSafeCloseSessionStateChanged"];
  for (const name of events) win.addEventListener(name, schedule, true);
  function changed() { stopMotions(); refresh(); }
  win.addEventListener("ZenSafeCloseConfigChanged", changed);
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(() => { if (!motions.size) schedule(); }) : null;
  const observedSizes = new Set();
  const observer = new MutationObserver(records => {
    if (records.some(record => {
      if (record.type === "attributes") {
        if (record.attributeName !== "style") return true;
        const node = record.target;
        if (!cleaned.has(node) || !["opacity", "height", "min-height", ...(node.hasAttribute(START) ? ["margin-top"] : [])].some(prop => node.style.getPropertyValue(prop))) return false;
        // An old native animation or another layout callback wrote after the
        // initial cleanup. Clean only that node on the next pass.
        cleaned.delete(node); return true;
      }
      return [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 &&
        (node.matches(".tabbrowser-tab, zen-folder, tab-group") || node.querySelector(".tabbrowser-tab, zen-folder")));
    })) schedule();
  });
  observer.observe(win.gBrowser.tabContainer, { subtree: true, childList: true,
    attributes: true, attributeFilter: ["pending", "collapsed", "style", "hidden"] });
  const originalUninstall = api.uninstall;
  function destroy(event) {
    if (stopped) return;
    stopped = true;
    if (frame !== null) win.cancelAnimationFrame(frame);
    observer.disconnect();
    sizes?.disconnect(); observedSizes.clear();
    for (const name of events) win.removeEventListener(name, schedule, true);
    win.removeEventListener("ZenSafeCloseConfigChanged", changed);
    win.removeEventListener("unload", destroy);
    cancelPosition?.();
    if (active) restore(event?.type === "unload" || win.closed ? "skip" : "defer");
    for (const [object, name, original, replacement] of hooks.reverse()) {
      if (object[name] === replacement) object[name] = original;
    }
    style.remove();
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseLoadedFolders?.destroy === destroy) delete win.__zenSafeCloseLoadedFolders;
  }
  function combinedUninstall() { destroy(); return originalUninstall.call(api); }
  api.uninstall = combinedUninstall;
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(combinedUninstall);
  win.addEventListener("unload", destroy, { once: true });
  win.__zenSafeCloseLoadedFolders = { refresh, destroy,
    get status() { return { active, folders: ownedFolders.size, holdingHeader: !!preservePosition, animatingRows: motions.size, scrollers: scrollerStyles.size }; } };
  refresh();
})();


(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api || !win.gBrowser) return;
  win.__zenSafeCloseStartupFolderRule?.destroy();
  const STARTUP = "__zenSafeCloseStartupFolders";
  // Retain the one-shot token across Sine hot reloads, not across windows/restarts.
  const state = win[STARTUP] ||= { handled: false, collapsed: 0, touched: new WeakSet() };
  let stopped = false, ready = false, busy = false, timer = null;
  const enabled = () => api.config.enabled && api.config.collapseSleepingFoldersAtStartup;
  if (!enabled()) state.handled = true;
  function schedule() {
    if (!stopped && !state.handled && timer === null) timer = win.setTimeout(() => {
      timer = null;
      if (!ready || busy || api.status?.installed === false || win.closed) return;
      if (!enabled()) { state.handled = true; return; }
      state.handled = true;
      const folders = Array.from(win.gBrowser.tabContainer?.querySelectorAll("zen-folder") || [])
        .filter(folder => folder.isConnected && !folder.closest?.("[drag-image]"));
      win.__zenSafeCloseApplyingStartupFolders = true;
      try {
        for (const folder of folders.reverse()) {
          if (folder.collapsed || state.touched.has(folder)) continue;
          const hasLoaded = Array.from(folder.tabs || []).some(tab =>
            !tab.closing && !tab.hasAttribute("zen-empty-tab") &&
            (!tab.hasAttribute("pending") || win.__zenSafeCloseSessionMemory?.isRememberedLoaded?.(tab)));
          if (!hasLoaded) {
            try { folder.collapsed = true; state.collapsed++; }
            catch (error) { Components.utils.reportError("[ZenArcMod startup folders] " + error); }
          }
        }
      } finally { delete win.__zenSafeCloseApplyingStartupFolders; }
      win.__zenSafeCloseLoadedFolders?.refresh();
    }, 0);
  }
  function input(event) {
    if (!event.isTrusted || state.handled) return;
    let folder = event.target?.closest?.("zen-folder");
    if (!folder) folder = event.composedPath?.().find(node => node.localName === "zen-folder");
    // Don't close a branch the user has already opened during slow startup.
    for (; folder; folder = folder.group) state.touched.add(folder);
  }
  function changed() {
    if (!enabled()) state.handled = true;
    schedule();
  }
  const handlers = [
    ["pointerdown", input], ["keydown", input],
    ["ZenSafeCloseConfigChanged", changed],
    ["SSWindowStateBusy", () => { busy = true; }],
    ["SSWindowStateReady", () => { busy = false; schedule(); }]
  ];
  for (const [type, fn] of handlers) win.addEventListener(type, fn, true);
  const originalUninstall = api.uninstall;
  function destroy() {
    if (stopped) return;
    stopped = true;
    if (timer !== null) win.clearTimeout(timer);
    for (const [type, fn] of handlers) win.removeEventListener(type, fn, true);
    win.removeEventListener("unload", destroy);
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseStartupFolderRule?.destroy === destroy) delete win.__zenSafeCloseStartupFolderRule;
  }
  function combinedUninstall() { destroy(); return originalUninstall.call(api); }
  api.uninstall = combinedUninstall;
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(combinedUninstall);
  win.addEventListener("unload", destroy, { once: true });
  win.__zenSafeCloseStartupFolderRule = { destroy,
    get status() { return { ready, handled: state.handled, collapsed: state.collapsed }; } };
  try {
    const ss = win.SessionStore || ChromeUtils.importESModule("resource:///modules/sessionstore/SessionStore.sys.mjs").SessionStore;
    Promise.resolve(ss.promiseAllWindowsRestored || ss.promiseInitialized).then(() => {
      if (stopped) return;
      ready = true; schedule();
    }).catch(error => Components.utils.reportError("[ZenArcMod startup folders] " + error));
  } catch (error) { Components.utils.reportError("[ZenArcMod startup folders] " + error); }
})();


(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api) return;
  win.__zenSafeCloseBrowserSettings?.destroy();
  const BACKUP = "zen-safe-close-internal.browserSettings.v1";
  const SYNC_KEYS = ["manageSyncIntervals", "syncActiveInterval", "syncIdleInterval",
    "syncImmediateInterval", "folderPopup"];
  const INTERVALS = [
    ["syncActiveInterval", "services.sync.scheduler.activeInterval", "activeInterval", 600],
    ["syncIdleInterval", "services.sync.scheduler.idleInterval", "idleInterval", 3600],
    ["syncImmediateInterval", "services.sync.scheduler.immediateInterval", "immediateInterval", 90]
  ];
  const POPUP = "zen.folders.search.enabled";
  const types = new Map([[POPUP, "boolean"],
    ...INTERVALS.map(([, pref]) => [pref, "number"]),
    ...SYNC_KEYS.map(key => ["services.sync.prefs.sync.zen-safe-close." + key, "boolean"])]);
  const shared = api.sharedHost.__zenSafeCloseBrowserSettingsOwners ||= {
    owners: new Map(), timer: null, scheduler: null, signature: "", lastError: ""
  };
  let stopped = false, quitting = false;
  let timers;
  try { timers = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"); }
  catch (error) { Components.utils.reportError("[ZenArcMod browser settings] " + error); return; }
  const read = (pref, fallback) => types.get(pref) === "boolean"
    ? Services.prefs.getBoolPref(pref, fallback) : Services.prefs.getIntPref(pref, fallback);
  const write = (pref, value) => types.get(pref) === "boolean"
    ? Services.prefs.setBoolPref(pref, value) : Services.prefs.setIntPref(pref, value);
  function report(error) {
    shared.lastError = String(error);
    Components.utils.reportError("[ZenArcMod browser settings] " + error);
  }
  function backup() {
    const raw = Services.prefs.getStringPref(BACKUP, "");
    const saved = raw ? JSON.parse(raw) : {};
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw Error("Invalid browser-settings backup");
    for (const [pref, entry] of Object.entries(saved)) {
      const type = types.get(pref);
      if (!type || !entry || typeof entry.hadUser !== "boolean" ||
          typeof entry.value !== type || typeof entry.applied !== type ||
          (type === "number" && (!Number.isInteger(entry.value) || !Number.isInteger(entry.applied)))) {
        throw Error("Invalid browser-settings backup: " + pref);
      }
    }
    return saved;
  }
  function save(saved) {
    if (Object.keys(saved).length) Services.prefs.setStringPref(BACKUP, JSON.stringify(saved));
    else Services.prefs.clearUserPref(BACKUP);
  }
  function updateScheduler() {
    try {
      // Do not initialize Sync, sign in, or start network work just to set prefs.
      const service = Components.classes["@mozilla.org/weave/service;1"]
        .getService(Components.interfaces.nsISupports).wrappedJSObject;
      if (!service.ready) return;
      const sync = ChromeUtils.importESModule("resource://services-sync/main.sys.mjs").Weave.Service;
      const scheduler = sync.scheduler;
      if (!scheduler || typeof scheduler.adjustSyncInterval !== "function" ||
          typeof scheduler.checkSyncStatus !== "function") throw Error("Sync scheduler unavailable; restart Zen to apply intervals");
      const values = INTERVALS.map(([, pref, , fallback]) => Math.max(60, read(pref, fallback)) * 1000);
      const signature = values.join(",");
      if (shared.scheduler === scheduler && shared.signature === signature) return;
      for (let i = 0; i < INTERVALS.length; i++) scheduler[INTERVALS[i][2]] = values[i];
      const incoming = scheduler.hasIncomingItems;
      try { scheduler.adjustSyncInterval(); }
      finally { scheduler.hasIncomingItems = incoming; }
      scheduler.checkSyncStatus(); // Native offline/account/backoff checks remain in charge.
      shared.scheduler = scheduler; shared.signature = signature;
    } catch (error) { report(error); }
  }
  function apply() {
    if (shared.timer !== null) { timers.clearTimeout(shared.timer); shared.timer = null; }
    try {
      const config = [...shared.owners.keys()].find(owner => owner.config.enabled)?.config;
      const desired = new Map();
      if (config) {
        for (const key of SYNC_KEYS) desired.set("services.sync.prefs.sync.zen-safe-close." + key, true);
        desired.set(POPUP, config.folderPopup);
        if (config.manageSyncIntervals) for (const [key, pref] of INTERVALS) desired.set(pref, config[key]);
      }
      const saved = backup();
      // Persist originals before changing native prefs, including across shutdown.
      for (const [pref, value] of desired) {
        if (!saved[pref]) saved[pref] = {
          hadUser: Services.prefs.prefHasUserValue(pref), value: read(pref, value), applied: value
        };
        saved[pref].applied = value;
      }
      save(saved);
      let popupChanged = false, intervalsChanged = false;
      for (const [pref, value] of desired) if (read(pref, value) !== value || !Services.prefs.prefHasUserValue(pref)) {
        write(pref, value); if (pref === POPUP) popupChanged = true;
        if (INTERVALS.some(([, name]) => name === pref)) intervalsChanged = true;
      }
      for (const [pref, entry] of Object.entries(saved)) if (!desired.has(pref)) {
        // Preserve newer external changes instead of overwriting them on release.
        if (read(pref, entry.applied) === entry.applied) {
          if (entry.hadUser) write(pref, entry.value); else Services.prefs.clearUserPref(pref);
          if (INTERVALS.some(([, name]) => name === pref)) intervalsChanged = true;
        }
        delete saved[pref];
      }
      save(saved);
      if (popupChanged && !read(POPUP, true)) {
        for (const ownerWindow of shared.owners.values()) ownerWindow.gZenFolders?.cancelPopupTimer?.();
      }
      if (config?.manageSyncIntervals || intervalsChanged) updateScheduler();
    } catch (error) { report(error); }
  }
  function schedule() {
    if (shared.timer === null) shared.timer = timers.setTimeout(apply, 0);
  }
  function changed() { if (!stopped && !quitting) schedule(); }
  const ready = { observe() {
    if (!stopped && !quitting && [...shared.owners.keys()].some(owner =>
      owner.config.enabled && owner.config.manageSyncIntervals)) updateScheduler();
  } };
  const quit = { observe() {
    quitting = true;
    if (shared.timer !== null) { timers.clearTimeout(shared.timer); shared.timer = null; }
  } };
  shared.owners.set(api, win);
  Services.obs.addObserver(ready, "weave:service:ready");
  Services.obs.addObserver(ready, "weave:service:sync:finish");
  Services.obs.addObserver(quit, "quit-application-granted");
  win.addEventListener("ZenSafeCloseConfigChanged", changed);
  const originalUninstall = api.uninstall;
  function destroy() {
    if (stopped) return;
    stopped = true; shared.owners.delete(api);
    Services.obs.removeObserver(ready, "weave:service:ready");
    Services.obs.removeObserver(ready, "weave:service:sync:finish");
    Services.obs.removeObserver(quit, "quit-application-granted");
    win.removeEventListener("ZenSafeCloseConfigChanged", changed);
    win.removeEventListener("unload", destroy);
    if (!quitting) schedule(); // A same-turn hot reload can reacquire the shared backup.
    else if (!shared.owners.size && shared.timer !== null) { timers.clearTimeout(shared.timer); shared.timer = null; }
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseBrowserSettings?.destroy === destroy) delete win.__zenSafeCloseBrowserSettings;
  }
  function combinedUninstall() { destroy(); return originalUninstall.call(api); }
  api.uninstall = combinedUninstall;
  win.addEventListener("unload", destroy, { once: true });
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(combinedUninstall);
  win.__zenSafeCloseBrowserSettings = { destroy,
    get status() { return { managed: api.config.enabled && api.config.manageSyncIntervals,
      activeSeconds: read(INTERVALS[0][1], 600), idleSeconds: read(INTERVALS[1][1], 3600),
      immediateSeconds: read(INTERVALS[2][1], 90), folderPopup: read(POPUP, true),
      liveScheduler: !!shared.scheduler, lastError: shared.lastError }; } };
  apply();
})();

(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api || !win.gBrowser) return;
  win.__zenSafeCloseGestures?.destroy();
  win.__zenSafeCloseSystemGestures?.destroy();

  const settings = () => api.config;
  const browser = () => win.gBrowser.selectedBrowser;
  const now = () => win.performance.now();
  let state = null, stopped = false, suppressUntil = 0, lastError = "";
  const jobs = new Set();
  const enabled = () => !stopped && win.__zenSafeClose === api &&
    api.status?.enabled !== false && api.status?.installed !== false &&
    settings().enabled && settings().gestures && settings().gesturesValid &&
    !!(settings().newGesture || settings().closeGesture);
  function report(error) {
    lastError = String(error);
    Components.utils.reportError("[ZenArcMod gestures] " + lastError);
  }

  // Shared across browser windows. On macOS/Linux a context menu on mouse-down
  // captures the mouse before a gesture can start. Defer it until mouse-up,
  // preserving the user's pref and restoring it after the last owner unloads.
  const menuPref = "ui.context_menus.after_mouseup";
  const sharedHost = api.sharedHost;
  const sharedKey = "__zenSafeCloseGestureMenu";
  let menuOwner = null;
  function syncMenuPref() {
    if (enabled() && !menuOwner) {
      try {
        if (!sharedHost[sharedKey]) {
          const prefs = Services.prefs;
          const saved = { hadUser: prefs.prefHasUserValue(menuPref),
            value: prefs.getBoolPref(menuPref, false), owners: new Set() };
          if (!saved.value) prefs.setBoolPref(menuPref, true);
          sharedHost[sharedKey] = saved;
        }
        menuOwner = sharedHost[sharedKey];
        menuOwner.owners.add(win);
      } catch (error) { report(error); }
    } else if (!enabled() && menuOwner) {
      menuOwner.owners.delete(win);
      if (!menuOwner.owners.size) {
        try {
          // Preserve any newer user/external change instead of overwriting it.
          if (Services.prefs.getBoolPref(menuPref, false) && !menuOwner.value) {
            if (menuOwner.hadUser) Services.prefs.setBoolPref(menuPref, menuOwner.value);
            else Services.prefs.clearUserPref(menuPref);
          }
        } catch (error) { report(error); }
        delete sharedHost[sharedKey];
      }
      menuOwner = null;
    }
  }

  // The overlay belongs to browser chrome: page CSS, zoom, iframes and CSP
  // cannot restyle it. Screen coordinates are converted to window CSS pixels;
  // backing pixels are scaled separately for Retina/mixed-DPI displays.
  let canvas = null, ctx = null, frame = null, previous = null, distance = 0;
  let bounds = null, queued = [];
  function clearTrail() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    canvas?.remove();
    canvas = ctx = previous = bounds = null;
    queued = [];
    distance = 0;
  }
  function point(event) { return { x: event.screenX, y: event.screenY }; }
  function drawTrail() {
    frame = null;
    if (!ctx) return;
    for (const p of queued) {
      const next = { x: p.x - win.mozInnerScreenX - bounds.left,
        y: p.y - win.mozInnerScreenY - bounds.top };
      if (previous) {
        const dx = next.x - previous.x, dy = next.y - previous.y;
        const length = Math.hypot(dx, dy);
        if (length < 0.5) continue;
        const max = settings().trailWidth;
        const radius = d => Math.min(max, 0.8 + d / 45) / 2;
        const r0 = radius(distance), r1 = radius(distance + length);
        const nx = -dy / length, ny = dx / length;
        distance += length;
        // A filled ribbon with round joins; width depends on travelled length,
        // not event frequency or mouse speed. No Gesturefy source is embedded.
        ctx.beginPath();
        ctx.moveTo(previous.x + nx * r0, previous.y + ny * r0);
        ctx.lineTo(next.x + nx * r1, next.y + ny * r1);
        ctx.lineTo(next.x - nx * r1, next.y - ny * r1);
        ctx.lineTo(previous.x - nx * r0, previous.y - ny * r0);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.arc(next.x, next.y, r1, 0, Math.PI * 2);
        ctx.fill();
      }
      previous = next;
    }
    queued = [];
  }
  function trail(event) {
    if (!settings().trail) return;
    try {
      if (!canvas) {
        bounds = win.gBrowser.tabpanels.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) return;
        canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
        canvas.id = "zen-safe-close-gesture-trail";
        canvas.setAttribute("aria-hidden", "true");
        canvas.style.cssText = `position:fixed !important; pointer-events:none !important;
          left:${bounds.left}px !important; top:${bounds.top}px !important;
          width:${bounds.width}px !important; height:${bounds.height}px !important;
          margin:0 !important; padding:0 !important; border:0 !important;
          z-index:2147483647 !important; opacity:0.92 !important;`;
        const ratio = win.devicePixelRatio || 1;
        canvas.width = Math.ceil(bounds.width * ratio);
        canvas.height = Math.ceil(bounds.height * ratio);
        ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 2D unavailable");
        ctx.scale(ratio, ratio);
        ctx.fillStyle = settings().trailColor;
        document.documentElement.appendChild(canvas);
        queued.push(state.start);
      }
      // Bound work per frame without accumulating a whole gesture history.
      if (queued.length >= 128) queued[queued.length - 1] = point(event);
      else queued.push(point(event));
      if (frame === null) frame = win.requestAnimationFrame(drawTrail);
    } catch (error) { clearTrail(); report(error); }
  }

  function insideContent(event) {
    const gb = win.gBrowser, path = event.composedPath?.() || [];
    return path.includes(browser()) || (gb.tabpanels && path.includes(gb.tabpanels)) ||
      !!gb.tabpanels?.contains?.(event.target);
  }
  function sameSource(s) {
    return enabled() && !win.closed && s.tab.isConnected && !s.tab.closing &&
      win.gBrowser.selectedTab === s.tab && s.tab.linkedBrowser === s.browser &&
      s.browser.currentURI?.spec === s.url;
  }
  function hideContextMenu() {
    const popup = document.getElementById("contentAreaContextMenu");
    if (popup?.state === "open" || popup?.state === "showing") popup.hidePopup();
  }
  function cancel() {
    if (state?.gesturing) suppressUntil = now() + settings().menuDelay;
    state = null;
    clearTrail();
    for (const id of jobs) win.clearTimeout(id);
    jobs.clear();
  }
  function down(event) {
    if (!event.isTrusted) return;
    cancel();
    syncMenuPref();
    if (event.button !== 2) return;
    suppressUntil = 0;
    if (!event.isTrusted || !enabled() || event.buttons !== 2 ||
        event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !insideContent(event)) return;
    const tab = win.gBrowser.selectedTab;
    state = { tab, browser: browser(), url: browser().currentURI.spec,
      start: point(event), x: event.screenX, y: event.screenY, chain: "", gesturing: false };
  }
  function move(event) {
    const s = state;
    if (!s || !event.isTrusted) return;
    if (!sameSource(s) || event.buttons !== 2 || event.ctrlKey ||
        event.altKey || event.metaKey || event.shiftKey) { cancel(); return; }
    const dx = event.screenX - s.x, dy = event.screenY - s.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= settings().gestureDistance) {
      const direction = Math.abs(dx) > Math.abs(dy)
        ? (dx > 0 ? "R" : "L") : (dy > 0 ? "D" : "U");
      s.x = event.screenX;
      s.y = event.screenY;
      if (!s.chain.endsWith(direction)) s.chain += direction;
      if (s.chain.length > 12) s.chain = "INVALID";
      // All drags beyond the threshold are gestures. Invalid strokes never
      // fall back to a shorter valid prefix or open a stray context menu.
      s.gesturing = true;
    }
    if (s.gesturing) { hideContextMenu(); trail(event); }
  }
  function execute(action, s) {
    if (!sameSource(s)) return;
    try {
      if (action === "new") {
        const command = document.getElementById("cmd_newNavigatorTab");
        if (typeof command?.doCommand === "function") command.doCommand();
        else if (typeof win.BrowserCommands?.openTab === "function") win.BrowserCommands.openTab();
        else throw new Error("Native new-tab command unavailable");
      } else {
        if (s.tab === win.gZenWorkspaces?._emptyTab) return;
        if (s.tab.pinned && settings().protectPinned) api.closePinned([s.tab]);
        else win.gBrowser.removeTab(s.tab, { animate: true });
      }
    } catch (error) { report(error); }
  }
  function up(event) {
    if (event.button !== 2 || !event.isTrusted || !state) return;
    move({ isTrusted: true, buttons: 2, screenX: event.screenX, screenY: event.screenY,
      ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, shiftKey: event.shiftKey });
    const s = state;
    state = null;
    clearTrail();
    if (!s || !sameSource(s)) return;
    if (s.gesturing) {
      suppressUntil = now() + settings().menuDelay;
      event.preventDefault(); event.stopImmediatePropagation(); hideContextMenu();
    }
    const action = settings().newGesture && s.chain === settings().newGesture ? "new" :
      settings().closeGesture && s.chain === settings().closeGesture ? "close" : null;
    if (!action) return;
    const id = win.setTimeout(() => { jobs.delete(id); execute(action, s); }, 0);
    jobs.add(id);
  }
  function context(event) {
    if (!event.isTrusted || event.button !== 2 || !enabled() || !insideContent(event)) return;
    if (state?.gesturing || now() < suppressUntil) {
      event.preventDefault(); event.stopImmediatePropagation();
    }
  }
  function key(event) { if (event.key === "Escape") cancel(); }
  function blur(event) { if (event.target === win) cancel(); }
  function changed() { cancel(); syncMenuPref(); }
  const handlers = [
    ["ZenSafeCloseConfigChanged", changed],
    ["mousedown", down], ["mousemove", move], ["mouseup", up],
    ["contextmenu", context], ["keydown", key], ["blur", blur],
    ["TabSelect", cancel], ["resize", cancel], ["sizemodechange", cancel]
  ];
  for (const [name, handler] of handlers) win.addEventListener(name, handler, true);
  // Leaving the window cancels even if mouse-up subsequently happens in another app.
  function leave(event) { if (!event.relatedTarget) cancel(); }
  document.documentElement.addEventListener("mouseleave", leave, true);

  const originalUninstall = api.uninstall;
  function destroy() {
    if (stopped) return;
    stopped = true;
    cancel();
    syncMenuPref();
    for (const [name, handler] of handlers) win.removeEventListener(name, handler, true);
    document.documentElement.removeEventListener("mouseleave", leave, true);
    win.removeEventListener("unload", destroy);
    if (api.uninstall === combinedUninstall) api.uninstall = originalUninstall;
    if (win.__zenSafeCloseGestures?.destroy === destroy) delete win.__zenSafeCloseGestures;
    if (win.__zenSafeCloseSystemGestures?.destroy === destroy) delete win.__zenSafeCloseSystemGestures;
  }
  function combinedUninstall() { destroy(); return originalUninstall.call(api); }
  api.uninstall = combinedUninstall;
  if (typeof win.addUnloadListener === "function") win.addUnloadListener(combinedUninstall);
  win.addEventListener("unload", destroy, { once: true });
  const gestureAPI = { destroy,
    get status() { return { enabled: enabled(), scope: "all-tab-content",
      gesture: state?.chain || "", threshold: settings().gestureDistance, lastError }; }
  };
  win.__zenSafeCloseGestures = gestureAPI;
  // Keep the old diagnostic entry point working for existing installations.
  win.__zenSafeCloseSystemGestures = gestureAPI;
  syncMenuPref();
})();







// uBlock sync: opt-in, independent per-device records in Mozilla extension storage.
(() => {
  "use strict";
  const win = window, api = win.__zenSafeClose;
  if (!api) return;
  win.__zenSafeCloseUBlockSync?.destroy();
  const KEY = "zenarc-ubo-v1.", ID = "uBlock0@raymondhill.net";
  const STATE = "zen-safe-close-internal.ublockSync.v1";
  const shared = api.sharedHost.ublockSync ||= { owners: new Set(), busy: false, status: "disabled", error: "", fresh: false };
  const owner = { win, api };
  shared.owners.add(owner);
  let stopped = false;

  // Pure reconciliation. Vector clocks preserve concurrent offline edits;
  // wall-clock timestamps never decide which settings are authoritative.
  function reconcile(local, state, records, resolution = "pause") {
    const merge = clocks => Object.assign({}, ...clocks.flatMap(c => Object.entries(c).map(([k]) =>
      ({ [k]: Math.max(...clocks.map(v => v[k] || 0)) }))));
    const dominates = (a, b) => Object.keys(b).every(k => (a[k] || 0) >= b[k]);
    const identity = entry => entry.semanticDigest || entry.digest;
    const make = clock => ({ digest: local.digest, semanticDigest: local.semanticDigest, data: local.data,
      clock: { ...clock, [state.device]: (clock[state.device] || 0) + 1 } });
    let candidates = [...records];
    const dirty = state.digest && (state.semanticDigest || state.digest) !== identity(local);
    if (dirty || !records.length) candidates.push(make(state.clock || {}));
    else if (state.digest) candidates.push({ ...local, clock: state.clock || {} });
    // Equal clocks with unequal payloads are corruption, not a valid winner.
    for (let i = 0; i < candidates.length; i++) for (let j = i + 1; j < candidates.length; j++) {
      if (dominates(candidates[i].clock, candidates[j].clock) && dominates(candidates[j].clock, candidates[i].clock) &&
          identity(candidates[i]) !== identity(candidates[j])) throw Error("Inconsistent cloud revision");
    }
    const heads = candidates.filter(a => !candidates.some(b => b !== a && dominates(b.clock, a.clock) && !dominates(a.clock, b.clock)));
    const clock = merge([state.clock || {}, ...candidates.map(r => r.clock)]);
    const conflicts = new Set(heads.map(identity)).size > 1;
    if (resolution === "local") return { action: "publish", record: make(clock) };
    if (resolution === "remote") {
      const remoteHeads = records.filter(a => !records.some(b => b !== a && dominates(b.clock, a.clock) && !dominates(a.clock, b.clock)));
      if (new Set(remoteHeads.map(identity)).size !== 1) return { action: "conflict" };
      const r = remoteHeads[0];
      return { action: "apply-publish", record: { ...r, clock: { ...clock, [state.device]: (clock[state.device] || 0) + 1 } } };
    }
    if (conflicts) return { action: "conflict" };
    const head = heads[0];
    if (identity(head) !== identity(local)) return { action: "apply", record: { ...head, clock } };
    const published = records.some(r => identity(r) === identity(local) && dominates(r.clock, clock));
    return published ? { action: "adopt", record: { ...head, clock } } : { action: "publish", record: make(clock) };
  }
  function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
    return JSON.stringify(value);
  }
  function settingsContent(data) { const { uboVersion, ...content } = data; return content; }
  function validate(data) {
    if (!data || data.schema !== 1 || typeof data.uboVersion !== "string" || typeof data.userFilters !== "string") throw Error("Unsupported uBlock snapshot");
    for (const key of ["rules", "whitelist", "selectedFilterLists"]) {
      if (!Array.isArray(data[key]) || !data[key].every(v => typeof v === "string")) throw Error("Invalid " + key);
    }
    for (const key of ["userSettings", "hiddenSettings"]) {
      if (!data[key] || Array.isArray(data[key]) || typeof data[key] !== "object" ||
          Object.values(data[key]).some(v => !["string", "boolean", "number"].includes(typeof v) && !(Array.isArray(v) && v.every(x => typeof x === "string")))) throw Error("Invalid " + key);
    }
    if (canonical(data).length > 1000000) throw Error("Settings exceed 1 MB safety limit");
    return data;
  }

  // Runs only in a dedicated hidden uBO dashboard document, never on websites.
  // The fixed command list uses uBO's own messaging and apply/reload routines.
  function bridgeFrame(origin, channel) {
    const Cu = Components.utils;
    addMessageListener(channel, async message => {
      const { serial, command, payload } = message.data;
      try {
        if (content.location.href !== origin + "settings.html") throw Error("Wrong extension document");
        const w = content.wrappedJSObject;
        if (!w.vAPI?.messaging) throw Error("uBlock dashboard is not ready");
        const send = async request => {
          const reply = await w.vAPI.messaging.send("dashboard", Cu.cloneInto(request, w));
          return reply === undefined ? null : JSON.parse(w.JSON.stringify(reply));
        };
        const sorted = rows => [...rows].sort();
        async function snapshot() {
          const app = await send({ what: "getAppData" });
          const settings = await send({ what: "userSettings" });
          delete settings.canLeakLocalIPAddresses;
          const hidden = await send({ what: "readHiddenSettings" });
          const filters = await send({ what: "readUserFilters" });
          const lists = await send({ what: "getLists" });
          const white = await send({ what: "getWhitelist" });
          const rules = await send({ what: "getRules" });
          if (JSON.stringify(sorted(rules.permanentRules)) !== JSON.stringify(sorted(rules.sessionRules))) throw Error("Save or revert temporary uBlock rules before syncing");
          return { schema: 1, uboVersion: app.version, userSettings: settings, hiddenSettings: hidden.current,
            userFilters: filters.content, selectedFilterLists: Object.keys(lists.available).filter(k => lists.available[k].off !== true).sort(),
            whitelist: sorted(white.whitelist), rules: sorted(rules.permanentRules) };
        }
        let result;
        if (command === "snapshot") result = await snapshot();
        else if (command === "apply") {
          const current = await snapshot(), next = payload.next;
          // Compare in the parent as well; this check closes the IPC round-trip gap.
          if (JSON.stringify(current) !== JSON.stringify(payload.expected)) throw Error("Local settings changed while preparing sync");
          if (Object.keys(current.userSettings).sort().join() !== Object.keys(next.userSettings).sort().join() ||
              Object.keys(current.hiddenSettings).sort().join() !== Object.keys(next.hiddenSettings).sort().join()) throw Error("Incompatible uBlock settings schema");
          const valueType = value => Array.isArray(value) ? "array" : typeof value;
          for (const group of ["userSettings", "hiddenSettings"]) {
            if (Object.keys(current[group]).some(key => valueType(current[group][key]) !== valueType(next[group][key]))) {
              throw Error("Incompatible uBlock settings types");
            }
          }
          for (const name of Object.keys(next.userSettings).sort()) {
            // advancedUserEnabled changes popupPanelSections as a side effect;
            // apply every field, in stable order, to restore the exact snapshot.
            await send({ what: "userSettings", name, value: next.userSettings[name] });
          }
          await send({ what: "writeHiddenSettings", content: Object.entries(next.hiddenSettings).map(([k, v]) => k + " " + v).join("\n") });
          await send({ what: "writeUserFilters", content: next.userFilters,
            enabled: next.selectedFilterLists.includes("user-filters"), trusted: next.userSettings.userFiltersTrusted === true });
          await send({ what: "applyFilterListSelection", toSelect: next.selectedFilterLists, merge: false });
          await send({ what: "setWhitelist", whitelist: next.whitelist.join("\n") });
          for (const permanent of [true, false]) await send({ what: "modifyRuleset", permanent,
            toRemove: current.rules.join("\n"), toAdd: next.rules.join("\n") });
          await send({ what: "reloadAllFilters" });
          result = await snapshot();
        } else throw Error("Unsupported bridge command");
        sendAsyncMessage(channel, { serial, result });
      } catch (error) { sendAsyncMessage(channel, { serial, error: String(error.message || error) }); }
    });
  }
  function activeOwner() { return [...shared.owners].find(o => !o.win.closed && o.api.config.enabled && o.api.config.ublockSync); }
  function status(value, error = "") {
    const changed = shared.status !== value || shared.error !== error;
    shared.status = value; shared.error = error;
    if (changed && ["conflict", "paused", "waiting-for-cloud"].includes(value)) {
      const o = activeOwner();
      try {
        const box = o.win.gBrowser.getNotificationBox(o.win.gBrowser.selectedBrowser);
        const buttons = value === "conflict" ? [
          { label: "Keep this device", callback() { o.api.setConfig({ ublockSyncResolution: "local" }); } },
          { label: "Use cloud", callback() { o.api.setConfig({ ublockSyncResolution: "remote" }); } }
        ] : [];
        box.appendNotification("zenarc-ublock-sync", { label: "ZenArcMod: uBlock sync " + value + ". " + error, priority: box.PRIORITY_WARNING_MEDIUM }, buttons)?.catch?.(() => {});
      } catch (_) {}
    }
    Services.prefs.setStringPref("zen-safe-close-internal.ublockSync.status", value + (error ? ": " + error : ""));
  }
  function save(state) { Services.prefs.setStringPref(STATE, JSON.stringify(state)); }
  function stateFor(uid) {
    let state;
    try { state = JSON.parse(Services.prefs.getStringPref(STATE, "null")); } catch (_) { throw Error("Invalid local sync state; restore the local state backup"); }
    // A changed account must never inherit revision ancestry from the old one.
    if (state && (!/^[a-f0-9]{32}$/.test(state.device) || !state.clock)) throw Error("Invalid local sync state");
    if (state && state.uid !== uid) throw Error("Mozilla account changed; disable sync and reset its local state before joining the new account");
    if (!state) { state = { uid, device: Services.uuid.generateUUID().toString().replace(/[{}-]/g, ""), clock: {} }; save(state); }
    return state;
  }
  async function hash(w, text) {
    const digest = await w.crypto.subtle.digest("SHA-256", new w.TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  }
  async function pack(w, record) {
    const stream = new w.Blob([JSON.stringify(record)]).stream().pipeThrough(new w.CompressionStream("gzip"));
    const bytes = new Uint8Array(await new w.Response(stream).arrayBuffer());
    const value = { schema: 1, gzip: w.btoa(Array.from(bytes, b => String.fromCharCode(b)).join("")) };
    if (JSON.stringify(value).length + KEY.length + 32 > 8192) throw Error("Compressed settings exceed Mozilla's 8 KB per-device item limit");
    return value;
  }
  async function unpack(w, value) {
    if (value?.schema !== 1 || typeof value.gzip !== "string" || value.gzip.length > 8192) throw Error("Invalid cloud snapshot");
    const bytes = Uint8Array.from(w.atob(value.gzip), ch => ch.charCodeAt(0));
    const reader = new w.Blob([bytes]).stream().pipeThrough(new w.DecompressionStream("gzip")).getReader();
    const chunks = []; let length = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; length += r.value.length;
      if (length > 1100000) throw Error("Cloud snapshot exceeds size limit"); chunks.push(r.value); }
    } finally { await reader.cancel(); }
    const record = JSON.parse(await new w.Blob(chunks).text());
    validate(record.data);
    if (!record.clock || Object.keys(record.clock).length > 32 || Object.entries(record.clock).some(([k, v]) => !/^[a-f0-9]{32}$/.test(k) || !Number.isSafeInteger(v) || v < 1)) throw Error("Invalid cloud revision");
    if (await hash(w, canonical(record.data)) !== record.digest) throw Error("Cloud snapshot checksum mismatch");
    return record;
  }
  async function connect(w, extension, Parent) {
    const page = new Parent.HiddenExtensionPage(extension, "tab");
    let browser;
    try { browser = await page.createBrowserElement(); } catch (e) { page.shutdown(); throw e; }
    const channel = "ZenArcUBlock:" + Services.uuid.generateUUID();
    const mm = browser.messageManager;
    let serial = 0;
    const origin = extension.baseURI.spec;
    const pending = new Map();
    const listener = msg => { const task = pending.get(msg.data.serial); if (!task) return;
      pending.delete(msg.data.serial); w.clearTimeout(task.timer);
      if (msg.data.error) task.reject(Error(msg.data.error)); else task.resolve(msg.data.result); };
    try {
    mm.addMessageListener(channel, listener);
    mm.loadFrameScript("data:application/javascript," + encodeURIComponent("(" + bridgeFrame.toString() + ")(" + JSON.stringify(origin) + "," + JSON.stringify(channel) + ")"), false);
    browser.loadURI(Services.io.newURI(origin + "settings.html"), { triggeringPrincipal: extension.principal });
    } catch (e) { page.shutdown(); throw e; }
    const call = (command, payload) => new Promise((resolve, reject) => {
      const id = ++serial, timer = w.setTimeout(() => { pending.delete(id); reject(Error("uBlock bridge timed out")); }, 30000);
      pending.set(id, { resolve, reject, timer }); mm.sendAsyncMessage(channel, { serial: id, command, payload });
    });
    let closed = false;
    const close = () => { if (closed) return; closed = true; for (const task of pending.values()) { w.clearTimeout(task.timer); task.reject(Error("Sync stopped")); }
      pending.clear(); mm.removeMessageListener(channel, listener); page.shutdown(); };
    return { call, close };
  }
  async function backup(state, data) {
    const path = PathUtils.join(PathUtils.profileDir, "zenarc-ublock-backups");
    await IOUtils.makeDirectory(path, { permissions: 0o700 });
    const file = PathUtils.join(path, Date.now() + "-" + state.device + ".json");
    await IOUtils.writeJSON(file, data, { tmpPath: file + ".tmp", permissions: 0o600 });
    await IOUtils.setPermissions(file, 0o600);
    return file;
  }
  async function restoreLastBackup() {
    if (activeOwner() || shared.busy) throw Error("Disable uBlock sync before restoring a backup");
    const state = JSON.parse(Services.prefs.getStringPref(STATE, "null"));
    if (!state?.lastBackup) throw Error("No local backup exists");
    const root = PathUtils.join(PathUtils.profileDir, "zenarc-ublock-backups");
    if (PathUtils.parent(state.lastBackup) !== root) throw Error("Invalid backup path");
    const next = validate(await IOUtils.readJSON(state.lastBackup));
    const { ExtensionParent: Parent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
    const extension = Parent.GlobalManager.getExtension(ID);
    if (!extension) throw Error("uBlock is not running");
    shared.busy = true;
    let bridge;
    try {
      bridge = await connect(win, extension, Parent);
      let expected;
      for (let attempt = 0; attempt < 20; attempt++) {
        try { expected = validate(await bridge.call("snapshot")); break; }
        catch (e) { if (!/not ready|Wrong extension/.test(e.message) || attempt === 19) throw e;
          await new Promise(resolve => win.setTimeout(resolve, 250)); }
      }
      // Preserve the current local state before restoring an older snapshot.
      state.recoveryBackup = await backup(state, expected); save(state);
      const result = await bridge.call("apply", { expected, next });
      if (canonical(settingsContent(result)) !== canonical(settingsContent(next))) throw Error("Backup restoration could not be verified");
      delete state.pending; save(state); status("backup-restored-sync-disabled");
    } finally { bridge?.close(); shared.busy = false; }
  }
  async function tick() {
    const owner = activeOwner();
    if (!owner || shared.busy) return;
    shared.busy = true;
    let bridge;
    try {
      const w = owner.win;
      const accountsModule = ChromeUtils.importESModule("resource://gre/modules/FxAccounts.sys.mjs");
      const fxAccounts = typeof accountsModule.getFxAccountsSingleton === "function"
        ? accountsModule.getFxAccountsSingleton() : accountsModule.fxAccounts;
      if (!fxAccounts || typeof fxAccounts.getSignedInUser !== "function") throw Error("Mozilla account service unavailable");
      const account = await fxAccounts.getSignedInUser();
      if (!account?.verified) { shared.fresh = false; status("waiting-for-Mozilla-login"); return; }
      if (!Services.prefs.getBoolPref("services.sync.engine.extension-storage", true) ||
          !Services.prefs.getBoolPref("webextensions.storage.sync.enabled", true)) { status("extension-storage-sync-disabled"); return; }
      if (!shared.fresh) { status("waiting-for-successful-Mozilla-sync"); return; }
      const state = stateFor(account.uid);
      if (state.pending && owner.api.config.ublockSyncResolution === "pause") throw Error("Previous apply did not finish; backup: " + state.pending);
      const { ExtensionParent: Parent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
      const extension = Parent.GlobalManager.getExtension(ID);
      if (!extension || extension.hasShutdown) { status("uBlock-not-running"); return; }
      const { extensionStorageSync: storage } = ChromeUtils.importESModule("resource://gre/modules/ExtensionStorageSync.sys.mjs");
      const all = await storage.get(extension, null), records = [];
      for (const [key, value] of Object.entries(all)) if (key.startsWith(KEY)) {
        if (!/^[a-f0-9]{32}$/.test(key.slice(KEY.length))) throw Error("Invalid cloud device ID");
        const record = await unpack(w, value);
        if (!record.clock[key.slice(KEY.length)]) throw Error("Missing device revision");
        record.semanticDigest = await hash(w, canonical(settingsContent(record.data)));
        records.push(record);
      }
      if (records.length > 32) throw Error("Too many cloud devices");
      const requestedResolution = owner.api.config.ublockSyncResolution;
      // An empty local Sync cache cannot establish that the account is empty:
      // it may simply not have downloaded the remote records yet. Never seed
      // from this device without an explicit choice by the user.
      if (!records.length && requestedResolution !== "local") {
        status("waiting-for-cloud", "Waiting for uBlock settings from Mozilla. For a new account, choose Keep this computer to initialize.");
        return;
      }
      bridge = await connect(w, extension, Parent);
      shared.bridge = bridge;
      // The frame script can arrive before settings.html loads.
      let data;
      for (let attempt = 0; attempt < 20; attempt++) {
        if (!activeOwner()) return;
        try { data = validate(await bridge.call("snapshot")); break; }
        catch (e) { if (!/not ready|Wrong extension/.test(e.message) || attempt === 19) throw e;
          await new Promise(resolve => w.setTimeout(resolve, 250)); }
      }
      const local = { data, digest: await hash(w, canonical(data)),
        semanticDigest: await hash(w, canonical(settingsContent(data))) };
      // Old checkpoints stored only the full digest, including uBO version.
      // Recover the semantic baseline from the matching authenticated record.
      if (state.digest && !state.semanticDigest) {
        const baseline = records.find(record => record.digest === state.digest);
        if (baseline) state.semanticDigest = baseline.semanticDigest;
        else if (state.digest === local.digest) state.semanticDigest = local.semanticDigest;
        else throw Error("Cannot safely migrate prior sync state; prior cloud revision unavailable");
      }
      // A device without an accepted baseline must import the remote head.
      // Even a stale local-resolution preference cannot promote its defaults.
      const resolution = !state.digest && records.length ? "pause" : requestedResolution;
      const plan = reconcile(local, state, records, resolution);
      if (plan.action === "conflict") { status("conflict", "Choose a version in ZenArcMod > uBlock Origin sync. For multiple conflicting cloud versions, choose local on the device to keep."); return; }
      const currentAccount = await fxAccounts.getSignedInUser();
      if (!activeOwner() || currentAccount?.uid !== account.uid) return;
      let record = plan.record;
      // Check quotas before making any local changes, including explicit resolution.
      const { semanticDigest: ignoredDigest, ...wireRecord } = record;
      const packed = await pack(w, wireRecord);
      if (plan.action.startsWith("apply")) {
        state.pending = await backup(state, data); state.lastBackup = state.pending; save(state);
        status("applying-cloud-settings");
        const result = validate(await bridge.call("apply", { expected: data, next: record.data }));
        if (await hash(w, canonical(settingsContent(result))) !== record.semanticDigest) throw Error("Applied settings differ from the snapshot; sync paused, local backup retained");
        delete state.pending;
      }
      if (plan.action === "publish" || plan.action === "apply-publish") {
        // Recheck a deliberately initialized empty cache before writing. A
        // remote record might have arrived while the snapshot was collected.
        if (!records.length) {
          const latest = await storage.get(extension, null);
          if (Object.keys(latest).some(key => key.startsWith(KEY))) {
            status("waiting-for-cloud", "Cloud settings arrived; retrying before initialization.");
            return;
          }
        }
        if (!activeOwner() || (await fxAccounts.getSignedInUser())?.uid !== account.uid) return;
        await storage.set(extension, { [KEY + state.device]: packed });
        shared.queued = true;
      }
      delete state.pending; state.digest = record.digest; state.semanticDigest = record.semanticDigest; state.clock = record.clock; save(state);
      if (requestedResolution !== "pause") owner.api.setConfig({ ublockSyncResolution: "pause" });
      status(shared.queued ? "queued-for-Mozilla-sync" : "up-to-date");
    } catch (e) { status("paused", String(e.message || e)); }
    finally { try { bridge?.close(); } catch (_) {} shared.bridge = null; shared.busy = false; }
  }
  function refresh() {
    const active = activeOwner();
    if (!active) {
      if (shared.timer) { shared.clearInterval(shared.timer); shared.timer = null; }
      try { shared.bridge?.close(); } catch (_) {}
      shared.fresh = false; status("disabled"); return;
    }
    if (!shared.timer) {
      const timers = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
      shared.clearInterval = timers.clearInterval;
      shared.timer = timers.setInterval(tick, 30000);
    }
    void tick();
  }
  if (!shared.observer) {
    shared.observer = { observe(_, topic) {
      if (topic === "weave:service:sync:finish") { const { Weave } = ChromeUtils.importESModule("resource://services-sync/main.sys.mjs");
        shared.fresh = Weave.Status.sync === "success.sync" && Weave.Service.engineManager.get("extension-storage")?.enabled === true &&
          (!Weave.Status.engines["extension-storage"] || Weave.Status.engines["extension-storage"] === "success.engine");
        if (shared.fresh) shared.queued = false;
        void tick(); }
      else { shared.fresh = false; try { shared.bridge?.close(); } catch (_) {} status("waiting-for-Mozilla-login"); }
    } };
    for (const topic of ["weave:service:sync:finish", "fxaccounts:onlogout", "fxaccounts:onlogin"]) Services.obs.addObserver(shared.observer, topic);
  }
  const original = api.uninstall;
  function destroy() {
    if (stopped) return; stopped = true;
    shared.owners.delete(owner);
    win.removeEventListener("ZenSafeCloseConfigChanged", refresh);
    win.removeEventListener("unload", destroy);
    if (api.uninstall === uninstall) api.uninstall = original;
    if (win.__zenSafeCloseUBlockSync?.destroy === destroy) delete win.__zenSafeCloseUBlockSync;
    refresh();
    if (!shared.owners.size) {
      for (const topic of ["weave:service:sync:finish", "fxaccounts:onlogout", "fxaccounts:onlogin"]) Services.obs.removeObserver(shared.observer, topic);
      shared.observer = null;
    }
  }
  function uninstall() { destroy(); return original.call(api); }
  api.uninstall = uninstall;
  win.addEventListener("ZenSafeCloseConfigChanged", refresh);
  win.addEventListener("unload", destroy, { once: true });
  win.__zenSafeCloseUBlockSync = { destroy, sync: tick, restoreLastBackup,
    get status() { return { state: shared.status, error: shared.error, busy: shared.busy }; } };
  refresh();
})();
