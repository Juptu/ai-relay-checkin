import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const code = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
const p2 = (n) => String(n).padStart(2, "0");
function cycleFor(dueTime, now = new Date()) {
  const [h, m] = dueTime.split(":").map(Number);
  const boundary = new Date(now);
  boundary.setHours(0, h * 60 + m - 10, 0, 0);
  if (now.getTime() < boundary.getTime()) boundary.setDate(boundary.getDate() - 1);
  return `${boundary.getFullYear()}-${p2(boundary.getMonth() + 1)}-${p2(boundary.getDate())}`;
}

function makeSite(patch = {}) {
  return {
    id: "xingchiapi", name: "星驰API",
    url: "https://api.xingchiapi.com/",
    checkinUrl: "https://api.xingchiapi.com/dashboard",
    apiPath: "/api/v1/user/checkin", type: "sub2api", enabled: true,
    dueTime: "00:10", oauth: "",
    lastStatus: "", lastMessage: "", lastRunAt: "",
    lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
    ...patch,
  };
}

function loadBackground(store, opts = {}) {
  const timers = [];
  const alarms = [];
  const tabsCreated = [];
  const notifications = [];
  const listeners = {};
  let tabSeq = 0;
  const chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(
          keys.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])),
        set: async (patch) => { Object.assign(store, structuredClone(patch)); },
      },
    },
    alarms: {
      clear: async () => true,
      create: (name, info) => alarms.push({ name, ...info }),
      onAlarm: { addListener: (fn) => { listeners.alarm = fn; } },
    },
    tabs: {
      create: async ({ url }) => {
        const tab = { id: ++tabSeq, url, status: "complete", windowId: 1 };
        tabsCreated.push(tab);
        return tab;
      },
      get: (id, cb) => cb(tabsCreated.find((t) => t.id === id)),
      update: async () => ({}),
      remove: async () => {},
      onUpdated: { addListener() {}, removeListener() {} },
    },
    scripting: {
      executeScript: async () => [{
        result: opts.result || { status: "success", message: "签到成功" },
      }],
    },
    notifications: { create: (id, n) => notifications.push(n) },
    permissions: { contains: async () => true },
    cookies: { getAll: async () => [], set: async () => {}, remove: async () => {} },
    windows: { get: async () => ({}), update: async () => {} },
    runtime: {
      lastError: null,
      onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
      onStartup: { addListener: (fn) => { listeners.startup = fn; } },
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
    },
  };
  const context = {
    console, URL, structuredClone, chrome,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  async function flush() {
    for (let i = 0; i < 200; i++) {
      for (const t of timers.splice(0)) t.fn();
      await Promise.resolve();
    }
  }
  return { alarms, tabsCreated, notifications, listeners, flush };
}

function baseStore(sites) {
  return {
    sites, settings: { time: "00:10", notify: true }, logs: [], presetsVersion: 6,
  };
}

test("扩展：启动时已签零打扰，只设下次到期 alarm", async () => {
  const store = baseStore([makeSite({ lastSuccessDate: cycleFor("00:10") })]);
  const bg = loadBackground(store);
  let started = bg.listeners.startup();
  await bg.flush();
  await started;
  assert.equal(bg.tabsCreated.length, 0);
  assert.equal(bg.notifications.length, 0);
  const alarm = bg.alarms.filter((a) => a.name === "checkin-next").at(-1);
  assert.ok(alarm && alarm.when > Date.now(), "alarm 应设到未来到期时刻");
  assert.ok(!bg.alarms.some((a) => a.periodInMinutes), "不应再有周期轮询 alarm");
});

test("扩展：到期站启动补签一次，计数并汇总通知", async () => {
  const store = baseStore([makeSite()]);
  const bg = loadBackground(store);
  const started = bg.listeners.startup();
  await bg.flush();
  await started;
  assert.equal(bg.tabsCreated.length, 1);
  assert.equal(store.sites[0].attempts, 1);
  assert.equal(store.sites[0].lastSuccessDate, cycleFor("00:10"));
  assert.equal(bg.notifications.length, 1);
  assert.match(bg.notifications[0].message, /星驰API：签到成功/);
});

test("扩展：失败指数退避与每周期自动尝试上限", async () => {
  const store = baseStore([makeSite()]);
  const bg = loadBackground(store, { result: { status: "error", message: "接口异常" } });
  const started = bg.listeners.startup();
  await bg.flush();
  await started;
  assert.equal(bg.tabsCreated.length, 1);
  const retry1 = new Date(store.sites[0].nextRetryAt).getTime() - Date.now();
  assert.ok(retry1 > 25 * 60 * 1000 && retry1 <= 30 * 60 * 1000, "第一次失败退避约 30 分钟");

  // 退避内 alarm 触发也不开标签
  let alarmed = bg.listeners.alarm({ name: "checkin-next" });
  await bg.flush();
  await alarmed;
  assert.equal(bg.tabsCreated.length, 1);

  // 退避到期：第二次尝试，退避约 1 小时
  store.sites[0].nextRetryAt = new Date(Date.now() - 1000).toISOString();
  alarmed = bg.listeners.alarm({ name: "checkin-next" });
  await bg.flush();
  await alarmed;
  assert.equal(bg.tabsCreated.length, 2);
  assert.equal(store.sites[0].attempts, 2);
  const retry2 = new Date(store.sites[0].nextRetryAt).getTime() - Date.now();
  assert.ok(retry2 > 55 * 60 * 1000 && retry2 <= 60 * 60 * 1000, "第二次失败退避约 1 小时");

  // 已达上限：退避到期也不再自动开
  store.sites[0].nextRetryAt = new Date(Date.now() - 1000).toISOString();
  alarmed = bg.listeners.alarm({ name: "checkin-next" });
  await bg.flush();
  await alarmed;
  assert.equal(bg.tabsCreated.length, 2);
});

test("扩展：手动全部签到绕过退避上限，但跳过已 done", async () => {
  const cycle = cycleFor("00:10");
  const store = baseStore([
    makeSite({
      attemptsCycle: cycle, attempts: 2, lastFailCycle: cycle, failCount: 2,
      nextRetryAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    }),
    makeSite({
      id: "omniai", name: "OmniAi", url: "https://sub.omniai.cc/",
      checkinUrl: "https://sub.omniai.cc/custom/daily-checkin",
      lastSuccessDate: cycle,
    }),
  ]);
  const bg = loadBackground(store);
  const resp = await new Promise((resolve) => {
    bg.listeners.message({ action: "checkinAll" }, null, resolve);
    bg.flush();
  });
  await bg.flush();
  assert.equal(resp.ok, true);
  assert.equal(bg.tabsCreated.length, 1);
  assert.match(bg.tabsCreated[0].url, /xingchiapi/);
});
