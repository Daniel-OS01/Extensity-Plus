const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { loadBrowserScript } = require("./helpers/load-browser-script");

const jsDir = path.resolve(__dirname, "../js");
const EXTENSION_ID = "work-ext";
const SITE = "https://work.example/";

// Every stub replies through setImmediate, so enough turns let all pending work finish.
async function settle() {
  for (let turn = 0; turn < 100; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function createArea(store) {
  return {
    get(keys, callback) {
      const names = keys === null
        ? Object.keys(store)
        : (Array.isArray(keys) ? keys : (typeof keys === "string" ? [keys] : Object.keys(keys)));
      const defaults = keys && typeof keys === "object" && !Array.isArray(keys) ? keys : {};
      const result = { ...defaults };
      names.forEach((name) => {
        if (name in store) result[name] = store[name];
      });
      const copy = JSON.parse(JSON.stringify(result));
      setImmediate(() => callback(copy));
    },
    remove(keys, callback) {
      [].concat(keys).forEach((key) => { delete store[key]; });
      setImmediate(() => { if (callback) callback(); });
    },
    set(values, callback) {
      Object.assign(store, JSON.parse(JSON.stringify(values)));
      setImmediate(() => { if (callback) callback(); });
    }
  };
}

// A browser whose storage and extensions outlive the service workers started in it.
function createBrowser(syncOptions) {
  const browser = {
    alarms: [],
    disableCalls: 0,
    getAllCalls: 0,
    extension: {
      enabled: false, icons: [], id: EXTENSION_ID, mayDisable: true, name: "Work", type: "extension"
    },
    local: {
      urlRules: [{
        active: true, disableIds: [], enableIds: [EXTENSION_ID], id: "rule-1",
        matchMethod: "wildcard", name: "Work", urlPattern: "*://work.example/*"
      }]
    },
    session: {},
    sync: { ...syncOptions }
  };

  browser.startWorker = function() {
    const listeners = {};
    const event = (name) => ({ addListener(listener) { listeners[name] = listener; } });
    let managementGate = null;
    const timers = new Map();
    let nextTimer = 1;
    const chrome = {
      alarms: {
        clear(name, callback) { if (callback) callback(true); },
        create(name) { browser.alarms.push(name); },
        get(name, callback) { callback(null); },
        onAlarm: event("alarm")
      },
      management: {
        getAll(callback) {
          browser.getAllCalls += 1;
          const extensions = [{ ...browser.extension }];
          // Include other-ext if it exists in browser.local
          if (browser.local.otherExt) {
            extensions.push({ ...browser.local.otherExt });
          }
          const reply = () => callback(extensions);
          if (managementGate) { managementGate.then(reply); } else { setImmediate(reply); }
        },
        onDisabled: event("disabled"),
        onEnabled: event("enabled"),
        setEnabled(id, enabled, callback) {
          if (id === EXTENSION_ID) {
            browser.extension.enabled = enabled;
            if (!enabled) browser.disableCalls += 1;
          } else if (id === "other-ext") {
            if (browser.local.otherExt) {
              browser.local.otherExt.enabled = enabled;
            }
          }
          listeners[enabled ? "enabled" : "disabled"]();
          callback();
        }
      },
      runtime: { getManifest: () => ({ version: "0.0.0" }), id: "self", lastError: null },
      storage: {
        local: createArea(browser.local),
        onChanged: event("storageChanged"),
        session: createArea(browser.session),
        sync: createArea(browser.sync)
      },
      tabs: {
        onRemoved: event("removed"),
        onReplaced: event("replaced"),
        onUpdated: event("updated")
      }
    };
    const self = {};
    const globals = {
      chrome,
      clearTimeout(id) { timers.delete(id); },
      importScripts(...files) {
        files.forEach((file) => loadBrowserScript(path.join(jsDir, file), globals));
      },
      self,
      setTimeout(callback, delay) {
        const id = nextTimer++;
        timers.set(id, { callback, delay });
        return id;
      }
    };
    loadBrowserScript(path.join(jsDir, "background.js"), globals);

    const runEvaluations = () => {
      [...timers].filter(([, timer]) => timer.delay === 300).forEach(([id, timer]) => {
        timers.delete(id);
        timer.callback();
      });
    };
    return {
      async alarm(name) { listeners.alarm({ name }); await settle(); },
      blockManagement() {
        let release;
        managementGate = new Promise((resolve) => { release = resolve; });
        return () => { managementGate = null; release(); };
      },
      async close(...tabIds) {
        tabIds.forEach((tabId) => listeners.removed(tabId, {}));
        await settle();
      },
      navigate(tabId, url) { listeners.updated(tabId, { status: "complete" }, { id: tabId, url }); },
      async open(tabId, url) { this.navigate(tabId, url); runEvaluations(); await settle(); },
      async replace(addedTabId, removedTabId) {
        listeners.replaced(addedTabId, removedTabId);
        await settle();
      },
      runEvaluations
    };
  };
  return browser;
}

test("closing a tab disables its rule's extension after the service worker restarted", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  await browser.startWorker().open(1, SITE);
  assert.equal(browser.extension.enabled, true);

  await browser.startWorker().close(1);
  assert.equal(browser.extension.enabled, false);
  assert.deepEqual(browser.session, {});
});

test("closing a tab keeps an extension another open tab needs until the last one closes", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.open(2, `${SITE}other`);

  await worker.close(1);
  assert.equal(browser.extension.enabled, true);
  await worker.close(2);
  assert.equal(browser.extension.enabled, false);
});

test("closing all matching tabs at once disables the extension exactly once", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.open(2, SITE);

  await worker.close(1, 2);
  assert.equal(browser.extension.enabled, false);
  assert.equal(browser.disableCalls, 1);
  assert.equal(browser.local.eventHistory.filter((entry) => entry.action === "url_rule_close").length, 1);
});

test("the rule timeout is scheduled only when the last matching tab closes", async () => {
  const browser = createBrowser({ urlRuleTimeoutMinutes: 5 });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.open(2, SITE);

  await worker.close(1);
  assert.equal(browser.alarms.length, 0);
  await worker.close(2);
  assert.equal(browser.alarms.length, 1);
  await worker.alarm(browser.alarms[0]);
  assert.equal(browser.extension.enabled, false);
});

test("a rule timeout alarm keeps an extension that a tab opened meanwhile needs", async () => {
  const browser = createBrowser({ urlRuleTimeoutMinutes: 5 });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.close(1);
  await worker.open(2, SITE);

  await browser.startWorker().alarm(browser.alarms[0]);
  assert.equal(browser.extension.enabled, true);
  assert.deepEqual(browser.local.urlRuleTimeoutQueue, []);

  await worker.close(2);
  await worker.alarm(browser.alarms[1]);
  assert.equal(browser.extension.enabled, false);
});

test("a tab closed before its debounced evaluation is neither recorded nor applied", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  worker.navigate(1, SITE);
  await worker.close(1);
  worker.runEvaluations();
  await settle();

  assert.equal(browser.extension.enabled, false);
  assert.deepEqual(browser.session, {});
});

test("a tab closed while its evaluation loads state is neither recorded nor applied", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  const release = worker.blockManagement();
  worker.navigate(1, SITE);
  worker.runEvaluations();
  await worker.close(1);
  release();
  await settle();

  assert.equal(browser.extension.enabled, false);
  assert.deepEqual(browser.session, {});
});

test("a discarded tab keeps its rule application under its new tab id", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  await browser.startWorker().open(1, SITE);
  await browser.startWorker().replace(2, 1);
  assert.deepEqual(Object.keys(browser.session), ["ruleTab:2"]);

  await browser.startWorker().close(2);
  assert.equal(browser.extension.enabled, false);
});

test("leaving the rule's site drops the tab's rule application", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.open(2, SITE);
  assert.deepEqual(Object.keys(browser.session), ["ruleTab:1", "ruleTab:2"]);
  await worker.open(1, "https://other.example/");
  await worker.open(2, "chrome://settings/");
  assert.deepEqual(browser.session, {});
  assert.equal(browser.extension.enabled, false);
});

test("a navigation that matches no rule does not load the extensions", async () => {
  const browser = createBrowser({ cacheManagementItems: false });
  const worker = browser.startWorker();
  await settle();
  const before = browser.getAllCalls;
  await worker.open(1, "https://other.example/");
  assert.equal(browser.getAllCalls, before);

  await worker.open(1, SITE);
  assert.ok(browser.getAllCalls > before);
  assert.equal(browser.extension.enabled, true);
});

test("verbose history still records an evaluation that matches no rule", async () => {
  const browser = createBrowser({ debugHistoryVerbose: true });
  await browser.startWorker().open(1, "https://other.example/");
  const records = browser.local.eventHistory.filter((entry) => entry.action === "url_rule_evaluation");
  assert.deepEqual(records.map((entry) => entry.result), ["no_match"]);
});

test("same-tab navigation to a non-matching URL disables the rule's extension", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  assert.equal(browser.extension.enabled, true);

  // Navigate to a URL that doesn't match the rule
  await worker.open(1, "https://other.example/");
  assert.equal(browser.extension.enabled, false);
});

test("same-tab navigation to a different matching rule updates the extension", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  browser.local.urlRules = [{
    active: true, disableIds: [], enableIds: [EXTENSION_ID], id: "rule-1",
    matchMethod: "wildcard", name: "Work", urlPattern: "*://work.example/*"
  }, {
    active: true, disableIds: [], enableIds: ["other-ext"], id: "rule-2",
    matchMethod: "wildcard", name: "Other", urlPattern: "*://other.example/*"
  }];
  const otherExt = { enabled: false, icons: [], id: "other-ext", mayDisable: true, name: "Other", type: "extension" };
  browser.local.otherExt = otherExt;
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  assert.equal(browser.extension.enabled, true);
  assert.equal(otherExt.enabled, false);

  // Navigate to URL matching the other rule
  await worker.open(1, "https://other.example/");
  assert.equal(browser.extension.enabled, false);
  assert.equal(otherExt.enabled, true);
});

test("same-tab navigation with no matching rule clears the tab's rule application", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: false });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  assert.ok(browser.session["ruleTab:1"]);

  await worker.open(1, "https://other.example/");
  assert.deepEqual(browser.session, {});
  assert.equal(browser.extension.enabled, true);
  assert.deepEqual(browser.alarms, []);
});

test("navigation releases a shared extension only after the last matching tab leaves", async () => {
  const browser = createBrowser({ urlRuleDisableOnClose: true });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.open(2, SITE);
  await worker.open(1, "https://other.example/");
  assert.equal(browser.extension.enabled, true);
  await worker.open(2, "https://other.example/");
  assert.equal(browser.extension.enabled, false);
  assert.equal(browser.disableCalls, 1);
});

test("navigation honors the timeout and keeps extensions required by the next page", async () => {
  const browser = createBrowser({ urlRuleTimeoutMinutes: 5 });
  const worker = browser.startWorker();
  await worker.open(1, SITE);
  await worker.open(1, SITE + "next");
  assert.deepEqual(browser.alarms, []);
  await worker.open(1, "https://other.example/");
  assert.equal(browser.extension.enabled, true);
  assert.equal(browser.alarms.length, 1);
  await worker.alarm(browser.alarms[0]);
  assert.equal(browser.extension.enabled, false);
});
