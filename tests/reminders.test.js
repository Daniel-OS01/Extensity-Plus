const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { loadBrowserScript } = require("./helpers/load-browser-script.js");

test("ExtensityReminders.isReminderAlarm", () => {
  const env = loadBrowserScript(path.join(__dirname, "../js/reminders.js"), {
    ExtensityStorage: {}
  });

  const { isReminderAlarm } = env.ExtensityReminders;

  assert.strictEqual(isReminderAlarm("extensity-reminder-123"), true);
  assert.strictEqual(isReminderAlarm("extensity-reminder-abc"), true);
  assert.strictEqual(isReminderAlarm("extensity-reminder-"), true);

  assert.strictEqual(isReminderAlarm("not-extensity-reminder-123"), false);
  assert.strictEqual(isReminderAlarm("extensity-reminder"), false);
  assert.strictEqual(isReminderAlarm("something-extensity-reminder-"), false);
  assert.strictEqual(isReminderAlarm(""), false);
});

function setupAlarm(get) {
  const saved = [];
  const notifications = [];
  const queue = [
    { alarmName: "extensity-reminder-abc", dismissed: false, enabledAt: 1, extensionId: "abc" },
    { alarmName: "extensity-reminder-other", dismissed: false, enabledAt: 2, extensionId: "other" }
  ];
  const chrome = {
    runtime: {
      getURL: (file) => "chrome-extension://self/" + file,
      lastError: undefined
    },
    management: {
      get(id, callback) {
        const outcome = get(id);
        chrome.runtime.lastError = outcome.error ? { message: outcome.error } : undefined;
        callback(outcome.info);
        chrome.runtime.lastError = undefined;
      }
    },
    notifications: {
      create(id, options, callback) {
        notifications.push(options);
        callback(id);
      }
    }
  };
  const env = loadBrowserScript(path.join(__dirname, "../js/reminders.js"), {
    chrome,
    self: {
      ExtensityStorage: {
        loadLocalState: async () => ({ reminderQueue: queue }),
        makeId: (prefix) => prefix + "-1",
        saveLocalState: async (state) => { saved.push(state); }
      }
    }
  });

  return {
    handle: () => env.ExtensityReminders.handleAlarm("extensity-reminder-abc"),
    notifications,
    saved
  };
}

test("handleAlarm notifies with the extension name and an absolute icon URL", async () => {
  const env = setupAlarm(() => ({ info: { enabled: true, id: "abc", name: "Dummy" } }));

  await env.handle();

  assert.strictEqual(env.notifications.length, 1);
  assert.strictEqual(env.notifications[0].iconUrl, "chrome-extension://self/images/icon128.png");
  assert.strictEqual(env.notifications[0].message, "\"Dummy\" is still enabled. Review whether you still need it active.");
  assert.strictEqual(env.saved.length, 1);
  assert.deepStrictEqual(env.saved[0].reminderQueue.map((item) => item.dismissed), [true, false]);
});

for (const [label, outcome] of [
  ["disabled", { info: { enabled: false, id: "abc", name: "Dummy" } }],
  ["uninstalled", { error: "Failed to find extension with id abc." }]
]) {
  test("handleAlarm drops the entry without notifying for a " + label + " extension", async () => {
    const env = setupAlarm(() => outcome);

    await env.handle();

    assert.strictEqual(env.notifications.length, 0);
    assert.strictEqual(env.saved.length, 1);
    assert.deepStrictEqual(env.saved[0].reminderQueue.map((item) => item.extensionId), ["other"]);
  });
}

test("handleAlarm rejects on an unrelated management error", async () => {
  const env = setupAlarm(() => ({ error: "Something else broke." }));

  await assert.rejects(env.handle(), /Something else broke/);
  assert.strictEqual(env.notifications.length, 0);
  assert.strictEqual(env.saved.length, 0);
});
