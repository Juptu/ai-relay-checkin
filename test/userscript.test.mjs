import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const code = readFileSync(new URL("../userscript/relay-checkin.user.js", import.meta.url), "utf8");

const PRESETS = [
  { id: "xingchiapi", dueTime: "00:10" },
  { id: "anyrouter", dueTime: "08:10" },
  { id: "agentrouter", dueTime: "00:10" },
  { id: "omniai", dueTime: "00:10" },
  { id: "chatflowsai", dueTime: "12:10" },
];
const p2 = (n) => String(n).padStart(2, "0");
function cycleFor(dueTime, now = new Date()) {
  const [h, m] = dueTime.split(":").map(Number);
  const boundary = new Date(now);
  boundary.setHours(0, h * 60 + m - 10, 0, 0);
  if (now.getTime() < boundary.getTime()) boundary.setDate(boundary.getDate() - 1);
  return `${boundary.getFullYear()}-${p2(boundary.getMonth() + 1)}-${p2(boundary.getDate())}`;
}
function doneAll(store, except = []) {
  for (const s of PRESETS) {
    if (!except.includes(s.id)) store.set(`done:${s.id}`, cycleFor(s.dueTime));
  }
}

function loadPage(store, opts = {}) {
  const timers = [];
  const idle = [];
  const opened = [];
  const notifications = [];
  const menus = {};
  const storage = new Map(Object.entries(opts.storage || {}));
  const el = () => ({
    style: {}, textContent: "", remove() {}, addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
  });
  const context = {
    console, URL,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    requestIdleCallback: (fn) => { idle.push(fn); return idle.length; },
    GM_getValue: (k, d) => (store.has(k) ? structuredClone(store.get(k)) : d),
    GM_setValue: (k, v) => store.set(k, structuredClone(v)),
    GM_notification: (n) => notifications.push(n),
    GM_openInTab: (url) => opened.push(url),
    GM_registerMenuCommand: (name, fn) => { menus[name] = fn; },
    document: {
      createElement: el,
      body: { appendChild() {} },
      getElementById: () => null,
      querySelectorAll: () => [],
    },
    location: {
      hostname: opts.host || "example.com",
      pathname: "/",
      href: `https://${opts.host || "example.com"}/`,
    },
    localStorage: {
      get length() { return storage.size; },
      key: (i) => [...storage.keys()][i] ?? null,
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    fetch: opts.fetch || (async () => { throw new Error("不应发请求"); }),
    alert: () => {},
  };
  context.window = { close() {}, open: (u) => opened.push(u) };
  context.window.top = context.window;
  context.window.self = context.window;
  vm.createContext(context);
  vm.runInContext(code, context);
  return {
    timers, idle, opened, notifications, menus,
    runIdle() { idle.splice(0).forEach((fn) => fn()); },
    runTimers(maxMs = Infinity) {
      for (let round = 0; round < 20; round++) {
        const due = timers.filter((t) => t.ms <= maxMs && !t.done);
        if (!due.length) break;
        for (const t of due) { t.done = true; t.fn(); }
      }
    },
    async flush() {
      for (let i = 0; i < 30; i++) {
        this.runTimers(60000);
        await Promise.resolve();
      }
    },
  };
}

test("油猴：今天已签，打开浏览器不开任何标签、不通知", async () => {
  const store = new Map();
  doneAll(store);
  const page = loadPage(store);
  page.runIdle();
  await page.flush();
  assert.deepEqual(page.opened, []);
  assert.deepEqual(page.notifications, []);
  // 只留一个指向下次到期时刻的定时器，没有轮询
  assert.ok(page.timers.some((t) => t.ms > 60 * 1000));
  // 手动全部签到也不重复签已 done
  page.menus["立即签到全部站点"]();
  assert.deepEqual(page.opened, []);
});

test("油猴：多标签页恢复只巡检一次", async () => {
  const store = new Map();
  doneAll(store, ["xingchiapi"]);
  const pages = [loadPage(store), loadPage(store), loadPage(store)];
  for (const p of pages) { p.runIdle(); await p.flush(); }
  const totalOpened = pages.flatMap((p) => p.opened);
  assert.equal(totalOpened.length, 1);
  assert.match(totalOpened[0], /xingchiapi/);
  assert.equal(store.get("attempts:xingchiapi").count, 1);
});

test("油猴：巡检锁被其他标签页持有时不巡检", async () => {
  const store = new Map();
  doneAll(store, ["xingchiapi"]);
  store.set("patrol:lock", { owner: "other-tab", expires: Date.now() + 60000 });
  const page = loadPage(store);
  page.runIdle();
  await page.flush();
  assert.deepEqual(page.opened, []);
});

test("油猴：未到期不巡检，定时器设到到期时刻", async () => {
  const store = new Map();
  doneAll(store);
  // 重置后、签到时间前 10 分钟窗口内才是未到期（更早算补上一周期）
  const in2h = new Date(Date.now() + 5 * 60 * 1000);
  store.set("customSites", [{
    id: "custom-later.example", name: "Later", host: "later.example",
    url: "https://later.example/", type: "auto", apiPath: "",
    dueTime: `${p2(in2h.getHours())}:${p2(in2h.getMinutes())}`,
  }]);
  const page = loadPage(store);
  page.runIdle();
  await page.flush();
  assert.deepEqual(page.opened, []);
  assert.equal(page.idle.length, 0); // 没到期连空闲巡检都不排
  const timer = page.timers.find((t) => t.ms > 60 * 1000 && t.ms < 15 * 60 * 1000);
  assert.ok(timer, "应有指向约 5 分钟后到期时刻的定时器");
});

test("油猴：失败退避与每周期自动尝试上限 2 次", async () => {
  const store = new Map();
  doneAll(store, ["xingchiapi"]);
  const cycle = cycleFor("00:10");
  // 第一次失败后退避中：不开
  store.set("attempts:xingchiapi", { cycle, count: 1 });
  store.set("fail:xingchiapi", {
    cycle, at: Date.now(), count: 1, status: "error",
    nextRetryAt: Date.now() + 30 * 60 * 1000,
  });
  let page = loadPage(store);
  page.runIdle(); await page.flush();
  assert.deepEqual(page.opened, []);

  // 退避到期：第二次自动尝试
  const fail = store.get("fail:xingchiapi");
  fail.nextRetryAt = Date.now() - 1000;
  store.set("fail:xingchiapi", fail);
  store.delete("patrol:lastAt"); store.delete("patrol:lock");
  page = loadPage(store);
  page.runIdle(); await page.flush();
  assert.equal(page.opened.length, 1);
  assert.equal(store.get("attempts:xingchiapi").count, 2);

  // 第二次也失败且退避到期：已达上限，本周期不再自动开
  store.set("fail:xingchiapi", {
    cycle, at: Date.now(), count: 2, status: "error", nextRetryAt: Date.now() - 1000,
  });
  store.set("opened:xingchiapi", Date.now() - 11 * 60 * 1000);
  store.set("last:xingchiapi", { status: "error", message: "x", at: new Date().toISOString() });
  store.delete("patrol:lastAt"); store.delete("patrol:lock"); store.delete("patrol:batch");
  page = loadPage(store);
  page.runIdle(); await page.flush();
  assert.deepEqual(page.opened, []);
});

test("油猴：手动签到绕过退避与上限，但不重复签已 done", async () => {
  const store = new Map();
  doneAll(store, ["xingchiapi"]);
  const cycle = cycleFor("00:10");
  store.set("attempts:xingchiapi", { cycle, count: 2 });
  store.set("fail:xingchiapi", {
    cycle, at: Date.now(), count: 2, status: "needs-login",
    nextRetryAt: Date.now() + 12 * 3600 * 1000,
  });
  const page = loadPage(store);
  page.menus["立即签到全部站点"]();
  assert.equal(page.opened.length, 1);
  assert.match(page.opened[0], /xingchiapi/);
});

test("油猴：批次汇总只发一条通知，already 静默", async () => {
  // success：一条汇总
  let store = new Map();
  doneAll(store, ["xingchiapi"]);
  let page = loadPage(store);
  page.runIdle(); await page.flush();
  assert.equal(page.opened.length, 1);
  const okFetch = async (path, opts = {}) => ({
    status: 200, ok: true,
    text: async () => JSON.stringify(opts.method === "POST"
      ? { success: true, data: { amount: 5 } }
      : { success: true, data: { claimed_today: false } }),
  });
  const sitePage = loadPage(store, {
    host: "api.xingchiapi.com", storage: { auth_token: "tok" }, fetch: okFetch,
  });
  await sitePage.flush();
  assert.equal(store.get("done:xingchiapi"), cycleFor("00:10"));
  assert.equal(sitePage.notifications.length, 1);
  assert.match(sitePage.notifications[0].text, /星驰API：签到成功/);

  // already：零通知
  store = new Map();
  doneAll(store, ["xingchiapi"]);
  page = loadPage(store);
  page.runIdle(); await page.flush();
  const alreadyFetch = async () => ({
    status: 200, ok: true,
    text: async () => JSON.stringify({ success: true, data: { claimed_today: true } }),
  });
  const sitePage2 = loadPage(store, {
    host: "api.xingchiapi.com", storage: { auth_token: "tok" }, fetch: alreadyFetch,
  });
  await sitePage2.flush();
  assert.equal(store.get("done:xingchiapi"), cycleFor("00:10"));
  assert.deepEqual(sitePage2.notifications, []);
});
