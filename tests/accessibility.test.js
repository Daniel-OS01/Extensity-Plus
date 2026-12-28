const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const POPUP_SCRIPTS = [
  "js/libs/underscore-min.js",
  "js/libs/underscore.string.min.js",
  "js/libs/knockout-3.5.1.js",
  "js/storage.js",
  "js/url-rules.js",
  "js/engine.js"
];

function read(file) {
  return fs.readFileSync(path.join(repoRoot, file), "utf8");
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function popupState(activeProfile) {
  return {
    extensions: [],
    localState: {},
    options: { activeProfile },
    profiles: { items: [{ name: "Home", items: ["a"] }, { name: "Work", items: ["a", "b"] }] }
  };
}

// Runs the real popup scripts against a small fake page whose pills are replaced on every
// profile render, the way Knockout's foreach replaces them.
async function loadPopup() {
  const page = { applied: [], pills: [], reject: false };
  const body = { className: "", classList: { add() {}, remove() {}, toggle() {} }, querySelectorAll() { return []; }, style: {} };
  const focusable = (name) => {
    const element = { name, focus() { document.activeElement = element; } };
    return element;
  };
  const search = focusable("search");
  const row = focusable("row");
  const document = {
    activeElement: body,
    addEventListener(event, callback) { if (event === "DOMContentLoaded") { callback(); } },
    body,
    documentElement: { className: "", style: { setProperty() {}, removeProperty() {} } },
    getElementById() { return null; },
    querySelector(selector) { return selector === "#search input" ? search : null; },
    querySelectorAll(selector) {
      if (selector === "#profiles .keyboard-row") { return page.pills; }
      return selector === ".keyboard-row" ? page.pills.concat(row) : [];
    }
  };
  const sandbox = {
    URL, clearTimeout, console, navigator: { userAgent: "" }, setTimeout,
    chrome: { runtime: {} }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  const run = (file) => vm.runInContext(read(file), sandbox, { filename: file });

  // Knockout probes a document it finds at load time, so the fake one arrives after the libraries.
  POPUP_SCRIPTS.forEach(run);
  sandbox.document = document;
  sandbox.ko.secureBindingsProvider = function() {};
  sandbox.ko.applyBindings = (viewModel) => { page.vm = viewModel; };
  sandbox.ExtensityApi.getState = () => Promise.resolve({ state: popupState("Home") });
  sandbox.ExtensityApi.applyProfile = (name) => {
    page.applied.push(name);
    return page.reject ? Promise.reject(new Error("no")) : Promise.resolve({ state: popupState(name) });
  };
  run("js/index.js");
  await settle();

  assert.equal(page.vm.error(), "", "the first state must apply cleanly");
  const renderPills = () => {
    page.pills = page.vm.profiles.items().map((profile) => focusable("pill " + profile.name()));
    document.activeElement = body;
  };
  renderPills();
  page.vm.profiles.items.subscribe(renderPills);

  page.document = document;
  page.search = search;
  page.press = (key, index, extra) => {
    const event = { currentTarget: page.pills[index], key, prevented: false, ...extra };
    event.preventDefault = () => { event.prevented = true; };
    page.pills[index].focus();
    page.vm.profiles.items()[index].pillKeydown(null, event);
    return event;
  };
  return page;
}

function tagWith(html, fragment) {
  const tag = (html.match(/<[a-z][^>]*>/g) || []).find((candidate) => candidate.includes(fragment));
  assert.ok(tag, "no tag contains " + fragment);
  return tag;
}

test("a bare ProfileModel names its delete button and follows a rename", async () => {
  const page = await loadPopup();
  const ProfileModel = page.vm.profiles.items()[0].constructor;
  assert.equal(ProfileModel.name, "ProfileModel");
  const profile = new ProfileModel("Work", []);
  assert.equal(profile.removeLabel(), "Delete profile \u2068Work\u2069");
  profile.name("Play");
  assert.equal(profile.removeLabel(), "Delete profile \u2068Play\u2069");
  assert.equal(profile.selectLabel(), "Select profile \u2068Play\u2069");
});

for (const key of ["Enter", " "]) {
  test("popup pill: " + JSON.stringify(key) + " applies the profile and keeps focus on the pill", async () => {
    const page = await loadPopup();
    const event = page.press(key, 1);
    await settle();
    assert.deepEqual(page.applied, ["Work"]);
    assert.equal(event.prevented, true);
    assert.equal(page.document.activeElement, page.pills[1], "focus must be on the re-rendered pill");
  });
}

test("popup pill: a mouse activation still returns focus to the search box", async () => {
  const page = await loadPopup();
  page.vm.profiles.items()[1].selectProfile();
  await settle();
  assert.deepEqual(page.applied, ["Work"]);
  assert.equal(page.document.activeElement, page.search);
});

test("popup pill: a held key and unrelated keys do not apply the profile", async () => {
  const page = await loadPopup();
  assert.equal(page.press("Enter", 1, { repeat: true }).prevented, true);
  assert.equal(page.press("Tab", 1).prevented, false);
  assert.equal(page.press("a", 1).prevented, false);
  await settle();
  assert.deepEqual(page.applied, []);
});

test("popup pill: arrows move between keyboard rows without applying", async () => {
  const page = await loadPopup();
  assert.equal(page.press("ArrowDown", 0).prevented, true);
  assert.equal(page.document.activeElement, page.pills[1]);
  page.press("ArrowDown", 1);
  assert.equal(page.document.activeElement.name, "row");
  page.press("ArrowUp", 1);
  assert.equal(page.document.activeElement, page.pills[0]);
  assert.deepEqual(page.applied, []);
});

test("popup pill: a failed apply shows the error and leaves focus on the pill", async () => {
  const page = await loadPopup();
  page.reject = true;
  page.press("Enter", 1);
  await settle();
  assert.equal(page.vm.error(), "no");
  assert.equal(page.document.activeElement, page.pills[1]);
});

test("popup pill: the accessible name carries the full name and the count", async () => {
  const page = await loadPopup();
  assert.equal(page.vm.profiles.items()[1].pillAriaLabel(), "Work, extensions: 2");
});

test("popup profile pills keep a visible keyboard focus ring", () => {
  const css = read("styles/index.css");
  assert.match(css, /#profiles ul\.items li \.profile-pill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
  assert.doesNotMatch(css, /#profiles ul\.items li \.profile-pill:focus-visible\s*\{[^}]*outline:\s*none/);
});

test("popup exposes header, search and main landmarks", () => {
  const html = read("index.html");
  assert.match(html, /<section id="header" class="main" role="banner">/);
  assert.match(html, /<section id="toolbar" class="main" role="navigation" aria-label="Sort extensions">/);
  assert.match(html, /<section id="search" class="main" role="search"/);
  assert.match(html, /<section id="content" class="main" role="main"/);
});

test("popup pill markup is a named toggle button inside a plain list item", () => {
  const html = read("index.html");
  const pill = tagWith(html, "pillKeydown");
  assert.match(pill, /^<div class="profile-pill keyboard-row" role="button" tabindex="0"/);
  // A screen reader clicks the element that has the button role, not a child of it.
  assert.match(pill, /data-sbind="click: selectProfile, /);
  assert.match(pill, /'aria-label': pillAriaLabel, 'aria-pressed': isActive \|\| 'false'/);
  assert.doesNotMatch(html, /<li[^>]*role="button"/);
  assert.match(html, /<ul class="items" aria-label="Profiles" data-sbind="foreach: listedProfiles">/);
});

for (const file of ["index.html", "options.html", "dashboard.html", "profiles.html"]) {
  test(file + " declares its language, image alternatives and error alerts", () => {
    const html = read(file);
    assert.match(html, /<html lang="en">/);
    for (const image of html.match(/<img [^>]*>/g) || []) {
      assert.match(image, /\balt="/, image);
    }
    assert.match(tagWith(html, "text: error"), /role="alert"/);
  });
}

test("toggle buttons expose their pressed state", () => {
  const cases = {
    "index.html": ["setSortAlpha", "setSortFrequency", "setSortRecent"],
    "profiles.html": ["setLayoutLandscape", "setLayoutPortrait", "setSortAlpha", "setSortPopular", "setSortRecent", "setSortProfileCount"],
    "dashboard.html": ["showTabHistory", "showTabGroups", "showTabRules", "showTabAliases", "showTabData", "showTabSyncStatus", "showTabAbout"]
  };
  for (const file of Object.keys(cases)) {
    for (const handler of cases[file]) {
      const tag = tagWith(read(file), "click: " + handler + ",");
      const state = tag.match(/css:\{(?:selected|active): ([^}]+)\}/)[1];
      assert.ok(tag.includes("'aria-pressed': " + state + " || 'false'"), file + " " + handler);
    }
  }
});

test("disclosure buttons expose their expanded state", () => {
  const cases = [
    ["index.html", "click: toggleTableRowAction", "rowExpanded"],
    ["index.html", "click: toggleCompactRowAction", "rowExpanded"],
    ["profiles.html", "click: $parent.toggleExtensionDetails", "$parent.expandedExtensionId() == id()"],
    ["dashboard.html", "click: toggleEnableList", "showEnable"],
    ["dashboard.html", "click: toggleDisableList", "showDisable"]
  ];
  for (const [file, handler, state] of cases) {
    assert.ok(tagWith(read(file), handler).includes("'aria-expanded': " + state + " || 'false'"), file + " " + handler);
  }
});

test("Profiles page rows are real, named buttons that mark the current profile", () => {
  const html = read("profiles.html");
  assert.equal((html.match(/<button type="button" class="profile-select[^>]*'aria-current': /g) || []).length, 4);
  assert.match(tagWith(html, "checked: selected, clickBubble"), /'aria-label': selectLabel/);
  assert.match(tagWith(html, "remove-profile"), /'aria-label': removeLabel/);
});

test("save results and dashboard messages are status regions", () => {
  for (const file of ["options.html", "profiles.html"]) {
    assert.match(tagWith(read(file), 'id="save-result"'), /role="status" data-sbind="text: message"/, file);
  }
  assert.match(read("dashboard.html"), /<div role="status"><p class="status" data-sbind="visible: message, text: message"><\/p><\/div>/);
  assert.match(tagWith(read("dashboard.html"), "value: matchMethod"), /aria-label="Match method"/);
});
