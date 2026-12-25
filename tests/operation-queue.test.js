const assert = require("node:assert/strict");
const test = require("node:test");

const { FakeDrive, createDevice, settle } = require("./helpers/sync-sim");

const FIRST = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
const SECOND = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
const THIRD = "extaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3";
const RULE = {
  active: true, disableIds: [THIRD], enableIds: [], id: "rule-1",
  matchMethod: "wildcard", name: "Work", urlPattern: "*://work.example/*"
};

async function startDevice(t, drive) {
  const device = createDevice("A", drive || new FakeDrive());
  t.after(() => device.stopTimers());
  await settle();
  return device;
}

function toggle(extensionId) {
  return { enabled: false, extensionId, type: "SET_EXTENSION_STATE" };
}

// Holds back the replies of chrome.management.setEnabled, as a permission prompt does.
function blockSetEnabled(device) {
  const management = device.chrome.management;
  const original = management.setEnabled;
  const held = [];
  management.setEnabled = (id, enabled, callback) => { held.push(() => original(id, enabled, callback)); };
  return () => { management.setEnabled = original; held.forEach((reply) => reply()); };
}

function within(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); })
  ]).finally(() => clearTimeout(timer));
}

test("two toggles sent together keep both undo entries and both history records", async (t) => {
  const device = await startDevice(t);
  await Promise.all([device.ok(toggle(FIRST)), device.ok(toggle(SECOND))]);

  assert.equal((await device.local("undoStack")).length, 2);
  const ids = (await device.local("eventHistory")).map((entry) => entry.extensionId);
  assert.deepEqual(ids.sort(), [FIRST, SECOND]);
});

test("a toggle and an alias save during a URL rule evaluation keep every update", async (t) => {
  const device = await startDevice(t);
  await device.ok({ type: "SAVE_URL_RULES", urlRules: [RULE] });
  const release = blockSetEnabled(device);
  device.chrome.tabs.onUpdated._fns[0](1, { status: "complete" }, { id: 1, url: "https://work.example/" });
  await settle(350);
  const pending = [
    device.ok(toggle(FIRST)),
    device.ok({ alias: "Mine", extensionId: SECOND, type: "SAVE_ALIAS" })
  ];
  await settle();
  release();
  await Promise.all(pending);
  await settle();

  const ids = (await device.local("eventHistory")).map((entry) => entry.extensionId);
  assert.deepEqual(ids.sort(), [FIRST, THIRD]);
  assert.deepEqual(await device.local("aliases"), { [SECOND]: "Mine" });
});

test("a failed operation rejects only for its caller and the next one runs", async (t) => {
  const device = await startDevice(t);
  const [failed, applied] = await Promise.all([
    device.send({ profileName: "missing", type: "APPLY_PROFILE" }),
    device.send(toggle(FIRST))
  ]);

  assert.deepEqual(failed, { code: null, error: "Unknown profile: missing", ok: false, state: null });
  assert.equal(applied.ok, true);
  assert.equal((await device.local("undoStack")).length, 1);
});

test("GET_STATE answers while an operation is blocked", async (t) => {
  const device = await startDevice(t);
  const release = blockSetEnabled(device);
  const blocked = device.ok(toggle(FIRST));
  await settle();

  assert.equal((await within(device.state(), 1000)).extensions.length, 3);
  release();
  await blocked;
});

test("an operation waiting for a permission prompt releases the queue after ten seconds", async (t) => {
  const device = await startDevice(t);
  const release = blockSetEnabled(device);
  const prompted = device.ok(toggle(FIRST));
  await settle();
  const alias = device.ok({ alias: "Mine", extensionId: SECOND, type: "SAVE_ALIAS" });

  await assert.rejects(within(alias, 500), /timed out/);
  await within(alias, 11000);
  release();
  await prompted;
});

test("a Drive sync hanging on the network does not block a toggle", async (t) => {
  const drive = new FakeDrive();
  const device = await startDevice(t, drive);
  let reached = false;
  let release;
  drive.beforeRequest = () => {
    reached = true;
    return new Promise((resolve) => { release = resolve; });
  };
  const sync = device.send({ type: "SYNC_DRIVE" });
  await settle();
  assert.equal(reached, true);

  await within(device.ok(toggle(FIRST)), 1000);
  drive.beforeRequest = null;
  release();
  await within(sync, 5000);
});

test("a Drive sync finishing during a toggle keeps the audit and the toggle history", async (t) => {
  const device = await startDevice(t);
  const release = blockSetEnabled(device);
  const blocked = device.ok(toggle(FIRST));
  await settle();
  const sync = device.ok({ type: "SYNC_DRIVE" });
  await settle(60);
  release();
  await within(Promise.all([blocked, sync]), 5000);

  const actions = (await device.local("eventHistory")).map((entry) => entry.action);
  assert.deepEqual(actions.sort(), ["drive_sync", "set_extension_state"]);
});

test("importing a backup and restoring a Drive backup finish", async (t) => {
  const device = await startDevice(t);
  const { envelope } = await device.ok({ type: "EXPORT_BACKUP" });
  device.chrome.storage.local._data.driveSyncBackups = [{ at: 1, id: "backup-1", localBackup: envelope }];
  await device.ok(toggle(FIRST));

  await within(device.ok({ envelope, type: "IMPORT_BACKUP" }), 1000);
  const restored = await within(device.ok({ type: "RESTORE_DRIVE_SYNC_BACKUP" }), 1000);
  assert.equal(restored.backupId, "backup-1");
  await within(device.ok(toggle(SECOND)), 1000);
});

// Two devices share one alias, then the other one adds a second alias to Drive.
async function startWithRemoteEdit(t) {
  const drive = new FakeDrive();
  const other = createDevice("B", drive);
  t.after(() => other.stopTimers());
  const device = await startDevice(t, drive);
  const options = { driveSync: true, driveTimeBasedSync: false };
  await device.ok({ options, type: "SAVE_OPTIONS" });
  await other.ok({ options, type: "SAVE_OPTIONS" });
  await device.ok({ alias: "One", extensionId: FIRST, type: "SAVE_ALIAS" });
  await device.ok({ type: "SYNC_DRIVE" });
  await other.ok({ type: "SYNC_DRIVE" });
  await other.ok({ alias: "Two", extensionId: SECOND, type: "SAVE_ALIAS" });
  await other.ok({ type: "SYNC_DRIVE" });
  return device;
}

test("an edit queued before a Drive write is kept", async (t) => {
  const device = await startWithRemoteEdit(t);

  const release = blockSetEnabled(device);
  const pending = [device.ok(toggle(FIRST)), device.ok({ alias: "Three", extensionId: THIRD, type: "SAVE_ALIAS" })];
  await settle();
  const syncing = device.ok({ type: "SYNC_DRIVE" });
  await settle(200);
  release();
  await Promise.all(pending);
  assert.equal((await syncing).result.status, "merged");
  assert.deepEqual(await device.local("aliases"), { [FIRST]: "One", [SECOND]: "Two", [THIRD]: "Three" });
});

test("the recovery journal is closed while a Drive write waits behind a permission prompt", async (t) => {
  const device = await startWithRemoteEdit(t);
  const release = blockSetEnabled(device);
  const pending = device.ok(toggle(FIRST));
  await settle();
  const syncing = device.ok({ type: "SYNC_DRIVE" });
  await settle(200);
  const journal = await device.local("driveSyncTxn");
  const aliases = await device.local("aliases");
  release();
  await Promise.all([pending, syncing]);

  assert.deepEqual(aliases, { [FIRST]: "One" }, "the write must still be waiting");
  assert.equal(journal, null);
});

test("the recovery journal is closed while the audit of a finished Drive sync waits", async (t) => {
  const device = await startWithRemoteEdit(t);
  const area = device.chrome.storage.local;
  const originalSet = area.set;
  let release;
  let pending;
  area.set = function(values, callback) {
    if (values.aliases && !release) {
      // Queued behind the running Drive write and ahead of its audit.
      release = blockSetEnabled(device);
      pending = device.ok(toggle(THIRD));
    }
    return originalSet.call(area, values, callback);
  };
  const syncing = device.ok({ type: "SYNC_DRIVE" });
  await settle(200);
  const journal = await device.local("driveSyncTxn");
  const aliases = await device.local("aliases");
  const audits = (await device.local("eventHistory")).filter((entry) => entry.action === "drive_sync").length;
  release();
  await Promise.all([pending, syncing]);
  const auditsAfter = (await device.local("eventHistory")).filter((entry) => entry.action === "drive_sync").length;

  assert.deepEqual(aliases, { [FIRST]: "One", [SECOND]: "Two" });
  assert.equal(auditsAfter, audits + 1, "the audit must have been waiting");
  assert.equal(journal, null);
});

test("an edit sent while the Drive result is being written is kept", async (t) => {
  const device = await startWithRemoteEdit(t);
  const area = device.chrome.storage.local;
  const originalSet = area.set;
  let pending;
  area.set = function(values, callback) {
    if (values.aliases && values.aliases[SECOND] && !pending) {
      pending = device.ok({ alias: "Three", extensionId: THIRD, type: "SAVE_ALIAS" });
      setTimeout(() => originalSet.call(area, values, callback), 100);
      return;
    }
    originalSet.call(area, values, callback);
  };
  await device.ok({ type: "SYNC_DRIVE" });
  await pending;

  assert.deepEqual(await device.local("aliases"), { [FIRST]: "One", [SECOND]: "Two", [THIRD]: "Three" });
});
