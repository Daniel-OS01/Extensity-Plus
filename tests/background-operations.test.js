// Background operations driven through the real js/background.js (tests/helpers/sync-sim.js).
const assert = require("node:assert/strict");
const test = require("node:test");

const { FakeDrive, createDevice, settle } = require("./helpers/sync-sim");

const E1 = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const E2 = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
const E3 = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3";

async function boot(t, config) {
  const device = createDevice("a", new FakeDrive(), config);
  t.after(() => device.stopTimers());
  await settle(120);
  return device;
}

function enabled(state) {
  return state.extensions.filter((item) => item.enabled).map((item) => item.id).sort();
}

function setState(device, extensionId, on) {
  return device.ok({ type: "SET_EXTENSION_STATE", extensionId, enabled: on });
}

test("UNDO_LAST restores the previous states and removes only its own entry", async (t) => {
  const device = await boot(t);
  await setState(device, E1, false);
  await setState(device, E2, false);
  const first = (await device.local("undoStack"))[0];

  const { state } = await device.ok({ type: "UNDO_LAST" });

  assert.deepEqual(enabled(state), [E2, E3]);
  assert.deepEqual(await device.local("undoStack"), [first]);
});

test("the undo stack keeps only the newest 20 entries", async (t) => {
  const device = await boot(t);
  for (let index = 0; index < 23; index += 1) {
    await setState(device, E1, index % 2 === 1);
  }

  const stack = await device.local("undoStack");

  assert.equal(stack.length, 20);
  // Entry n holds the states before change n, so the oldest survivor is from change 3.
  assert.deepEqual(stack.slice(0, 2).map((entry) => entry.snapshot[E1]), [false, true]);
});

test("APPLY_PROFILE enables the profile and Always On, disables the rest and records the profile", async (t) => {
  const device = await boot(t);
  await setState(device, E2, false);
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [E3], Work: [E2] } });

  const { state } = await device.ok({ type: "APPLY_PROFILE", profileName: "Work" });

  assert.deepEqual(enabled(state), [E2, E3]);
  assert.equal(state.options.activeProfile, "Work");
  assert.equal(device.chrome.storage.sync._data.activeProfile, "Work");
});

for (const [keepAlwaysOn, whileOff] of [[true, [E3]], [false, []]]) {
  test("TOGGLE_ALL with keepAlwaysOn " + keepAlwaysOn + " brings back only what was enabled", async (t) => {
    const device = await boot(t);
    await device.ok({ type: "SAVE_OPTIONS", options: { keepAlwaysOn } });
    await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [E3] } });
    await setState(device, E2, false);

    const off = await device.ok({ type: "TOGGLE_ALL" });
    assert.deepEqual(enabled(off.state), whileOff);
    assert.deepEqual(await device.local("bulkToggleRestore"), [E1, E3]);

    const on = await device.ok({ type: "TOGGLE_ALL" });
    assert.deepEqual(enabled(on.state), [E1, E3]);
    assert.deepEqual(await device.local("bulkToggleRestore"), []);
  });
}

test("the cycle commands step through the profiles both ways and wrap round", async (t) => {
  const device = await boot(t);
  await device.ok({
    type: "SAVE_PROFILES",
    profiles: { __always_on: [], Alpha: [E1], Beta: [E2], Gamma: [E3] }
  });
  async function run(command) {
    device.chrome.commands.onCommand._fns.forEach((fn) => fn(command));
    await settle(60);
    const state = await device.state();
    return [state.options.activeProfile, enabled(state)];
  }

  assert.deepEqual(await run("cycle-next-profile"), ["Alpha", [E1]]);
  assert.deepEqual(await run("cycle-next-profile"), ["Beta", [E2]]);
  assert.deepEqual(await run("cycle-next-profile"), ["Gamma", [E3]]);
  assert.deepEqual(await run("cycle-next-profile"), ["Alpha", [E1]]);
  assert.deepEqual(await run("cycle-previous-profile"), ["Gamma", [E3]]);
  assert.deepEqual(await run("cycle-previous-profile"), ["Beta", [E2]]);
});

test("SAVE_URL_RULES rejects a non-text rule name and leaves stored rules unchanged", async (t) => {
  const device = await boot(t);
  await device.ok({
    type: "SAVE_URL_RULES",
    urlRules: [{ active: true, disableIds: [E2], enableIds: [E1], id: "r1", matchMethod: "wildcard", name: "r1", timeout: 0, urlPattern: "*://r1.example/*" }]
  });
  const before = await device.local("urlRules");

  const response = await device.send({
    type: "SAVE_URL_RULES",
    urlRules: [{ active: true, disableIds: [], enableIds: [], id: "r1", matchMethod: "wildcard", name: 9, timeout: 0, urlPattern: "*://example.com/*" }]
  });

  assert.equal(response.ok, false);
  assert.equal(response.error, "URL rule 1 has an invalid name. Use text or leave the name blank.");
  assert.deepEqual(await device.local("urlRules"), before);
});

test("SAVE_URL_RULES rejects a non-text rule pattern and leaves stored rules unchanged", async (t) => {
  const device = await boot(t);
  await device.ok({
    type: "SAVE_URL_RULES",
    urlRules: [{ active: true, disableIds: [E2], enableIds: [E1], id: "r1", matchMethod: "wildcard", name: "r1", timeout: 0, urlPattern: "*://r1.example/*" }]
  });
  const before = await device.local("urlRules");

  const response = await device.send({
    type: "SAVE_URL_RULES",
    urlRules: [{ active: true, disableIds: [], enableIds: [], id: "r1", matchMethod: "wildcard", name: "ok", timeout: 0, urlPattern: 9 }]
  });

  assert.equal(response.ok, false);
  assert.equal(response.error, "URL rule 1 has an invalid pattern. Use text or leave the pattern blank.");
  assert.deepEqual(await device.local("urlRules"), before);
});

test("a full backup imported on a fresh device carries the user data across", async (t) => {
  const source = await boot(t);
  await source.ok({ type: "SAVE_ALIAS", extensionId: E1, alias: "Uno" });
  await source.ok({
    type: "SAVE_GROUPS",
    groups: { g1: { color: "#123456", extensionIds: [E1, E2], fixed: false, id: "g1", name: "Dev" } }
  });
  await source.ok({
    type: "SAVE_URL_RULES",
    urlRules: [{ active: true, disableIds: [E2], enableIds: [E1], id: "r1", matchMethod: "wildcard", name: "r1", timeout: 0, urlPattern: "*://r1.example/*" }]
  });
  await source.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [E3], Work: [E1] }, meta: { Work: { color: "#111111" } } });
  await source.ok({ type: "SAVE_OPTIONS", options: { enabledFirst: true, keepAlwaysOn: true, searchBox: false } });
  const { envelope } = await source.ok({ type: "EXPORT_BACKUP" });

  const target = await boot(t);
  await target.ok({ type: "IMPORT_BACKUP", envelope });

  for (const key of ["aliases", "groups", "groupOrder", "urlRules"]) {
    assert.deepEqual(await target.local(key), await source.local(key), key);
  }
  assert.deepEqual(await target.local("aliases"), { [E1]: "Uno" });
  assert.deepEqual((await target.local("groups")).g1.extensionIds, [E1, E2]);
  const [from, to] = [await source.state(), await target.state()];
  for (const key of ["map", "meta", "items"]) {
    assert.deepEqual(to.profiles[key], from.profiles[key], "profiles " + key);
  }
  assert.deepEqual(to.profiles.map.__always_on, [E3]);
  assert.deepEqual(to.profiles.map.Work, [E1]);
  // The write timestamp differs by construction.
  delete from.options._syncOptionsUpdatedAt;
  delete to.options._syncOptionsUpdatedAt;
  assert.deepEqual(to.options, from.options);
  assert.equal(to.options.searchBox, false);
  assert.equal(to.options.enabledFirst, true);
});

test("legacy localStorage booleans stored as strings migrate to real booleans", async (t) => {
  const legacy = { appsFirst: "true", enabledFirst: "true", groupApps: "false", searchBox: "false", showHeader: "false" };
  const device = await boot(t, { localStorage: legacy });

  device.chrome.runtime.onInstalled._fns.forEach((fn) => fn());
  await settle(120);

  const stored = device.chrome.storage.sync._data;
  assert.deepEqual(
    Object.keys(legacy).map((key) => [key, stored[key]]),
    [["appsFirst", true], ["enabledFirst", true], ["groupApps", false], ["searchBox", false], ["showHeader", false]]
  );
});

test("SAVE_OPTIONS clears a stale activeProfile while preserving an existing one", async (t) => {
  const device = await boot(t);
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [], Work: [E1] } });
  await device.ok({ type: "APPLY_PROFILE", profileName: "Work" });
  assert.equal((await device.state()).options.activeProfile, "Work");

  // Saving an unrelated option keeps a valid activeProfile intact.
  await device.ok({ type: "SAVE_OPTIONS", options: { showHeader: false } });
  assert.equal((await device.state()).options.activeProfile, "Work");

  // Simulate a stale activeProfile already in storage (e.g. from another device or older state).
  for (const staleName of ["DeletedProfile", "constructor"]) {
    device.chrome.storage.sync._data.activeProfile = staleName;
    const saved = await device.ok({ type: "SAVE_OPTIONS", options: {} });
    assert.equal(saved.state.options.activeProfile, null);
    assert.equal(device.chrome.storage.sync._data.activeProfile, null);
  }
});

test("SAVE_PROFILES clears activeProfile when the active profile is deleted", async (t) => {
  const device = await boot(t);
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [], Work: [E1], Home: [E2] } });
  await device.ok({ type: "APPLY_PROFILE", profileName: "Work" });
  assert.equal((await device.state()).options.activeProfile, "Work");

  // Removing a different profile keeps Work active.
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [], Work: [E1] } });
  assert.equal((await device.state()).options.activeProfile, "Work");

  // Removing the active profile clears activeProfile to null.
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [] } });
  assert.equal((await device.state()).options.activeProfile, null);
  assert.equal(device.chrome.storage.sync._data.activeProfile, null);
});

test("SAVE_PROFILES rejects a non-list membership and leaves profiles unchanged", async (t) => {
  const device = await boot(t);
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [], Work: [E1] } });
  const before = (await device.state()).profiles.map;
  const response = await device.send({
    type: "SAVE_PROFILES",
    profiles: { __always_on: [], Work: E1 }
  });
  assert.equal(response.ok, false);
  assert.equal(response.error, "Profile \"Work\" membership must be a list of extension IDs.");
  assert.deepEqual((await device.state()).profiles.map, before);
});

test("a profiles import rejects a non-list membership and leaves profiles unchanged", async (t) => {
  const device = await boot(t);
  await device.ok({ type: "SAVE_PROFILES", profiles: { __always_on: [], Work: [E1] } });
  const before = (await device.state()).profiles.map;
  const response = await device.send({
    type: "IMPORT_BACKUP",
    envelope: {
      version: "2.0.0",
      exportScope: "profiles",
      profiles: { __always_on: [], Work: E1 }
    }
  });
  assert.equal(response.ok, false);
  assert.equal(response.error, "Profile \"Work\" membership must be a list of extension IDs.");
  assert.deepEqual((await device.state()).profiles.map, before);
});
