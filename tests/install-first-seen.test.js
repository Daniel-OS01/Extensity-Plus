const assert = require("node:assert/strict");
const test = require("node:test");

const { FakeDrive, createDevice, plain, settle } = require("./helpers/sync-sim");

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

test("concurrent management install events retain both first seen dates", async () => {
  const device = createDevice("A", new FakeDrive());
  await settle(120);
  const before = await device.local("installFirstSeenAt");
  for (const id of ["first", "second"]) {
    device.chrome.management.onInstalled._fns.forEach(listener => listener({ id, type: "extension" }));
  }
  await settle();
  const after = await device.local("installFirstSeenAt");
  assert.ok(after.first > 0);
  assert.ok(after.second > 0);
  assert.deepEqual(after, { ...before, first: after.first, second: after.second });
});
