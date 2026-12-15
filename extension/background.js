// 中转站每日自动签到 - background service worker
// 原理：每天定时在后台打开站点页面，沿用浏览器已登录会话，
// 在页面上下文里调用站点自己的签到接口。插件不保存密码、不导出令牌。

// type: sub2api | newapi | login（登录即签到，如 AgentRouter）| auto
// checkinUrl: 签到页地址（签到按钮所在的页面），可空
// apiPath: 自定义签到接口路径，可空（用该类型的默认接口）
// dueTime: 该站每天几点后签（本地时间），可空（用全局设置）
const DEFAULT_SITES = [
  {
    id: "xingchiapi",
    name: "星驰API",
    url: "https://api.xingchiapi.com/",
    checkinUrl: "https://api.xingchiapi.com/dashboard",
    apiPath: "/api/v1/user/checkin",
    type: "sub2api",
    enabled: true,
    dueTime: "",
    oauth: "",
    lastStatus: "", lastMessage: "", lastRunAt: "", lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
  },
  {
    id: "anyrouter",
    name: "AnyRouter",
    url: "https://anyrouter.top/",
    checkinUrl: "https://anyrouter.top/profile",
    apiPath: "/api/user/checkin",
    type: "newapi",
    enabled: true,
    // AnyRouter 按 UTC 判日，北京时间 08:00 后才是新的一天
    dueTime: "08:10",
    oauth: "",
    lastStatus: "", lastMessage: "", lastRunAt: "", lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
  },
  {
    id: "agentrouter",
    name: "AgentRouter",
    url: "https://agentrouter.org/",
    checkinUrl: "https://agentrouter.org/console",
    apiPath: "",
    type: "login",
    enabled: true,
    dueTime: "",
    oauth: "github", // 默认 GitHub 登录；也可在弹窗里改成 linuxdo
    lastStatus: "", lastMessage: "", lastRunAt: "", lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
  },
  {
    id: "omniai",
    name: "OmniAi",
    url: "https://sub.omniai.cc/",
    checkinUrl: "https://sub.omniai.cc/custom/daily-checkin",
    apiPath: "",
    type: "sub2api",
    enabled: true,
    dueTime: "",
    oauth: "",
    lastStatus: "", lastMessage: "", lastRunAt: "", lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
  },
  {
    id: "chatflowsai",
    name: "ChatflowsAI",
    url: "https://ai.chatflowsai.com/",
    checkinUrl: "https://ai.chatflowsai.com/custom/daily-checkin",
    apiPath: "",
    type: "sub2api",
    enabled: true,
    // 该站中午 12:00 重置签到
    dueTime: "12:10",
    oauth: "",
    lastStatus: "", lastMessage: "", lastRunAt: "", lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
  },
];
const PRESETS_VERSION = 6;

const DEFAULT_SETTINGS = { time: "00:10", notify: true };

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function getState() {
  const data = await chrome.storage.local.get(["sites", "settings", "logs"]);
  return {
    sites: Array.isArray(data.sites) ? data.sites : structuredClone(DEFAULT_SITES),
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    logs: Array.isArray(data.logs) ? data.logs : [],
  };
}

async function saveState(patch) {
  await chrome.storage.local.set(patch);
}

async function ensureDefaults() {
  const data = await chrome.storage.local.get(["sites", "settings", "presetsVersion"]);
  const patch = {};
  if (!Array.isArray(data.sites)) {
    patch.sites = structuredClone(DEFAULT_SITES);
    patch.presetsVersion = PRESETS_VERSION;
  } else if ((data.presetsVersion || 1) < PRESETS_VERSION) {
    // 升级时把新预置站点补进来，已有的站点配置不动
    const ids = new Set(data.sites.map((x) => x.id));
    patch.sites = [
      ...data.sites.map((x) => {
        let site = { attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "", ...x };
        if (site.id === "agentrouter" && !site.oauth) site = { ...site, oauth: "github" };
        // v1.2.3 起 lastSuccessDate 按各站重置周期记（见 siteCycleStr），
        // 旧版按本地日期记的值对单独设了签到时间的站不可靠，清掉让它
        // 到点后复查一次（已签会返回 already，不会重复领取）。
        if ((data.presetsVersion || 1) < 5 && site.dueTime && site.lastSuccessDate) site = { ...site, lastSuccessDate: "" };
        return site;
      }),
      ...structuredClone(DEFAULT_SITES).filter((x) => !ids.has(x.id)),
    ];
    patch.presetsVersion = PRESETS_VERSION;
  }
  if (!data.settings) patch.settings = { ...DEFAULT_SETTINGS };
  if (Object.keys(patch).length) await saveState(patch);
}

// 精确调度：算所有启用站的下一次到期时刻，alarm 直接设到那一刻（+抖动），
// 不再每 30 分钟轮询。不同站点重置时间不同（00:00 / 08:00 / 12:00）
// 各自到期各自触发；浏览器当时没开，启动时只在有到期站才补签。
async function scheduleNext() {
  await chrome.alarms.clear("daily-checkin");
  await chrome.alarms.clear("checkin-tick");
  await chrome.alarms.clear("checkin-next");
  const { sites, settings } = await getState();
  const states = sites.filter((s) => s.enabled).map((s) => siteState(s, settings));
  if (!states.length) return;
  const nextAt = Math.min(...states.map((st) => st.nextAt.getTime()));
  const jitter = 5000 + Math.random() * 25000;
  chrome.alarms.create("checkin-next", { when: Math.max(Date.now() + 30000, nextAt + jitter) });
}

function dueMinutes(site, settings) {
  const t = site.dueTime || (settings && settings.time) || "00:10";
  const [h, m] = String(t).split(":").map((x) => parseInt(x, 10));
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 10);
}

// 该站当前签到周期标识。约定签到时间 = 站点重置时间 + 10 分钟
// （00:10→00:00 重置、AnyRouter 08:10→北京时间 08:00 即 UTC 00:00 重置、
// ChatflowsAI 12:10→12:00 重置），所以周期从签到时间前 10 分钟起算。
// 这样重置前手动补签（如 07:xx 补 AnyRouter 上一个 UTC 日）记的是
// 上一周期，不会把重置后新周期的自动签到误判为“今天已签”而跳过。
function siteCycleStr(site, settings, now = new Date()) {
  const boundary = new Date(now);
  boundary.setHours(0, dueMinutes(site, settings) - 10, 0, 0);
  if (now.getTime() < boundary.getTime()) boundary.setDate(boundary.getDate() - 1);
  return todayStr(boundary);
}

const AUTO_ATTEMPT_LIMIT = 2; // 每周期自动尝试上限

// 指数退避：30 分钟 → 1 小时 → 2 小时…普通站封顶 3 小时，login 型封顶 6 小时
function backoffMs(site, failCount) {
  const cap = (site.type === "login" ? 6 : 3) * 3600 * 1000;
  return Math.min(30 * 60 * 1000 * 2 ** Math.max(0, failCount - 1), cap);
}

function attemptsOf(site, cycle) {
  if (site.attemptsCycle === cycle) return site.attempts || 0;
  // 旧版没有 attempts 记录：本周期失败过至少算尝试过 1 次
  return site.lastFailCycle === cycle ? 1 : 0;
}

// 只读本地状态：该站现在该不该动、下次什么时候动（面板展示共用同一套口径）
function siteState(site, settings, now = new Date()) {
  // 到期时刻属于当前周期：重置前（如 AnyRouter 早上 07:xx、ChatflowsAI
  // 上午）当前周期是昨天开始的，到期时刻也是昨天的签到时间，早已过去，
  // 应立即自动补签，而不是等到今天的签到时间把上一周期漏掉。
  // 只有重置后、签到时间前那 10 分钟窗口（08:00–08:10）才需要等。
  const due = new Date(now);
  due.setHours(0, dueMinutes(site, settings), 0, 0);
  const boundary = new Date(now);
  boundary.setHours(0, dueMinutes(site, settings) - 10, 0, 0);
  if (now.getTime() < boundary.getTime()) due.setDate(due.getDate() - 1);
  const cycle = siteCycleStr(site, settings, now);
  const nextCycleDue = new Date(due.getTime() + 24 * 3600 * 1000);
  const attempts = attemptsOf(site, cycle);
  const base = { cycle, dueAt: due, nextCycleDue, attempts };
  if (site.lastSuccessDate === cycle) {
    return { ...base, status: "done", nextAt: nextCycleDue };
  }
  if (now.getTime() < due.getTime()) {
    return { ...base, status: "waiting", nextAt: due };
  }
  if (attempts >= AUTO_ATTEMPT_LIMIT) {
    return { ...base, status: "exhausted", nextAt: nextCycleDue };
  }
  if (site.lastFailCycle === cycle && site.lastRunAt) {
    const failCount = site.failCount || 1;
    // 旧版没有 nextRetryAt，按第一次失败的退避推算
    const nextRetryAt = site.nextRetryAt
      ? new Date(site.nextRetryAt).getTime()
      : new Date(site.lastRunAt).getTime() + backoffMs(site, failCount);
    if (now.getTime() < nextRetryAt) {
      return { ...base, status: "backoff", nextAt: new Date(nextRetryAt) };
    }
  }
  return { ...base, status: "due", nextAt: now };
}

function siteDue(site, settings, now = new Date()) {
  return siteState(site, settings, now).status === "due";
}

// 把一次签到结果写回站点记录（退避/尝试计数在此统一维护）
function applyResult(site, settings, result) {
  const now = new Date();
  const cycle = siteCycleStr(site, settings, now);
  const changed = site.lastStatus !== result.status;
  site.lastStatus = result.status;
  site.lastMessage = result.message;
  site.lastRunAt = now.toISOString();
  if (result.status === "success" || result.status === "already") {
    site.lastSuccessDate = cycle;
    site.lastFailCycle = "";
    site.failCount = 0;
    site.nextRetryAt = "";
  } else {
    const count = (site.lastFailCycle === cycle ? site.failCount || 1 : 0) + 1;
    site.lastFailCycle = cycle;
    site.failCount = count;
    // needs-login 自动重试没用，退避到本周期结束；手动签到不受影响
    site.nextRetryAt = new Date(result.status === "needs-login"
      ? siteState(site, settings, now).nextCycleDue.getTime()
      : now.getTime() + backoffMs(site, count)).toISOString();
  }
  return changed;
}

async function addLog(entry) {
  const { logs } = await getState();
  logs.unshift({ at: new Date().toISOString(), ...entry });
  await saveState({ logs: logs.slice(0, 100) });
}

function waitTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(false);
    }, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return;
      if (tab && tab.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(true);
      }
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 在站点页面上下文里执行的签到逻辑（会被序列化注入，必须自包含）
// type: "sub2api" | "newapi" | "auto"
// 返回 { status: success|already|needs-login|disabled|unsupported|error, message, amount? }
// ---------------------------------------------------------------------------
async function pageCheckin(type, customPath, domOnly) {
  const sleepInPage = (ms) => new Promise((r) => setTimeout(r, ms));

  function msgOf(data) {
    if (!data || typeof data !== "object") return "";
    return String(data.message || data.msg || data.error || data.detail || "");
  }

  function deepFind(obj, keys, depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 4) return undefined;
    for (const k of keys) {
      if (k in obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === "object") {
        const hit = deepFind(v, keys, depth + 1);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  }

  function alreadyChecked(data) {
    const flag = deepFind(data, [
      "claimed_today", "checked_in", "checked_in_today", "checkedIn", "is_checked_in",
      "today_checked", "signed_today", "has_checked_in", "already_checked_in",
    ]);
    if (flag === true) return true;
    const m = msgOf(data);
    return /已签到|已经签到|今日已|已领取|already.*(check|sign|claim)/i.test(m);
  }

  function amountOf(data) {
    const v = deepFind(data, [
      "amount", "reward", "reward_amount", "quota_awarded", "awarded", "bonus",
    ]);
    return v === undefined ? undefined : v;
  }

  async function fetchJson(path, options = {}) {
    const res = await fetch(path, { credentials: "include", ...options });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { /* 非 JSON 响应 */ }
    return { status: res.status, ok: res.ok, data, text: text.slice(0, 300) };
  }

  function isSuccess(data) {
    if (!data || typeof data !== "object") return false;
    if (data.success === true) return true;
    if (data.code === 0 || data.code === 200 || data.code === "0") return true;
    if (data.status === "success" || data.status === "ok") return true;
    return false;
  }

  // ---- DOM 兜底：找页面上的签到按钮点一下 ----
  async function domFallback() {
    // SPA 页面按钮可能晚出现，轮询等几秒
    for (let i = 0; i < 6; i++) {
      const hit = await domFallbackOnce();
      if (hit) return hit;
      await sleepInPage(600);
    }
    return null;
  }

  async function domFallbackOnce() {
    const els = Array.from(
      document.querySelectorAll('button, a, [role="button"], input[type="button"]')
    );
    const label = (el) => (el.innerText || el.value || el.textContent || "").trim();
    const done = els.find((el) => /已签到|今日已签|已领取/.test(label(el)));
    if (done) return { status: "already", message: "页面显示今日已签到" };
    const btn = els.find((el) => {
      const t = label(el);
      return /每日签到|立即签到|签到领取|签到|check[\s-]?in/i.test(t)
        && !/已签到|已领取/.test(t)
        && !el.disabled
        && el.offsetParent !== null;
    });
    if (!btn) return null;
    btn.click();
    await sleepInPage(1800);
    const after = Array.from(document.querySelectorAll("button, a, [role=\"button\"]"))
      .some((el) => /已签到|今日已签|已领取/.test(label(el)));
    return {
      status: "success",
      message: after ? "已点击签到按钮，页面显示已签到" : "已点击签到按钮，请确认额度到账",
    };
  }

  // ---- Sub2API：JWT 在 localStorage，签到接口 /api/v1/user/checkin ----
  async function sub2apiCheckin() {
    function readToken() {
      let t = localStorage.getItem("auth_token") || localStorage.getItem("access_token") || "";
      if (t && t.startsWith("{")) {
        try {
          const parsed = JSON.parse(t);
          t = parsed.access_token || parsed.auth_token || parsed.token || "";
        } catch (_) { t = ""; }
      }
      return t.replace(/^"|"$/g, "");
    }

    let token = readToken();
    if (!token) {
      return { status: "needs-login", message: "未检测到登录状态，请先在浏览器里登录该站" };
    }

    async function refreshToken() {
      const rt = localStorage.getItem("refresh_token");
      if (!rt) return false;
      try {
        const r = await fetchJson("/api/v1/auth/refresh", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: rt }),
        });
        if (!r.ok) return false;
        const nt = deepFind(r.data, ["access_token", "auth_token", "token"]);
        if (!nt) return false;
        token = String(nt);
        localStorage.setItem("auth_token", token);
        const nrt = deepFind(r.data, ["refresh_token"]);
        if (nrt) localStorage.setItem("refresh_token", String(nrt));
        const exp = deepFind(r.data, ["expires_at", "token_expires_at", "expires_in"]);
        if (exp) localStorage.setItem("token_expires_at", String(exp));
        return true;
      } catch (_) {
        return false;
      }
    }

    async function authed(path, method) {
      let r = await fetchJson(path, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: method === "POST" ? "{}" : undefined,
      });
      if (r.status === 401 && (await refreshToken())) {
        r = await fetchJson(path, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: method === "POST" ? "{}" : undefined,
        });
      }
      return r;
    }

    const paths = [...new Set([customPath, "/api/v1/user/checkin", "/api/v1/checkin"].filter(Boolean))];
    let lastErr = "";
    for (const path of paths) {
      const st = await authed(path, "GET");
      if (st.status === 401 || st.status === 403) {
        return { status: "needs-login", message: "登录已过期，请重新登录该站" };
      }
      if (st.status === 404 || st.status === 405) { lastErr = `${path} 不存在`; continue; }
      if (st.ok && st.data) {
        if (deepFind(st.data, ["enabled"]) === false) {
          return { status: "disabled", message: "该站未开启每日签到" };
        }
        if (alreadyChecked(st.data)) {
          return { status: "already", message: "今日已签到", amount: amountOf(st.data) };
        }
      }
      const post = await authed(path, "POST");
      if (post.status === 404 || post.status === 405) { lastErr = `${path} 不存在`; continue; }
      if (post.status === 401 || post.status === 403) {
        return { status: "needs-login", message: "登录已过期，请重新登录该站" };
      }
      if (alreadyChecked(post.data)) {
        return { status: "already", message: "今日已签到", amount: amountOf(post.data) };
      }
      if (post.ok && (isSuccess(post.data) || amountOf(post.data) !== undefined)) {
        const amt = amountOf(post.data);
        return {
          status: "success",
          message: amt !== undefined ? `签到成功，奖励 ${amt}` : "签到成功",
          amount: amt,
        };
      }
      lastErr = msgOf(post.data) || `HTTP ${post.status}`;
      // 接口有响应但结果不明确：再查一次状态确认，不重复提交
      const recheck = await authed(path, "GET");
      if (recheck.ok && alreadyChecked(recheck.data)) {
        return { status: "already", message: "今日已签到", amount: amountOf(recheck.data) };
      }
      return { status: "error", message: `签到接口返回异常：${lastErr}` };
    }
    const dom = await domFallback();
    if (dom) return dom;
    return { status: "unsupported", message: `未找到签到接口（${lastErr}），页面上也没有签到按钮` };
  }

  // ---- OpenAPI / NewAPI / OneAPI：session cookie + New-Api-User 头 ----
  async function newapiCheckin() {
    function storedUserId() {
      // 各站前端存用户信息的 key 不一致，逐个扫 localStorage
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        if (/^(uid|user_id|userId)$/i.test(key) && /^\d+$/.test(raw.trim())) {
          return raw.trim();
        }
        try {
          const u = JSON.parse(raw);
          const obj = u && (u.data || u.user || u);
          if (obj && (obj.id || obj.user_id) && (obj.username || obj.email || obj.display_name)) {
            return String(obj.id || obj.user_id);
          }
        } catch (_) { /* 不是 JSON，跳过 */ }
      }
      return "";
    }

    function storedBearer() {
      for (const key of ["access_token", "auth_token", "token"]) {
        const v = localStorage.getItem(key);
        if (v && !v.startsWith("sk-") && v.length > 20 && !v.startsWith("{")) return v;
      }
      return "";
    }

    let userId = storedUserId();
    const bearer = storedBearer();
    const headers = () => {
      const h = { "Content-Type": "application/json" };
      if (userId) h["New-Api-User"] = userId;
      if (bearer) h.Authorization = `Bearer ${bearer}`;
      return h;
    };

    // 先确认登录状态并补齐 user id（AnyRouter 有 WAF 挑战页，
    // 页面打开后 cookie 写入需要一点时间，非 JSON 响应就等一等重试一次）
    let self = await fetchJson("/api/user/self", { headers: headers() });
    if (!self.data) {
      await sleepInPage(2500);
      self = await fetchJson("/api/user/self", { headers: headers() });
    }
    if (self.status === 401 || self.status === 403 || (self.data && self.data.success === false)) {
      // 接口说未登录，但页面上可能有签到按钮（登录态在 cookie 里、
      // 只是缺 New-Api-User 头），先试 DOM 兜底
      const dom = await domFallback();
      if (dom) return dom;
      const detail = msgOf(self.data) || `HTTP ${self.status}`;
      return {
        status: "needs-login",
        message: `未登录或登录已过期（${detail}），请在浏览器里打开该站确认已登录后再签`,
      };
    }
    if (self.ok && self.data) {
      const id = deepFind(self.data, ["id", "user_id"]);
      if (id) userId = String(id);
    }

    const month = new Date().toISOString().slice(0, 7);
    const statusPath = customPath || "/api/user/checkin";
    const st = await fetchJson(`${statusPath}?month=${month}`, { headers: headers() });
    if (st.ok && st.data) {
      if (deepFind(st.data, ["enabled", "checkin_enabled"]) === false) {
        return { status: "disabled", message: "该站未开启每日签到" };
      }
      if (alreadyChecked(st.data)) {
        return { status: "already", message: "今日已签到", amount: amountOf(st.data) };
      }
    }

    const postPaths = [...new Set([customPath, "/api/user/checkin", "/api/user/sign_in", "/api/user/check_in"].filter(Boolean))];
    let lastErr = "";
    for (const path of postPaths) {
      const post = await fetchJson(path, { method: "POST", headers: headers() });
      if (post.status === 404 || post.status === 405) { lastErr = `${path} 不存在`; continue; }
      if (post.status === 401 || post.status === 403) {
        return { status: "needs-login", message: "登录已过期，请重新登录该站" };
      }
      if (alreadyChecked(post.data)) {
        return { status: "already", message: "今日已签到", amount: amountOf(post.data) };
      }
      if (post.ok && (isSuccess(post.data) || amountOf(post.data) !== undefined)) {
        const amt = amountOf(post.data);
        let label = amt !== undefined ? `奖励 ${amt}` : "";
        // NewAPI 的 quota 是内部单位，按 quota_per_unit 换算成美元更直观
        if (typeof amt === "number" && amt >= 10000) {
          try {
            const st2 = await fetchJson("/api/status", { headers: headers() });
            const per = deepFind(st2.data, ["quota_per_unit"]);
            if (per) label = `奖励 $${(amt / per).toFixed(2)}`;
          } catch (_) { /* 换算失败就显示原始值 */ }
        }
        return {
          status: "success",
          message: label ? `签到成功，${label}` : "签到成功",
          amount: amt,
        };
      }
      lastErr = msgOf(post.data) || `HTTP ${post.status}`;
      if (/turnstile|验证码|captcha/i.test(lastErr)) {
        return { status: "error", message: "该站签到需要验证码，请打开站点手动签到一次" };
      }
      return { status: "error", message: `签到接口返回异常：${lastErr}` };
    }
    const dom = await domFallback();
    if (dom) return dom;
    return { status: "unsupported", message: `未找到签到接口（${lastErr}），页面上也没有签到按钮` };
  }

  try {
    if (domOnly) {
      const dom = await domFallback();
      return dom || { status: "unsupported", message: "该页面没有签到按钮" };
    }
    if (type === "sub2api") return await sub2apiCheckin();
    if (type === "newapi") return await newapiCheckin();
    // auto：有 auth_token 按 Sub2API，否则按 NewAPI；Sub2API 不支持时再试 NewAPI
    if (localStorage.getItem("auth_token") || localStorage.getItem("access_token")) {
      const r = await sub2apiCheckin();
      if (r.status !== "unsupported") return r;
      return await newapiCheckin();
    }
    return await newapiCheckin();
  } catch (e) {
    return { status: "error", message: `执行出错：${e && e.message ? e.message : e}` };
  }
}

// ---------------------------------------------------------------------------

let running = false;

// 在 NewAPI 类站点页面里探一下登录状态和余额（自包含注入函数）
async function pageProbeNewApi() {
  let userId = "";
  try {
    const u = JSON.parse(localStorage.getItem("user") || "null");
    if (u && (u.id || u.user_id)) userId = String(u.id || u.user_id);
  } catch (_) { /* ignore */ }
  const headers = { "Content-Type": "application/json" };
  if (userId) headers["New-Api-User"] = userId;
  try {
    const res = await fetch("/api/user/self", { credentials: "include", headers });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.success === false) return { loggedIn: false };
    const d = data.data || {};
    return { loggedIn: true, userId: String(d.id || userId || ""), quota: d.quota };
  } catch (_) {
    return { loggedIn: false };
  }
}

// 在登录页点击 OAuth 登录按钮（自包含注入函数）
function pageClickOAuth(provider) {
  const els = Array.from(document.querySelectorAll('button, a, [role="button"]'));
  const label = (el) => (el.innerText || el.textContent || "").trim();
  const patterns = {
    github: /github/i,
    linuxdo: /linux\.?do/i,
  };
  const re = patterns[provider];
  if (!re) return { clicked: false, reason: "unknown-provider" };
  const btn = els.find((el) => re.test(label(el)) && el.offsetParent !== null);
  if (!btn) return { clicked: false, reason: "button-not-found" };
  btn.click();
  return { clicked: true };
}

async function runInTab(tabId, func, args = []) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
  });
  return injection ? injection.result : null;
}

// 调用站点退出接口（自包含注入函数）
async function pageLogout() {
  try {
    const res = await fetch("/api/user/logout", { credentials: "include" });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, success: !!(data && data.success) };
  } catch (_) {
    return { ok: false, success: false };
  }
}

// 登录即签到的站点（如 AgentRouter）：备份 session cookie -> 清除 ->
// 打开登录页点 OAuth（GitHub / Linux.do，沿用浏览器里已登录的账号）->
// 回到站点后核对余额。任何一步失败都还原原会话，不会把用户踢下线。
async function checkinByRelogin(site, tab, origin) {
  if (!site.oauth) {
    return {
      status: "error",
      message: "该站是登录即签到，请先在插件弹窗里给它选择登录方式（GitHub / Linux.do）",
    };
  }
  const before = await runInTab(tab.id, pageProbeNewApi);
  if (!before || !before.loggedIn) {
    return { status: "needs-login", message: "未登录，请先在浏览器里登录该站" };
  }

  // cookie 可能挂在主域名或子域名下，两种查法合并；名字也不一定就叫 session
  const host = new URL(origin).hostname;
  const byUrl = await chrome.cookies.getAll({ url: origin }).catch(() => []);
  const byDomain = await chrome.cookies.getAll({ domain: host }).catch(() => []);
  const seen = new Set();
  const cookies = [...byUrl, ...byDomain].filter((c) => {
    const k = `${c.domain}|${c.path}|${c.name}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  let sessionCookies = cookies.filter((c) => c.name === "session");
  if (!sessionCookies.length) {
    sessionCookies = cookies.filter((c) => /session/i.test(c.name));
  }
  const cookieNames = cookies.map((c) => c.name).join(", ") || "无";

  async function restoreSession() {
    for (const c of sessionCookies) {
      try {
        await chrome.cookies.set({
          url: origin,
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate,
        });
      } catch (_) { /* 还原失败就靠用户手动登录 */ }
    }
  }

  try {
    if (sessionCookies.length) {
      for (const c of sessionCookies) {
        await chrome.cookies.remove({
          url: `https://${c.domain.replace(/^\./, "")}${c.path}`,
          name: c.name,
        }).catch(() => {});
      }
    } else {
      // 没找到可备份的 session cookie（可能登录态不在 cookie 里），
      // 改走站点退出接口再重登；失败时无法还原旧会话，但 GitHub
      // 处于登录状态时重登本身就能恢复
      await runInTab(tab.id, pageLogout).catch(() => null);
    }
    await chrome.tabs.update(tab.id, { url: `${origin}/login` });
    await waitTabComplete(tab.id);
    await sleep(1200);

    let click = null;
    for (let i = 0; i < 5; i++) {
      click = await runInTab(tab.id, pageClickOAuth, [site.oauth]).catch(() => null);
      if (click && click.clicked) break;
      await sleep(800);
    }
    if (!click || !click.clicked) {
      await restoreSession();
      return { status: "error", message: "登录页没找到对应的 OAuth 按钮，已还原原登录状态" };
    }

    // 等 OAuth 跳回站点（离开 /login 且回到本站域名）
    const deadline = Date.now() + 60000;
    let back = false;
    while (Date.now() < deadline) {
      await sleep(1000);
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) break;
      try {
        const u = new URL(t.url);
        if (u.origin === origin && !u.pathname.startsWith("/login")) { back = true; break; }
      } catch (_) { /* 跳转中 */ }
    }
    if (!back) {
      await restoreSession();
      return {
        status: "error",
        message: `OAuth 重登超时，已尝试还原原登录状态；请确认浏览器里 GitHub/Linux.do 处于登录状态（站点 cookie：${cookieNames}）`,
      };
    }

    await waitTabComplete(tab.id);
    await sleep(1200);
    const after = await runInTab(tab.id, pageProbeNewApi).catch(() => null);
    if (!after || !after.loggedIn) {
      await restoreSession();
      return { status: "error", message: "重登后仍未登录，已还原原登录状态" };
    }
    if (typeof before.quota === "number" && typeof after.quota === "number" && after.quota > before.quota) {
      return { status: "success", message: "重登签到成功，额度已到账" };
    }
    return { status: "already", message: "重登完成，额度未变化（今日可能已签到）" };
  } catch (e) {
    await restoreSession();
    return { status: "error", message: `重登签到出错：${e.message || e}，已尝试还原登录状态` };
  }
}

const COMMON_CHECKIN_PATHS = [
  "/custom/daily-checkin", "/check-in", "/checkin", "/daily-checkin",
  "/console/checkin", "/dashboard/checkin", "/profile", "/console/topup",
];

async function checkinSite(site, { force = false, manual = false, settings = null } = {}) {
  if (!force && site.lastSuccessDate === siteCycleStr(site, settings)) {
    return { siteId: site.id, status: "already", message: "本周期已签到，跳过" };
  }

  let origin;
  try {
    origin = new URL(site.url).origin;
  } catch (_) {
    return { siteId: site.id, status: "error", message: "站点网址无效" };
  }
  const openUrl = site.checkinUrl || site.url;

  for (const u of [site.url, openUrl]) {
    const o = new URL(u).origin;
    const hasPerm = await chrome.permissions.contains({ origins: [`${o}/*`] });
    if (!hasPerm) {
      return {
        siteId: site.id,
        status: "error",
        message: "未授予该站点权限，请打开插件弹窗点一次「签到」授权",
      };
    }
  }

  let tab = null;
  let keepOpen = false;
  try {
    tab = await chrome.tabs.create({ url: openUrl, active: false });
    await waitTabComplete(tab.id);
    await sleep(1200); // 等 SPA 初始化、localStorage / WAF cookie 就绪

    let result;
    if (site.type === "login") {
      result = await checkinByRelogin(site, tab, origin);
    } else {
      result = await runInTab(tab.id, pageCheckin, [site.type || "auto", site.apiPath || "", false]);
      if (!result) result = { status: "error", message: "页面注入无返回" };
      // 接口和当前页按钮都找不到时，去常见签到页找按钮点
      if (result.status === "unsupported" && !site.checkinUrl) {
        for (const path of COMMON_CHECKIN_PATHS) {
          await chrome.tabs.update(tab.id, { url: origin + path });
          await waitTabComplete(tab.id, 15000);
          await sleep(900);
          const dom = await runInTab(tab.id, pageCheckin, [site.type || "auto", "", true])
            .catch(() => null);
          if (dom && (dom.status === "success" || dom.status === "already")) {
            result = { ...dom, message: `${dom.message}（在 ${path}）` };
            break;
          }
        }
      }
    }

    if (result.status === "needs-login" && manual) {
      keepOpen = true;
      await chrome.tabs.update(tab.id, { active: true });
      const win = await chrome.windows.get(tab.windowId);
      if (win) await chrome.windows.update(tab.windowId, { focused: true });
    }
    return { siteId: site.id, ...result };
  } catch (e) {
    return { siteId: site.id, status: "error", message: `打开站点失败：${e.message || e}` };
  } finally {
    if (tab && !keepOpen) {
      try { await chrome.tabs.remove(tab.id); } catch (_) { /* 已关闭 */ }
    }
  }
}

async function checkinAll({ force = false, manual = false, reason = "scheduled", dueOnly = false } = {}) {
  if (running) return { ok: false, message: "签到正在进行中" };
  running = true;
  try {
    await ensureDefaults();
    const state = await getState();
    const results = [];
    for (const site of state.sites) {
      if (!site.enabled) continue;
      const st = siteState(site, state.settings);
      if (st.status === "done") continue; // 本周期已签：手动也不重复签，零打扰
      if (dueOnly && st.status !== "due") continue; // 未到期/退避/达上限都不动
      if (!manual) {
        // 自动尝试在打开前计数，失败或没回报都算一次，本周期最多 2 次
        site.attemptsCycle = st.cycle;
        site.attempts = st.attempts + 1;
        await saveState({ sites: state.sites });
      }
      const r = await checkinSite(site, { force, manual, settings: state.settings });
      const changed = applyResult(site, state.settings, r);
      // 通知合并：already 静默，失败只在状态变化时进汇总
      const notify = r.status === "success" || (r.status !== "already" && changed);
      results.push({ name: site.name, notify, ...r });
      await addLog({ site: site.name, status: r.status, message: r.message, reason });
    }
    await saveState({ sites: state.sites });
    await scheduleNext();

    const { settings } = await getState();
    const lines = results.filter((r) => r.notify).map((r) => `${r.name}：${r.message}`);
    if (settings.notify && lines.length) {
      chrome.notifications.create(`checkin-${Date.now()}`, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: "中转站每日签到",
        message: lines.join("\n").slice(0, 400),
      });
    }
    return { ok: true, results };
  } finally {
    running = false;
  }
}

// 浏览器启动时补签：只有存在到期站才跑，已签/未到期的零打扰
async function catchUp() {
  const { sites, settings } = await getState();
  if (!sites.some((s) => s.enabled && siteDue(s, settings))) return;
  await checkinAll({ reason: "startup-catchup", dueOnly: true });
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureDefaults();
  await scheduleNext();
  await catchUp();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureDefaults();
  await scheduleNext();
  await catchUp();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (["checkin-next", "checkin-tick", "daily-checkin"].includes(alarm.name)) {
    await checkinAll({ reason: "scheduled", dueOnly: true });
    await scheduleNext();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.action === "checkinAll") {
        sendResponse(await checkinAll({ force: true, manual: true, reason: "manual" }));
      } else if (msg.action === "checkinOne") {
        const state = await getState();
        const site = state.sites.find((s) => s.id === msg.siteId);
        if (!site) { sendResponse({ ok: false, message: "站点不存在" }); return; }
        // 手动签到不受退避/尝试上限影响，但本周期已签不重复签、不开标签
        if (siteState(site, state.settings).status === "done") {
          sendResponse({ ok: true, results: [{ name: site.name, siteId: site.id, status: "already", message: "本周期已签到，不重复签" }] });
          return;
        }
        const wasEnabled = site.enabled;
        site.enabled = true;
        await saveState({ sites: state.sites });
        const r = await checkinSite(site, { force: true, manual: true, settings: state.settings });
        site.enabled = wasEnabled;
        applyResult(site, state.settings, r);
        await saveState({ sites: state.sites });
        await scheduleNext();
        await addLog({ site: site.name, status: r.status, message: r.message, reason: "manual" });
        sendResponse({ ok: true, results: [{ name: site.name, ...r }] });
      } else if (msg.action === "reschedule") {
        await scheduleNext();
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, message: "未知操作" });
      }
    } catch (e) {
      sendResponse({ ok: false, message: String(e && e.message ? e.message : e) });
    }
  })();
  return true; // 异步回复
});
