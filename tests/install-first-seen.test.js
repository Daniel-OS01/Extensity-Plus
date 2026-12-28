const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { loadBrowserScript } = require("./helpers/load-browser-script");
const { FakeDrive, createDevice, plain, settle } = require("./helpers/sync-sim");

const repoRoot = path.resolve(__dirname, "..");

test("the first seen date of an extension survives later state builds without new writes", async () => {
  const device = createDevice("A", new FakeDrive());
  await settle(120);
  const first = (await device.state()).extensions.map((item) => [item.id, item.installedAt]);
  assert.ok(first.length > 0);

  const area = device.chrome.storage.local;
  const originalSet = area.set;
  const written = [];
  area.set = (values, cb) => {
    written.push(...Object.keys(plain(values)));
    return originalSet.call(area, values, cb);
  };
  await settle(20);
  const second = (await device.state()).extensions.map((item) => [item.id, item.installedAt]);
  area.set = originalSet;

  assert.deepEqual(second, first);
  assert.equal(written.includes("installFirstSeenAt"), false, "an unchanged map was written again");
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadInstallRecorder(localState) {
  let managementInstalledListener = null;
  loadBrowserScript(path.join(repoRoot, "js/background.js"), {
    chrome: {
      management: {
        onInstalled: {
          addListener(listener) {
            managementInstalledListener = listener;
          }
        }
      },
      runtime: {
        getManifest() { return { version: "4.8.0" }; },
        id: "runtime-extension",
        lastError: null,
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} },
        onStartup: { addListener() {} }
      }
    },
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
          await delay(20);
          return JSON.parse(JSON.stringify(localState));
        },
        saveLocalState: async function(patch) {
          await delay(20);
          localState = Object.assign({}, localState, JSON.parse(JSON.stringify(patch)));
          return JSON.parse(JSON.stringify(localState));
        },
        uniqueArray(items) { return Array.from(new Set(items || [])); }
      },
      ExtensityUrlRules: {}
    }
  });
  return {
    install(item) {
      managementInstalledListener(item);
    },
    snapshot() {
      return JSON.parse(JSON.stringify(localState.installFirstSeenAt || {}));
    }
  };
}

test("simultaneous installs keep both first-seen dates", async () => {
  const recorder = loadInstallRecorder({ installFirstSeenAt: { existing: 25 } });
  recorder.install({ id: "ext-a", type: "extension" });
  recorder.install({ id: "ext-b", type: "extension" });
  await delay(120);
  const seen = recorder.snapshot();
  assert.equal(seen.existing, 25);
  assert.equal(typeof seen["ext-a"], "number");
  assert.equal(typeof seen["ext-b"], "number");
});
