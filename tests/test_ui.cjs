"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

// Exercise the shipped renderer/handlers with a small DOM double. Geometry and
// browser behavior still require browser checks; no application functions are copied.
class Element {
  constructor(tag = "div") {
    this.tag = tag; this.children = []; this.attributes = {};
    this.value = ""; this.hidden = false; this.title = ""; this.text = "";
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.text = ""; this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  reset() {}
  focus() {}
}

function app({runSamples = false} = {}) {
  const elements = new Map();
  const delays = [];
  const context = vm.createContext({
    Intl, Date, clearTimeout, AbortController,
    setTimeout(_callback, delay) { delays.push(delay); return delays.length; },
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
      createElement: tag => new Element(tag),
      addEventListener() {},
    },
  });
  const source = fs.readFileSync(path.join(__dirname, "../static/app.js"), "utf8");
  const startup = source.lastIndexOf("(async () => {");
  assert.ok(startup > 0, "startup boundary must exist");
  vm.runInContext(source.slice(0, startup), context);
  // Disable only chart geometry and network sampling, outside this test's scope.
  vm.runInContext("drawGraphs = () => {}; state.selected = {labels: {}};", context);
  if (!runSamples) vm.runInContext("sample = () => {};", context);
  return {
    context, elements, delays,
    run(code, input) { context.input = input; return vm.runInContext(code, context); },
    get(id) { return context.document.getElementById(id); },
  };
}

function stats(storage, memory = {}, version = "pve-manager/8.4.21/example-build") {
  return {cpu: {}, memory, storage, guests: {}, network: [], errors: {}, version, sampled_at: Date.now() / 1000};
}

test("storage refresh order is natural and stable; labels/metrics follow identity", () => {
  const a = app();
  a.run("state.selected.labels = input", {"storage:LOCAL-lvm2": "SSD", "storage:local-lvm10": "HDD"});
  const entries = [
    Object.freeze({storage: "local-lvm10", type: "lvmthin", used: 10, total: 100, avail: 90, active: true}),
    Object.freeze({storage: "LOCAL-lvm2", type: "lvmthin", used: 20, total: 100, avail: 80, active: true}),
    Object.freeze({storage: "local", type: "dir", used: 30, total: 100, avail: 70, active: true}),
  ];
  for (const order of [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]]) {
    const storage = Object.freeze(order.map(i => entries[i]));
    a.run("renderStats(input)", stats(storage));
    const rows = a.get("storage-body").children;
    assert.deepEqual(rows.map(row => row.children[0].children[0].textContent), ["local", "LOCAL-lvm2", "local-lvm10"]);
    assert.equal(rows[1].children[0].children[1].textContent, "SSD");
    assert.equal(rows[2].children[0].children[1].textContent, "HDD");
    assert.equal(rows[1].children[2].textContent, "20 B / 100 B");
    assert.equal(rows[2].children[3].textContent, "90 B");
    assert.deepEqual(storage.map(x => x.storage), order.map(i => entries[i].storage));
  }
});

test("missing and empty storage remain distinct", () => {
  const a = app();
  a.run("renderStats(input)", stats(null));
  assert.match(a.get("storage-body").textContent, /Storage unavailable/);
  a.run("renderStats(input)", stats([]));
  assert.equal(a.get("storage-body").textContent, "No visible storage entries.");
});

test("storage warning and critical thresholds clear when usage falls", () => {
  const a = app();
  const entries = [84, 85, 94, 95, 100, null].map((used, i) => ({
    storage: `pool${i}`, used, total: 100, active: true,
  }));
  a.run("renderStats(input)", stats(entries));
  const rows = a.get("storage-body").children;
  assert.deepEqual(rows.map(row => row.className || ""), [
    "", "storage-warning", "storage-warning", "storage-critical", "storage-critical", "",
  ]);
  assert.match(rows[1].children[4].textContent, /85% · warning/);
  assert.match(rows[3].children[4].textContent, /95% · critical/);
  assert.equal(rows[5].children[4].textContent, "—");
  a.run("renderStats(input)", stats([{...entries[3], used: 10}]));
  assert.equal(a.get("storage-body").children[0].className || "", "");
});

test("server refresh interval governs sampling, status and retry delay", async () => {
  const a = app({runSamples: true});
  a.run("state.csrf = 'token'; state.selected = {id: 'host1', labels: {}};");
  const respond = data => a.run("fetch = ((data) => async () => ({ok: true, json: async () => data}))(input);", data);
  const load = async interval => {
    respond({hosts: [], refresh_seconds: interval});
    await a.run("loadHosts()");
  };
  await load(5);
  respond(stats([]));
  await a.run("sample()");
  assert.equal(a.delays.at(-1), 5000);
  assert.equal(a.get("sample-note").textContent, "Updates every 5s while visible");
  a.run("fetch = async () => ({ok: false, status: 502, json: async () => ({error: 'Unavailable'})});");
  for (let i = 0; i < 3; i++) await a.run("sample()");
  assert.equal(a.delays.at(-1), 30000);
  assert.match(a.get("sample-note").textContent, /Retrying every 30s/);
  respond(stats([]));
  await a.run("sample()");
  assert.equal(a.delays.at(-1), 5000);
  await load(60);
  a.run("state.failures = 2; fetch = async () => ({ok: false, status: 502, json: async () => ({error: 'Unavailable'})});");
  await a.run("sample()");
  assert.equal(a.delays.at(-1), 60000);
  await load(0);
  assert.equal(a.run("state.refreshSeconds"), 10);
});

const hosts = () => [
  {id: "ten", name: "host10", provider: "Provider Z", location: "Location Z"},
  {id: "other-provider", name: "aaa", provider: "Provider A", location: "Location A"},
  {id: "other-location", name: "aaa", provider: "Provider Z", location: "Location A"},
  {id: "two", name: "HOST2", provider: "Provider Z", location: "Location Z"},
];

test("initial selection matches nested tree order, not global name order", async () => {
  const a = app();
  const inventory = Object.freeze(hosts().map(Object.freeze));
  a.run("state.hosts = input; renderTree();", inventory);
  const firstButton = a.get("tree").children[0].children[1].children[1];
  assert.equal(firstButton.children[1].textContent, "HOST2");
  assert.equal(a.run("firstHostInTree().id"), "two");
  // Run the actual async unlock flow with a fixture-only host-list response.
  a.run("api = async () => ({hosts: state.hosts}); $('search').value = 'stale search';");
  await a.run("unlock()");
  assert.equal(a.run("state.selected.id"), "two");
  assert.equal(a.get("search").value, "");
  assert.deepEqual(inventory.map(h => h.id), ["ten", "other-provider", "other-location", "two"]);
});

test("settings return retains selection or falls back to first displayed host", () => {
  const a = app();
  a.run("state.hosts = input; state.selected = state.hosts[0];", hosts());
  a.get("back-button").onclick();
  assert.equal(a.run("state.selected.id"), "ten");
  a.run("state.selected = {id: 'removed'}; $('search').value = 'stale';");
  a.get("back-button").onclick();
  assert.equal(a.run("state.selected.id"), "two");
  assert.equal(a.get("search").value, "");
});

test("empty inventory opens the empty view", async () => {
  const a = app();
  assert.equal(a.run("firstHostInTree()"), null);
  a.run("api = async () => ({hosts: []});");
  await a.run("unlock()");
  assert.equal(a.get("empty").hidden, false);
  assert.equal(a.get("overview").hidden, true);
});

test("RAM uses available then free, accepts zero and rejects invalid values", () => {
  const a = app(), GiB = 1024 ** 3;
  a.run("renderStats(input)", stats([], {available: 10*GiB, free: 2*GiB}));
  assert.equal(a.get("ram-value").textContent, "10 GiB");
  assert.equal(a.get("ram-spec").textContent, "Available memory");
  a.run("renderStats(input)", stats([], {free: 2*GiB}));
  assert.equal(a.get("ram-value").textContent, "2 GiB");
  assert.match(a.get("ram-spec").textContent, /^Free memory/);
  a.run("renderStats(input)", stats([], {available: 0, free: GiB}));
  assert.equal(a.get("ram-value").textContent, "0 B");
  assert.equal(a.get("ram-spec").textContent, "Available memory");
  for (const value of [undefined, null, -1, NaN, Infinity, "12"]) {
    a.run("renderStats(input)", stats([], {available: value, free: 0}));
    assert.equal(a.get("ram-value").textContent, "0 B");
    assert.match(a.get("ram-spec").textContent, /^Free memory/);
    a.run("renderStats(input)", stats([], {free: value, total: GiB, used: 1}));
    assert.equal(a.get("ram-value").textContent, "—");
  }
});

test("api reports readable errors for JSON, non-JSON and network failures", async () => {
  const a = app();
  const reply = (status, ok, body) => async () => ({status, ok, json: async () => JSON.parse(body)});
  a.run("fetch = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };");
  await assert.rejects(a.run('api("/api/hosts")'), error => error.name === "AbortError");
  a.run("fetch = async () => ({ok: true, json: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }});");
  await assert.rejects(a.run('api("/api/hosts")'), error => error.name === "AbortError");
  a.run("state.selected = {id: 'x'}; state.csrf = 'token';");
  a.run("fetch = input;", reply(503, false, '{"error":"Configuration is unavailable."}'));
  await assert.rejects(a.run('api("/api/hosts")'), /Configuration is unavailable\./);
  a.run("fetch = input;", reply(502, false, "<html>Bad Gateway</html>"));
  await assert.rejects(a.run('api("/api/hosts")'), /^Error: Request failed \(502\)\.$/);
  a.run("fetch = async () => { throw new TypeError('Failed to fetch'); };");
  await assert.rejects(a.run('api("/api/hosts")'), /Cannot reach the monitor\./);
  a.run("fetch = input;", reply(200, true, "not json"));
  await assert.rejects(a.run('api("/api/hosts")'), /unreadable response/);
  a.run("fetch = input;", reply(200, true, '{"hosts":[]}'));
  assert.deepEqual(await a.run('api("/api/hosts")'), {hosts: []});
});

test("api locks the view on 401 but keeps working for the login endpoint", async () => {
  const a = app();
  a.run("state.csrf = 'token'; $('shell').hidden = false;");
  a.run("fetch = async () => ({status: 401, ok: false, json: async () => ({error: 'Access key required.'})});");
  await assert.rejects(a.run('api("/api/hosts")'), /Access key required\./);
  assert.equal(a.run("state.csrf"), "");
  assert.equal(a.get("shell").hidden, true);
  a.run("fetch = async () => ({status: 401, ok: false, json: async () => ({error: 'Incorrect access key.'})});");
  await assert.rejects(a.run('api("/api/login", {method: "POST"})'), /Incorrect access key\./);
  assert.equal(a.get("login").hidden, false);
});

test("version formatting and stale details reset when changing host", () => {
  const a = app();
  a.run("renderStats(input)", stats([], {available: 1}));
  assert.equal(a.get("version").textContent, "Proxmox VE · 8.4.21");
  assert.equal(a.get("version").title, "pve-manager/8.4.21/example-build");
  a.run("renderStats(input)", stats([], {}, "<img src=x>"));
  assert.equal(a.get("version").textContent, "Proxmox VE · <img src=x>");
  assert.equal(a.get("version").children.length, 0);
  a.run("renderStats(input)", stats([], {}, null));
  assert.equal(a.get("version").textContent, "Proxmox VE · version unavailable");
  a.run("selectHost(input)", {...hosts()[0], labels: {}});
  assert.equal(a.get("version").textContent, "Proxmox VE · waiting for data");
  assert.equal(a.get("version").title, "");
  assert.equal(a.get("ram-spec").textContent, "Waiting for memory data");
  assert.equal(a.get("ram-spec").title, "");
});
