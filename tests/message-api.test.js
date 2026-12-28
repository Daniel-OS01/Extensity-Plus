const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { loadBrowserScript } = require("./helpers/load-browser-script");
const { createDevice, settle } = require("./helpers/sync-sim");

const repoRoot = path.resolve(__dirname, "..");
const backgroundSource = fs.readFileSync(path.join(repoRoot, "js/background.js"), "utf8");

// All message types the handleMessage switch must handle
const EXPECTED_MESSAGE_TYPES = [
  "APPLY_PROFILE",
  "CLEAR_ACTIVITY_LOG",
  "EXPORT_BACKUP",
  "GET_EXTENSION_METADATA",
  "GET_STATE",
  "IMPORT_BACKUP",
  "OPEN_DASHBOARD",
  "PIN_EXTENSION_TO_TOOLBAR",
  "SAVE_ALIAS",
  "SAVE_GROUPS",
  "SAVE_OPTIONS",
  "SAVE_PROFILES",
  "SAVE_URL_RULES",
  "SET_EXTENSION_STATE",
  "DELETE_DRIVE_FILE",
  "GET_DRIVE_SYNC_STATUS",
  "PREVIEW_DRIVE_SYNC",
  "RESTORE_DRIVE_SYNC_BACKUP",
  "SELECT_DRIVE_SYNC_FILE",
  "RESOLVE_DRIVE_CONFLICT",
  "SYNC_DRIVE",
  "TOGGLE_ALL",
  "UNDO_LAST",
  "UNINSTALL_EXTENSION",
  "UPDATE_EXTENSION_PROFILE_MEMBERSHIP",
  "UPDATE_EXTENSION_TOOLBAR_PINNED"
];

// Operation context source values attributed to mutations
const VALID_CONTEXT_SOURCES = ["manual", "bulk", "profile", "rule", "undo", "import"];

function createChromeStub(overrides = {}) {
  const stub = {
    alarms: {
      clear() {},
      create() {},
      onAlarm: { addListener() {} }
    },
    commands: {
      onCommand: { addListener() {} }
    },
    contextMenus: {
      create() {},
      onClicked: { addListener() {} },
      removeAll() {}
    },
    debugger: {
      attach(target, version, callback) { callback(); },
      detach(target, callback) { callback(); },
      sendCommand(target, method, params, callback) {
        callback({});
      }
    },
    management: {
      onInstalled: { addListener() {} }
    },
    permissions: {
      contains(permissionObject, callback) {
        callback(false);
      }
    },
    notifications: {
      clear() {},
      create() {}
    },
    runtime: {
      getManifest() { return { version: "2.0.0" }; },
      id: "runtime-extension",
      lastError: null,
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} },
      onStartup: { addListener() {} }
    },
    tabs: {
      create() {},
      get() {},
      onActivated: { addListener() {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      query() {},
      remove() {},
      sendMessage() {},
      update() {}
    },
    webNavigation: {
      onHistoryStateUpdated: { addListener() {} }
    }
  };

  return {
    ...stub,
    ...overrides
  };
}

function loadBackground(options = {}) {
  const storageOverrides = options.storageOverrides || {};
  const urlRulesOverrides = options.urlRulesOverrides || {};
  return loadBrowserScript(path.join(repoRoot, "js/background.js"), {
    chrome: createChromeStub(options.chromeOverrides),
    fetch: async function() { throw new Error("Unexpected fetch in unit test."); },
    importScripts() {},
    self: {
      ExtensityDriveSync: {},
      ExtensityHistory: {},
      ExtensityImportExport: {},
      ExtensityLogger: {
        debug() {}, info() {}, warn() {}, error() {},
        getLevel() { return "warn"; }, setLevel() {},
        loadLevel(cb) { if (cb) cb("warn"); }, subscribe() {},
        getEntries() { return []; }, clearEntries() {},
        readShared(cb) { if (cb) cb([]); }, clearShared() {},
        LEVELS: ["none", "error", "warn", "info", "debug"]
      },
      ExtensityMigrations: {
        migrateLegacyLocalStorage: async function() { return false; },
        migratePopupListStyle: async function() { return false; },
        migrateTo2_0_0: async function() { return false; }
      },
      ExtensityReminders: {},
      ExtensityStorage: {
        clone(value) { return JSON.parse(JSON.stringify(value)); },
        makeId(prefix) { return `${prefix}-stub`; },
        uniqueArray(items) { return Array.from(new Set(items || [])); },
        ...storageOverrides
      },
      ExtensityUrlRules: {
        ...urlRulesOverrides
      }
    }
  });
}

function normalize(value) {
  return JSON.parse(JSON.stringify(value));
}

// --- Module load ---

test("background module loads without runtime errors", () => {
  assert.doesNotThrow(() => loadBackground(), "js/background.js must load without throwing");
});

test("background module exposes ExtensityBackground namespace on self", () => {
  const root = loadBackground();
  assert.ok(root.ExtensityBackground, "ExtensityBackground must be exported on self");
  assert.equal(typeof root.ExtensityBackground, "object");
});

// --- Exported API surface ---

test("ExtensityBackground exposes all required exported functions", () => {
  const root = loadBackground();
  const api = root.ExtensityBackground;
  const requiredFunctions = [
    "normalizeExtensions",
    "parseChromeWebStoreHtml",
    "buildFallbackMetadata",
    "buildGenericStoreUrl",
    "defaultCategoryForInstallType",
    "firstDescriptionLine",
    "normalizeStoreUrl"
  ];
  for (const fn of requiredFunctions) {
    assert.equal(
      typeof api[fn],
      "function",
      `ExtensityBackground.${fn} must be a function — check that it is added to the root.ExtensityBackground export object`
    );
  }
});

test("toolbar pin automation expression supports switch buttons and pointer coordinates", () => {
  const root = loadBackground();
  const expression = root.ExtensityBackground.buildToolbarPinAutomationExpression(false);

  assert.match(expression, /button\[role="switch"\]/);
  assert.match(expression, /pointerReady/);
  assert.match(expression, /getBoundingClientRect/);
});

// --- Static contract: message type coverage ---

test("all expected message type strings are handled in background.js handleMessage switch", () => {
  for (const type of EXPECTED_MESSAGE_TYPES) {
    assert.ok(
      backgroundSource.includes(`"${type}"`),
      `Message type "${type}" must appear in background.js — ` +
      `if this is a new type, add a case for it in the handleMessage switch`
    );
  }
});

test("handleMessage switch has a default branch that throws for unknown types", () => {
  assert.ok(
    backgroundSource.includes("Unsupported message type"),
    "handleMessage must throw on unknown types — the default branch with 'Unsupported message type' appears to be missing"
  );
});

// --- Static contract: operation context sources ---

test("all valid operation context source values appear in background.js", () => {
  for (const source of VALID_CONTEXT_SOURCES) {
    assert.ok(
      backgroundSource.includes(`"${source}"`),
      `Context source "${source}" must appear in background.js — ` +
      `check that history logging and mutation paths use this source value`
    );
  }
});

// --- normalizeExtensions ---

function makeRawExt(overrides = {}) {
  return {
    description: "A test extension",
    enabled: true,
    homepageUrl: "",
    icons: [],
    id: "test-ext",
    installType: "normal",
    mayDisable: true,
    name: "Test Extension",
    optionsUrl: "",
    type: "extension",
    version: "1.0.0",
    ...overrides
  };
}

function makeState() {
  return {
    localState: {
      aliases: {},
      groups: {},
      installFirstSeenAt: {},
      recentlyUsed: [],
      toolbarPins: [],
      usageCounters: {}
    },
    profiles: { map: { __always_on: [], __favorites: [] } }
  };
}

test("normalizeExtensions preserves the extension version field", () => {
  const root = loadBackground();
  const result = root.ExtensityBackground.normalizeExtensions(
    [makeRawExt({ version: "3.1.4" })],
    makeState()
  );
  assert.equal(result[0].version, "3.1.4");
});

test("normalizeExtensions marks hosted_app and packaged_app types as isApp:true", () => {
  const root = loadBackground();
  for (const type of ["hosted_app", "packaged_app"]) {
    const result = root.ExtensityBackground.normalizeExtensions(
      [makeRawExt({ id: `app-${type}`, type })],
      makeState()
    );
    assert.equal(result[0].isApp, true, `type "${type}" must be isApp:true`);
  }
});

test("normalizeExtensions marks extension type as isApp:false", () => {
  const root = loadBackground();
  const result = root.ExtensityBackground.normalizeExtensions(
    [makeRawExt({ type: "extension" })],
    makeState()
  );
  assert.equal(result[0].isApp, false);
});

test("normalizeExtensions applies alias from localState when present", () => {
  const root = loadBackground();
  const result = root.ExtensityBackground.normalizeExtensions(
    [makeRawExt({ id: "aliased-ext", name: "Original Name" })],
    {
      localState: {
        aliases: { "aliased-ext": "My Custom Name" },
        groups: {},
        recentlyUsed: [],
        usageCounters: {}
      },
      profiles: { map: { __always_on: [], __favorites: [] } }
    }
  );
  assert.equal(result[0].alias, "My Custom Name");
});

test("normalizeExtensions marks always-on extensions correctly", () => {
  const root = loadBackground();
  const result = root.ExtensityBackground.normalizeExtensions(
    [makeRawExt({ id: "pinned-ext" })],
    {
      localState: { aliases: {}, groups: {}, recentlyUsed: [], usageCounters: {} },
      profiles: { map: { __always_on: ["pinned-ext"], __favorites: [] } }
    }
  );
  assert.equal(result[0].alwaysOn, true);
});

test("normalizeExtensions marks toolbar pinned extensions from local state", () => {
  const root = loadBackground();
  const result = root.ExtensityBackground.normalizeExtensions(
    [makeRawExt({ id: "toolbar-ext" })],
    {
      localState: {
        aliases: {},
        groups: {},
        installFirstSeenAt: { "toolbar-ext": 12345 },
        recentlyUsed: [],
        toolbarPins: ["toolbar-ext"],
        usageCounters: {}
      },
      profiles: { map: { __always_on: [], __favorites: [] } }
    }
  );
  assert.equal(result[0].toolbarPinned, true);
  assert.equal(result[0].installedAt, 12345);
});

test("management onInstalled stores installFirstSeenAt for new items immediately", async () => {
  let managementInstalledListener = null;
  const savedLocalStates = [];
  const fixedNow = 1700000000000;

  loadBrowserScript(path.join(repoRoot, "js/background.js"), {
    Date: class extends Date {
      static now() {
        return fixedNow;
      }
    },
    chrome: createChromeStub({
      management: {
        onInstalled: {
          addListener(listener) {
            managementInstalledListener = listener;
          }
        }
      }
    }),
    fetch: async function() { throw new Error("Unexpected fetch in unit test."); },
    importScripts() {},
    self: {
      ExtensityDriveSync: {},
      ExtensityHistory: {},
      ExtensityImportExport: {},
      ExtensityLogger: {
        debug() {}, info() {}, warn() {}, error() {},
        getLevel() { return "warn"; }, setLevel() {},
        loadLevel(cb) { if (cb) cb("warn"); }, subscribe() {},
        getEntries() { return []; }, clearEntries() {},
        readShared(cb) { if (cb) cb([]); }, clearShared() {},
        LEVELS: ["none", "error", "warn", "info", "debug"]
      },
      ExtensityMigrations: {
        migrateLegacyLocalStorage: async function() { return false; },
        migratePopupListStyle: async function() { return false; },
        migrateTo2_0_0: async function() { return false; }
      },
      ExtensityReminders: {},
      ExtensityStorage: {
        clone(value) { return JSON.parse(JSON.stringify(value)); },
        loadLocalState: async function() {
          return { installFirstSeenAt: { existing: 25 } };
        },
        saveLocalState: async function(patch) {
          savedLocalStates.push(JSON.parse(JSON.stringify(patch)));
        },
        uniqueArray(items) { return Array.from(new Set(items || [])); }
      },
      ExtensityUrlRules: {}
    }
  });

  assert.equal(typeof managementInstalledListener, "function");

  managementInstalledListener({ id: "new-ext", type: "extension" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(JSON.parse(JSON.stringify(savedLocalStates)), [
    {
      installFirstSeenAt: {
        existing: 25,
        "new-ext": fixedNow
      }
    }
  ]);
});

test("CLEAR_ACTIVITY_LOG empties eventHistory and the diagnostic log, then returns state", async () => {
  let messageListener = null;
  let localState = {
    eventHistory: [{ id: "h1", event: "enabled", timestamp: 1 }, { id: "h2", event: "disabled", timestamp: 2 }],
    installFirstSeenAt: { "ext-a": 1 }
  };
  const savedPatches = [];
  const loggerCalls = [];
  const root = loadBrowserScript(path.join(repoRoot, "js/background.js"), {
    chrome: createChromeStub({
      management: {
        getAll(callback) { callback([]); },
        onInstalled: { addListener() {} }
      },
      runtime: {
        getManifest() { return { version: "2.0.0" }; },
        id: "runtime-extension",
        lastError: null,
        onInstalled: { addListener() {} },
        onMessage: { addListener(listener) { messageListener = listener; } },
        onStartup: { addListener() {} }
      }
    }),
    fetch: async function() { throw new Error("Unexpected fetch in unit test."); },
    importScripts() {},
    self: {
      ExtensityDriveSync: {},
      ExtensityHistory: {},
      ExtensityImportExport: {},
      ExtensityLogger: {
        debug() {}, info() {}, warn() {}, error() {},
        getLevel() { return "warn"; }, setLevel() {},
        loadLevel(cb) { if (cb) cb("warn"); }, subscribe() {},
        getEntries() { return []; },
        clearEntries() { loggerCalls.push("clearEntries"); },
        readShared(cb) { if (cb) cb([]); },
        clearShared() { loggerCalls.push("clearShared"); },
        LEVELS: ["none", "error", "warn", "info", "debug"]
      },
      ExtensityMigrations: {
        migrateLegacyLocalStorage: async function() { return false; },
        migratePopupListStyle: async function() { return false; },
        migrateTo2_0_0: async function() { return false; }
      },
      ExtensityReminders: {},
      ExtensityStorage: {
        clone(value) { return JSON.parse(JSON.stringify(value)); },
        loadLocalState: async function() { return JSON.parse(JSON.stringify(localState)); },
        loadProfiles: async function() { return { map: {}, meta: {} }; },
        loadSyncOptions: async function() { return {}; },
        saveLocalState: async function(patch) {
          savedPatches.push(JSON.parse(JSON.stringify(patch)));
          localState = { ...localState, ...patch };
        },
        uniqueArray(items) { return Array.from(new Set(items || [])); }
      },
      ExtensityUrlRules: {}
    }
  });

  assert.ok(root.ExtensityBackground, "background must load");
  assert.equal(typeof messageListener, "function");
  const response = await new Promise((resolve) => {
    messageListener({ type: "CLEAR_ACTIVITY_LOG" }, {}, resolve);
  });

  assert.equal(response.ok, true, response.error);
  assert.deepEqual(savedPatches.filter((patch) => "eventHistory" in patch), [{ eventHistory: [] }]);
  assert.deepEqual(normalize(response.payload.state.localState.eventHistory), []);
  assert.deepEqual(loggerCalls.sort(), ["clearEntries", "clearShared"]);
});

test("pinExtensionToToolbar attempts pointer input before DOM click fallback and closes temporary tabs on success", async () => {
  const attachCalls = [];
  const commandCalls = [];
  const createdTabs = [];
  const detachedTargets = [];
  const removedTabs = [];
  let evaluateCount = 0;
  const root = loadBackground({
    chromeOverrides: {
      debugger: {
        attach(target, version, callback) {
          attachCalls.push({ target: { ...target }, version });
          callback();
        },
        detach(target, callback) {
          detachedTargets.push({ ...target });
          callback();
        },
        sendCommand(target, method, params, callback) {
          commandCalls.push({
            method,
            params: params ? JSON.parse(JSON.stringify(params)) : null,
            target: { ...target }
          });
          if (method === "Input.dispatchMouseEvent") {
            callback({});
            return;
          }
          if (method !== "Runtime.evaluate") {
            callback({});
            return;
          }

          evaluateCount += 1;
          if (evaluateCount === 1) {
            callback({ result: { value: {
              clicked: false,
              found: true,
              isPinned: false,
              pointerReady: true,
              pointerX: 120,
              pointerY: 260,
              stateKnown: true
            } } });
            return;
          }
          if (evaluateCount === 2) {
            callback({ result: { value: {
              clicked: false,
              found: true,
              isPinned: false,
              pointerReady: true,
              pointerX: 120,
              pointerY: 260,
              stateKnown: true
            } } });
            return;
          }
          if (evaluateCount === 3) {
            callback({ result: { value: {
              clicked: true,
              found: true,
              isPinned: false,
              pointerReady: true,
              pointerX: 120,
              pointerY: 260,
              stateKnown: true
            } } });
            return;
          }
          callback({ result: { value: {
            clicked: false,
            found: true,
            isPinned: true,
            pointerReady: true,
            pointerX: 120,
            pointerY: 260,
            stateKnown: true
          } } });
        }
      },
      tabs: {
        create(details, callback) {
          createdTabs.push(JSON.parse(JSON.stringify(details)));
          callback({ active: false, id: 55, status: "loading", url: details.url });
        },
        get(tabId, callback) {
          callback({ active: false, id: tabId, status: "complete", url: createdTabs[0].url });
        },
        query(queryInfo, callback) {
          callback([]);
        },
        remove(tabId, callback) {
          removedTabs.push(tabId);
          callback();
        },
        update(tabId, updateProperties, callback) {
          callback({ active: !!updateProperties.active, id: tabId, status: "complete", url: createdTabs[0].url });
        }
      }
    }
  });

  const result = await root.ExtensityBackground.pinExtensionToToolbar({ extensionId: "ext-1" });

  assert.deepEqual(createdTabs, [
    {
      active: false,
      url: root.ExtensityBackground.buildManageExtensionUrl("ext-1")
    }
  ]);
  assert.deepEqual(attachCalls, [
    {
      target: { tabId: 55 },
      version: "1.3"
    }
  ]);
  assert.deepEqual(commandCalls.map((entry) => entry.method), [
    "Runtime.evaluate",
    "Input.dispatchMouseEvent",
    "Input.dispatchMouseEvent",
    "Input.dispatchMouseEvent",
    "Runtime.evaluate",
    "Runtime.evaluate",
    "Runtime.evaluate"
  ]);
  assert.deepEqual(commandCalls.slice(1, 4).map((entry) => entry.params.type), [
    "mouseMoved",
    "mousePressed",
    "mouseReleased"
  ]);
  assert.deepEqual(detachedTargets, [{ tabId: 55 }]);
  assert.deepEqual(removedTabs, [55]);
  assert.deepEqual(normalize(result), {
    result: "pinned",
    tabId: 55,
    url: root.ExtensityBackground.buildManageExtensionUrl("ext-1")
  });
});

test("pinExtensionToToolbar skips clicking when the toolbar pin is already enabled", async () => {
  const commandCalls = [];
  const detachedTargets = [];
  const removedTabs = [];
  let evaluateCount = 0;
  const root = loadBackground({
    chromeOverrides: {
      debugger: {
        attach(target, version, callback) {
          callback();
        },
        detach(target, callback) {
          detachedTargets.push({ ...target });
          callback();
        },
        sendCommand(target, method, params, callback) {
          commandCalls.push(method);
          if (method !== "Runtime.evaluate") {
            callback({});
            return;
          }
          evaluateCount += 1;
          callback({ result: { value: { clicked: false, found: true, isPinned: true, stateKnown: true } } });
        }
      },
      tabs: {
        create(details, callback) {
          callback({ active: false, id: 77, status: "complete", url: details.url });
        },
        get(tabId, callback) {
          callback({ active: false, id: tabId, status: "complete", url: root.ExtensityBackground.buildManageExtensionUrl("ext-2") });
        },
        query(queryInfo, callback) {
          callback([]);
        },
        remove(tabId, callback) {
          removedTabs.push(tabId);
          callback();
        },
        update(tabId, updateProperties, callback) {
          callback({ active: !!updateProperties.active, id: tabId, status: "complete", url: root.ExtensityBackground.buildManageExtensionUrl("ext-2") });
        }
      }
    }
  });

  const result = await root.ExtensityBackground.pinExtensionToToolbar({ extensionId: "ext-2" });

  assert.equal(evaluateCount, 1);
  assert.deepEqual(commandCalls, ["Runtime.evaluate"]);
  assert.deepEqual(detachedTargets, [{ tabId: 77 }]);
  assert.deepEqual(removedTabs, [77]);
  assert.deepEqual(normalize(result), {
    result: "already_pinned",
    tabId: 77,
    url: root.ExtensityBackground.buildManageExtensionUrl("ext-2")
  });
});

test("pinExtensionToToolbar falls back to the browser details page when debugger attach fails", async () => {
  const createdTabs = [];
  const updatedTabs = [];
  const removedTabs = [];
  const root = loadBackground({
    chromeOverrides: {
      debugger: {
        attach() {
          throw new Error("attach failed");
        },
        detach(target, callback) {
          callback();
        },
        sendCommand(target, method, params, callback) {
          callback({});
        }
      },
      tabs: {
        create(details, callback) {
          createdTabs.push(JSON.parse(JSON.stringify(details)));
          callback({ active: !!details.active, id: 88, status: "complete", url: details.url });
        },
        get(tabId, callback) {
          callback({ active: false, id: tabId, status: "complete", url: root.ExtensityBackground.buildManageExtensionUrl("ext-3") });
        },
        query(queryInfo, callback) {
          callback([]);
        },
        remove(tabId, callback) {
          removedTabs.push(tabId);
          callback();
        },
        update(tabId, updateProperties, callback) {
          updatedTabs.push({ tabId, updateProperties: JSON.parse(JSON.stringify(updateProperties)) });
          callback({ active: !!updateProperties.active, id: tabId, status: "complete", url: root.ExtensityBackground.buildManageExtensionUrl("ext-3") });
        }
      }
    }
  });

  const result = await root.ExtensityBackground.pinExtensionToToolbar({ extensionId: "ext-3" });

  assert.deepEqual(createdTabs, [
    {
      active: false,
      url: root.ExtensityBackground.buildManageExtensionUrl("ext-3")
    }
  ]);
  assert.deepEqual(updatedTabs, [
    {
      tabId: 88,
      updateProperties: { active: true }
    }
  ]);
  assert.deepEqual(removedTabs, []);
  assert.deepEqual(normalize(result), {
    reason: "attach failed",
    result: "opened_fallback",
    tabId: 88,
    url: root.ExtensityBackground.buildManageExtensionUrl("ext-3")
  });
});

test("pinExtensionToToolbar reuses an existing details tab without auto-closing it", async () => {
  const removedTabs = [];
  let createCalls = 0;
  const existingTab = {
    active: true,
    id: 99,
    status: "complete",
    url: "chrome://extensions/?id=ext-4"
  };
  let evaluateCount = 0;
  const root = loadBackground({
    chromeOverrides: {
      debugger: {
        attach(target, version, callback) {
          callback();
        },
        detach(target, callback) {
          callback();
        },
        sendCommand(target, method, params, callback) {
          if (method !== "Runtime.evaluate") {
            callback({});
            return;
          }
          evaluateCount += 1;
          if (evaluateCount === 1) {
            callback({ result: { value: { clicked: false, found: true, isPinned: false, stateKnown: true } } });
            return;
          }
          if (evaluateCount === 2) {
            callback({ result: { value: { clicked: true, found: true, isPinned: false, stateKnown: true } } });
            return;
          }
          callback({ result: { value: { clicked: false, found: true, isPinned: true, stateKnown: true } } });
        }
      },
      tabs: {
        create(details, callback) {
          createCalls += 1;
          callback({ active: false, id: 100, status: "complete", url: details.url });
        },
        get(tabId, callback) {
          callback(existingTab);
        },
        query(queryInfo, callback) {
          callback([existingTab]);
        },
        remove(tabId, callback) {
          removedTabs.push(tabId);
          callback();
        },
        update(tabId, updateProperties, callback) {
          callback(existingTab);
        }
      }
    }
  });

  const result = await root.ExtensityBackground.pinExtensionToToolbar({ extensionId: "ext-4" });

  assert.equal(createCalls, 0);
  assert.deepEqual(removedTabs, []);
  assert.deepEqual(normalize(result), {
    result: "pinned",
    tabId: 99,
    url: root.ExtensityBackground.buildManageExtensionUrl("ext-4")
  });
});

// --- OPEN_DASHBOARD deepLink ---

test("buildDashboardTargetPath returns plain dashboard.html when no deepLink", async () => {
  const root = loadBackground();
  const path = await root.ExtensityBackground.buildDashboardTargetPath(undefined);
  assert.equal(path, "dashboard.html");
});

test("buildDashboardTargetPath builds a draft hash for a supported active tab", async () => {
  const root = loadBackground({
    chromeOverrides: {
      tabs: {
        create() {},
        get() {},
        onActivated: { addListener() {} },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
        query(queryInfo, callback) {
          callback([{ id: 1, url: "https://www.github.com/openai/foo" }]);
        },
        remove() {},
        sendMessage() {},
        update() {}
      }
    },
    urlRulesOverrides: {
      buildHostnamePattern() {
        return {
          canonicalHost: "github.com",
          hostname: "www.github.com",
          pattern: "*://github.com/*",
          reason: "",
          suggestWww: true,
          supported: true
        };
      }
    }
  });

  const path = await root.ExtensityBackground.buildDashboardTargetPath({ tab: "rules", source: "add_active_site" });
  assert.ok(path.startsWith("dashboard.html#rules?"));
  const params = new URLSearchParams(path.split("?")[1]);
  assert.equal(params.get("host"), "github.com");
  assert.equal(params.get("pattern"), "*://github.com/*");
  assert.equal(params.get("suggestWww"), "1");
  assert.equal(params.get("source"), "add_active_site");
  assert.ok(params.get("draftId"));
  assert.equal(params.get("extensionId"), null);
});

test("buildDashboardTargetPath includes extensionId in draft hash when provided", async () => {
  const root = loadBackground({
    urlRulesOverrides: {
      buildHostnamePattern() {
        return {
          canonicalHost: "github.com",
          hostname: "github.com",
          pattern: "*://github.com/*",
          reason: "",
          suggestWww: true,
          supported: true
        };
      }
    }
  });

  const path = await root.ExtensityBackground.buildDashboardTargetPath({
    tab: "rules",
    source: "add_active_site",
    tabUrl: "https://github.com/",
    extensionId: "abcdefghijklmnopabcdefghijklmnop"
  });
  const params = new URLSearchParams(path.split("?")[1]);
  assert.equal(params.get("extensionId"), "abcdefghijklmnopabcdefghijklmnop");
});

test("buildDashboardTargetPath returns error hash when active tab URL is unsupported", async () => {
  const root = loadBackground({
    chromeOverrides: {
      tabs: {
        create() {},
        get() {},
        onActivated: { addListener() {} },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
        query(queryInfo, callback) {
          callback([{ id: 2, url: "chrome://extensions" }]);
        },
        remove() {},
        sendMessage() {},
        update() {}
      }
    },
    urlRulesOverrides: {
      buildHostnamePattern() {
        return {
          canonicalHost: "",
          hostname: "",
          pattern: "",
          reason: "unsupported_scheme",
          suggestWww: false,
          supported: false
        };
      }
    }
  });

  const path = await root.ExtensityBackground.buildDashboardTargetPath({ tab: "rules", source: "add_active_site" });
  assert.equal(path, "dashboard.html#rules?error=unsupported_scheme");
});

test("buildDashboardTargetPath uses deepLink.tabUrl when provided, skipping tabs.query", async () => {
  const root = loadBackground({
    urlRulesOverrides: {
      buildHostnamePattern() {
        return {
          canonicalHost: "github.com",
          hostname: "github.com",
          pattern: "*://github.com/*",
          reason: "",
          suggestWww: true,
          supported: true
        };
      }
    }
  });

  const path = await root.ExtensityBackground.buildDashboardTargetPath({
    tab: "rules",
    source: "add_active_site",
    tabUrl: "https://github.com/openai/foo"
  });
  assert.ok(path.startsWith("dashboard.html#rules?"));
  const params = new URLSearchParams(path.split("?")[1]);
  assert.equal(params.get("host"), "github.com");
  assert.equal(params.get("suggestWww"), "1");
});

test("focusOrCreateDashboardTab updates an existing dashboard tab when present", async () => {
  let createCalls = 0;
  let updateCalls = [];
  const root = loadBackground({
    chromeOverrides: {
      runtime: {
        getManifest() { return { version: "2.0.0" }; },
        getURL(p) { return "chrome-extension://test-id/" + p; },
        id: "test-id",
        lastError: null,
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} },
        onStartup: { addListener() {} }
      },
      tabs: {
        create(props, callback) {
          createCalls += 1;
          callback({ id: 5 });
        },
        get() {},
        onActivated: { addListener() {} },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
        query(queryInfo, callback) {
          callback([{ id: 99, url: "chrome-extension://test-id/dashboard.html" }]);
        },
        remove() {},
        sendMessage() {},
        update(tabId, props, callback) {
          updateCalls.push({ tabId, props });
          callback({ id: tabId });
        }
      }
    }
  });

  await root.ExtensityBackground.focusOrCreateDashboardTab("dashboard.html#rules?draftId=x&host=h&pattern=*&suggestWww=1&source=add_active_site");

  assert.equal(createCalls, 0);
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].tabId, 99);
  assert.equal(updateCalls[0].props.active, true);
  assert.ok(updateCalls[0].props.url.indexOf("#rules?") !== -1);
  assert.ok(updateCalls[0].props.url.indexOf("?_r=") !== -1, "url must contain cache-bust param to force full reload");
});

test("focusOrCreateDashboardTab creates a new tab when none exists", async () => {
  let createCalls = [];
  const root = loadBackground({
    chromeOverrides: {
      runtime: {
        getManifest() { return { version: "2.0.0" }; },
        getURL(p) { return "chrome-extension://test-id/" + p; },
        id: "test-id",
        lastError: null,
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} },
        onStartup: { addListener() {} }
      },
      tabs: {
        create(props, callback) {
          createCalls.push(props);
          callback({ id: 7 });
        },
        get() {},
        onActivated: { addListener() {} },
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
        query(queryInfo, callback) {
          callback([]);
        },
        remove() {},
        sendMessage() {},
        update() {}
      }
    }
  });

  await root.ExtensityBackground.focusOrCreateDashboardTab("dashboard.html");

  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].active, true);
  assert.ok(createCalls[0].url.indexOf("dashboard.html") !== -1);
});

// --- URL rule evaluation and activeProfile ---

async function evaluateRuleOnPageLoad(extensionEnabled) {
  let tabUpdatedListener = null;
  const syncPatches = [];
  const enabledCalls = [];
  const urlRulesRoot = loadBrowserScript(path.join(repoRoot, "js/url-rules.js"), {
    self: { ExtensityStorage: { makeId(prefix) { return prefix; }, uniqueArray(items) { return items || []; } } }
  });

  loadBrowserScript(path.join(repoRoot, "js/background.js"), {
    chrome: createChromeStub({
      management: {
        getAll(callback) {
          callback([{ id: "ext-a", name: "Alpha", type: "extension", enabled: extensionEnabled, mayDisable: true }]);
        },
        onInstalled: { addListener() {} },
        setEnabled(id, enabled, callback) {
          enabledCalls.push([id, enabled]);
          callback();
        }
      },
      tabs: {
        onActivated: { addListener() {} },
        onRemoved: { addListener() {} },
        onUpdated: { addListener(listener) { tabUpdatedListener = listener; } }
      }
    }),
    fetch: async function() { throw new Error("Unexpected fetch in unit test."); },
    importScripts() {},
    self: {
      ExtensityDriveSync: {},
      ExtensityHistory: {
        createEventRecord(record) { return record; },
        createRecords() { return []; },
        appendHistory(existing) { return existing || []; }
      },
      ExtensityImportExport: {},
      ExtensityLogger: {
        debug() {}, info() {}, warn() {}, error() {},
        getLevel() { return "warn"; }, setLevel() {},
        loadLevel(cb) { if (cb) cb("warn"); }, subscribe() {},
        getEntries() { return []; }, clearEntries() {},
        readShared(cb) { if (cb) cb([]); }, clearShared() {},
        LEVELS: ["none", "error", "warn", "info", "debug"]
      },
      ExtensityMigrations: {
        migrateLegacyLocalStorage: async function() { return false; },
        migratePopupListStyle: async function() { return false; },
        migrateTo2_0_0: async function() { return false; }
      },
      ExtensityReminders: {
        syncReminderQueue: async function(queue) { return queue || []; }
      },
      ExtensityStorage: {
        clone(value) { return JSON.parse(JSON.stringify(value)); },
        loadLocalState: async function() {
          return {
            installFirstSeenAt: { "ext-a": 1 },
            urlRules: [{ id: "rule-1", urlPattern: "*://example.com/*", enableIds: ["ext-a"] }]
          };
        },
        loadProfiles: async function() { return { map: {}, meta: {} }; },
        loadSyncOptions: async function() { return { activeProfile: "Work" }; },
        saveLocalState: async function() {},
        saveSyncOptions: async function(patch) { syncPatches.push(normalize(patch)); },
        uniqueArray(items) { return Array.from(new Set(items || [])); }
      },
      ExtensityUrlRules: urlRulesRoot.ExtensityUrlRules
    }
  });

  tabUpdatedListener(7, { status: "complete" }, { id: 7, url: "https://example.com/page" });
  // Rule evaluation is debounced by 300ms.
  await new Promise((resolve) => setTimeout(resolve, 450));

  return { enabledCalls, syncPatches };
}

test("URL rule that is already satisfied keeps activeProfile and makes no sync write", async () => {
  const result = await evaluateRuleOnPageLoad(true);

  assert.deepEqual(result.enabledCalls, []);
  assert.deepEqual(result.syncPatches, []);
});

test("URL rule that changes an extension clears activeProfile", async () => {
  const result = await evaluateRuleOnPageLoad(false);

  assert.deepEqual(result.enabledCalls, [["ext-a", true]]);
  assert.deepEqual(result.syncPatches, [{ activeProfile: null }]);
});

// --- Partial failure of extension changes ---

const EXT_A = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const EXT_B = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
const EXT_C = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3";

// Rejects setEnabled for the ids in the returned set, the way Chrome reports it (runtime.lastError).
function failSetEnabled(device, ids) {
  const failing = new Set(ids);
  const management = device.chrome.management;
  const original = management.setEnabled;
  management.setEnabled = function(id, enabled, callback) {
    if (!failing.has(id)) {
      original(id, enabled, callback);
      return;
    }
    device.chrome.runtime.lastError = { message: "blocked " + id.slice(-1) };
    callback();
    device.chrome.runtime.lastError = null;
  };
  return failing;
}

async function createFailingDevice(t, ids, config) {
  const device = createDevice("partial", null, config);
  t.after(() => device.stopTimers());
  const failing = failSetEnabled(device, ids);
  await settle();
  return { device, failing };
}

function enabledIds(state) {
  return state.extensions.filter((item) => item.enabled).map((item) => item.id).sort();
}

test("a partly failed profile records only the successful change and names the failed extension", async (t) => {
  const { device } = await createFailingDevice(t, [EXT_B]);
  await device.ok({ type: "SAVE_PROFILES", profiles: { Work: [EXT_C] } });

  const response = await device.send({ type: "APPLY_PROFILE", profileName: "Work" });

  assert.equal(response.ok, false);
  assert.equal(response.code, "extension_changes_failed");
  assert.equal(response.error, "1 of 2 extension changes failed: Ext 2 (blocked 2)");
  assert.deepEqual(enabledIds(response.state), [EXT_B, EXT_C]);
  assert.equal(response.state.options.activeProfile, "Work");

  const undoStack = await device.local("undoStack");
  assert.equal(undoStack.length, 1);
  assert.deepEqual(undoStack[0].snapshot, { [EXT_A]: true, [EXT_C]: true });
  const records = (await device.local("eventHistory")).filter((item) => item.action === "apply_profile");
  assert.deepEqual(records.map((item) => item.extensionId), [EXT_A]);
  assert.deepEqual(await device.local("usageCounters"), { [EXT_A]: 1 });

  const undone = await device.ok({ type: "UNDO_LAST" });
  assert.deepEqual(enabledIds(undone.state), [EXT_A, EXT_B, EXT_C]);
});

test("a failed disable keeps the reminder of the extension that is still enabled", async (t) => {
  const { device, failing } = await createFailingDevice(t, []);
  await device.ok({ type: "SAVE_OPTIONS", options: { enableReminders: true } });
  for (const extensionId of [EXT_A, EXT_B]) {
    await device.ok({ type: "SET_EXTENSION_STATE", extensionId, enabled: false });
    await device.ok({ type: "SET_EXTENSION_STATE", extensionId, enabled: true });
  }
  failing.add(EXT_B);

  assert.equal((await device.send({ type: "TOGGLE_ALL" })).ok, false);

  assert.deepEqual((await device.local("reminderQueue")).map((item) => item.extensionId), [EXT_B]);
});

test("when every change fails nothing is recorded and every failure is named", async (t) => {
  const { device } = await createFailingDevice(t, [EXT_A, EXT_B, EXT_C]);
  const keys = ["undoStack", "eventHistory", "usageCounters", "recentlyUsed", "bulkToggleRestore"];
  const before = await Promise.all(keys.map((key) => device.local(key)));

  const response = await device.send({ type: "TOGGLE_ALL" });

  assert.equal(
    response.error,
    "3 of 3 extension changes failed: Ext 1 (blocked 1); Ext 2 (blocked 2); Ext 3 (blocked 3)"
  );
  assert.deepEqual(await Promise.all(keys.map((key) => device.local(key))), before);
});

test("toggle all with one failure is restored by a second toggle all", async (t) => {
  const { device } = await createFailingDevice(t, [EXT_B]);

  const disabled = await device.send({ type: "TOGGLE_ALL" });
  assert.equal(disabled.ok, false);
  assert.deepEqual(enabledIds(disabled.state), [EXT_B]);

  const restored = await device.ok({ type: "TOGGLE_ALL" });
  assert.deepEqual(enabledIds(restored.state), [EXT_A, EXT_B, EXT_C]);
  assert.deepEqual(await device.local("bulkToggleRestore"), []);
});

test("a partly failed restore keeps the failed extension for the next toggle all", async (t) => {
  const { device, failing } = await createFailingDevice(t, []);
  await device.ok({ type: "TOGGLE_ALL" });
  failing.add(EXT_B);

  assert.equal((await device.send({ type: "TOGGLE_ALL" })).ok, false);
  assert.ok((await device.local("bulkToggleRestore")).indexOf(EXT_B) !== -1);

  failing.clear();
  const restored = await device.ok({ type: "TOGGLE_ALL" });
  assert.deepEqual(enabledIds(restored.state), [EXT_A, EXT_B, EXT_C]);
});

test("a partly failed undo keeps its entry and can be retried", async (t) => {
  const { device, failing } = await createFailingDevice(t, []);
  await device.ok({ type: "TOGGLE_ALL" });
  failing.add(EXT_B);

  assert.equal((await device.send({ type: "UNDO_LAST" })).ok, false);
  assert.equal((await device.local("undoStack")).length, 1);

  failing.clear();
  const undone = await device.ok({ type: "UNDO_LAST" });
  assert.deepEqual(enabledIds(undone.state), [EXT_A, EXT_B, EXT_C]);
  assert.deepEqual(await device.local("undoStack"), []);
});

test("a permanently refused undo retry drops the blocked extension and unblocks later work", async (t) => {
  const { device, failing } = await createFailingDevice(t, []);
  await device.ok({ type: "TOGGLE_ALL" });
  failing.add(EXT_B);

  assert.equal((await device.send({ type: "UNDO_LAST" })).ok, false);
  assert.equal((await device.local("undoStack")).length, 1);
  assert.deepEqual(enabledIds(await device.state()), [EXT_A, EXT_C]);

  const retried = await device.send({ type: "UNDO_LAST" });
  assert.equal(retried.ok, false);
  assert.equal(retried.code, "extension_changes_failed");
  assert.deepEqual(await device.local("undoStack"), []);
  assert.deepEqual(enabledIds(await device.state()), [EXT_A, EXT_C]);

  await device.ok({ type: "SET_EXTENSION_STATE", extensionId: EXT_A, enabled: false });
  const undone = await device.ok({ type: "UNDO_LAST" });
  assert.deepEqual(enabledIds(undone.state), [EXT_A, EXT_C]);

  const disabled = await device.ok({ type: "TOGGLE_ALL" });
  assert.deepEqual(enabledIds(disabled.state), []);
});

test("a permanently refused restore retry drops the blocked extension and unblocks toggle all", async (t) => {
  const { device, failing } = await createFailingDevice(t, []);
  await device.ok({ type: "TOGGLE_ALL" });
  failing.add(EXT_B);

  assert.equal((await device.send({ type: "TOGGLE_ALL" })).ok, false);
  assert.deepEqual(enabledIds(await device.state()), [EXT_A, EXT_C]);
  assert.ok((await device.local("bulkToggleRestore")).indexOf(EXT_B) !== -1);

  const retried = await device.send({ type: "TOGGLE_ALL" });
  assert.equal(retried.ok, false);
  assert.equal(retried.code, "extension_changes_failed");
  assert.deepEqual(await device.local("bulkToggleRestore"), []);
  assert.deepEqual(enabledIds(await device.state()), [EXT_A, EXT_C]);

  const disabled = await device.ok({ type: "TOGGLE_ALL" });
  assert.deepEqual(enabledIds(disabled.state), []);
});

async function buildInterruptedDriveSeed(t) {
  const { device } = await createFailingDevice(t, []);
  await device.ok({ type: "SET_EXTENSION_STATE", extensionId: EXT_A, enabled: false });
  const { envelope } = await device.ok({ type: "EXPORT_BACKUP" });
  return {
    local: {
      ...device.chrome.storage.local._data,
      driveSyncBackups: [{ at: 1, id: "backup-1", localBackup: envelope }],
      driveSyncTxn: { backupRef: "backup-1" }
    },
    sync: device.chrome.storage.sync._data
  };
}

test("Drive recovery closes the transaction when only extension changes failed", async (t) => {
  const seed = await buildInterruptedDriveSeed(t);
  const { device } = await createFailingDevice(t, [EXT_A], { seed });
  await settle(120);

  assert.equal(await device.local("driveSyncTxn"), null);
  assert.equal((await device.local("drivePendingConflict")).reason, "transaction_recovered");
});

test("restoring a Drive backup closes the transaction and still reports failed extensions", async (t) => {
  const seed = await buildInterruptedDriveSeed(t);
  const transaction = seed.local.driveSyncTxn;
  seed.local.driveSyncTxn = null;
  const { device } = await createFailingDevice(t, [EXT_A], { seed });
  await settle(120);
  device.chrome.storage.local._data.driveSyncTxn = transaction;

  const response = await device.send({ type: "RESTORE_DRIVE_SYNC_BACKUP" });

  assert.match(response.error, /Ext 1 \(blocked 1\)/);
  assert.equal(await device.local("driveSyncTxn"), null);
});

test("ExtensityApi passes the state of a failed response to the caller", async () => {
  const state = { extensions: [] };
  const root = {};
  loadBrowserScript(path.join(repoRoot, "js/engine.js"), {
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(message, callback) { callback({ code: null, error: "failed", ok: false, state }); }
      }
    },
    ko: { extenders: {} },
    window: root
  });
  await assert.rejects(root.ExtensityApi.toggleAll(), (error) => {
    assert.deepEqual(error.state, state);
    return true;
  });
});

for (const page of ["index", "dashboard", "options"]) {
  test(`${page} performAction shows the state that comes with an error`, async () => {
    const source = fs.readFileSync(path.join(repoRoot, `js/${page}.js`), "utf8");
    const body = source.match(/self\.performAction = (function\(request\) \{[\s\S]*?\n {4}\});/)[1];
    const calls = [];
    const self = {
      applyState(state) { calls.push(["state", state]); },
      busy() {},
      error(message) { if (message) { calls.push(["error", message]); } }
    };
    const performAction = new Function("self", `return ${body};`)(self);
    const failure = Object.assign(new Error("Ext 2 failed"), { state: { extensions: [] } });

    await performAction(Promise.reject(failure)).catch((error) => assert.equal(error, failure));

    assert.deepEqual(calls, [["state", failure.state], ["error", "Ext 2 failed"]]);
  });
}
