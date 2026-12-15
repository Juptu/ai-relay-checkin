// ==UserScript==
// @name         中转站每日自动签到
// @namespace    relay-checkin
// @version      1.2.0
// @description  纯公益中转站每日自动签到：星驰API、AnyRouter、AgentRouter、OmniAi、ChatflowsAI。沿用浏览器已登录会话，不保存密码。
// @author       Juptu
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/Juptu/ai-relay-checkin/main/userscript/relay-checkin.user.js
// @downloadURL  https://raw.githubusercontent.com/Juptu/ai-relay-checkin/main/userscript/relay-checkin.user.js
// ==/UserScript==

(function () {
  "use strict";

  // 预置站点：dueTime 为每天几点后签（本地时间），约定 = 站点重置 + 10 分钟
  const SITES = [
    { id: "xingchiapi", name: "星驰API", host: "api.xingchiapi.com",
      url: "https://api.xingchiapi.com/dashboard", type: "sub2api",
      apiPath: "/api/v1/user/checkin", dueTime: "00:10" },
    { id: "anyrouter", name: "AnyRouter", host: "anyrouter.top",
      url: "https://anyrouter.top/profile", type: "newapi",
      apiPath: "/api/user/checkin", dueTime: "08:10" }, // UTC 判日，北京 08:00 重置
    { id: "agentrouter", name: "AgentRouter", host: "agentrouter.org",
      url: "https://agentrouter.org/console", type: "login",
      apiPath: "", dueTime: "00:10", oauth: "github" },
    { id: "omniai", name: "OmniAi", host: "sub.omniai.cc",
      url: "https://sub.omniai.cc/custom/daily-checkin", type: "sub2api",
      apiPath: "", dueTime: "00:10" },
    { id: "chatflowsai", name: "ChatflowsAI", host: "ai.chatflowsai.com",
      url: "https://ai.chatflowsai.com/custom/daily-checkin", type: "sub2api",
      apiPath: "", dueTime: "12:10" }, // 中午 12:00 重置
  ];

  function allSites() {
    const custom = GM_getValue("customSites", []);
    const disabled = GM_getValue("disabled", {});
    return [...SITES, ...custom].map((x) => ({ ...x, enabled: !disabled[x.id] }));
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const p2 = (n) => String(n).padStart(2, "0");
  const todayStr = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

  function dueMinutes(site) {
    const [h, m] = site.dueTime.split(":").map((x) => parseInt(x, 10));
    return h * 60 + m;
  }

  // 当前签到周期标识：周期从签到时间前 10 分钟（即重置时刻）起算，
  // 重置前补签记上一周期，不会误跳重置后的新周期。
  function cycleStart(site, now = new Date()) {
    const boundary = new Date(now);
    boundary.setHours(0, dueMinutes(site) - 10, 0, 0);
    if (now.getTime() < boundary.getTime()) boundary.setDate(boundary.getDate() - 1);
    return boundary;
  }

  function cycleStr(site, now = new Date()) {
    return todayStr(cycleStart(site, now));
  }

  // 本周期到期时刻（重置 + 10 分钟）
  function dueAt(site, now = new Date()) {
    return new Date(cycleStart(site, now).getTime() + 10 * 60 * 1000);
  }

  function isDone(site) {
    return GM_getValue(`done:${site.id}`, "") === cycleStr(site);
  }

  // ===== 本地优先调度状态：先算清楚再决定动不动，零打扰 =====
  const AUTO_ATTEMPT_LIMIT = 2; // 每周期自动打开上限
  const PATROL_THROTTLE_MS = 10 * 60 * 1000; // 两次巡检最小间隔
  const PATROL_LOCK_TTL_MS = 2 * 60 * 1000; // 多标签页巡检锁
  const INFLIGHT_MS = 10 * 60 * 1000; // 已打开等结果的窗口

  function attemptsOf(site, cycle) {
    const a = GM_getValue(`attempts:${site.id}`, null);
    if (a && a.cycle === cycle) return a.count || 0;
    // 旧版没有 attempts 记录：本周期失败过至少算尝试过 1 次，升级后不立刻重开
    const fail = GM_getValue(`fail:${site.id}`, null);
    return fail && fail.cycle === cycle ? 1 : 0;
  }

  // 指数退避：30 分钟 → 1 小时 → 2 小时…普通站封顶 3 小时，login 型封顶 6 小时
  function backoffMs(site, failCount) {
    const cap = (site.type === "login" ? 6 : 3) * 3600 * 1000;
    return Math.min(30 * 60 * 1000 * 2 ** Math.max(0, failCount - 1), cap);
  }

  function failInfo(site, cycle) {
    const fail = GM_getValue(`fail:${site.id}`, null);
    if (!fail || fail.cycle !== cycle) return null;
    const count = fail.count || 1;
    // 旧版 fail 只有 {cycle, at}，按第一次失败的退避推算下次重试
    const nextRetryAt = fail.nextRetryAt || fail.at + backoffMs(site, count);
    return { ...fail, count, nextRetryAt };
  }

  // 只读本地状态，算出该站现在该不该动、下次什么时候动
  function siteState(site, now = new Date()) {
    const cycle = cycleStr(site, now);
    const due = dueAt(site, now);
    const nextCycleDue = new Date(due.getTime() + 24 * 3600 * 1000);
    const attempts = attemptsOf(site, cycle);
    const base = { cycle, dueAt: due, nextCycleDue, attempts };
    if (GM_getValue(`done:${site.id}`, "") === cycle) {
      return { ...base, status: "done", nextAt: nextCycleDue };
    }
    if (now.getTime() < due.getTime()) {
      return { ...base, status: "waiting", nextAt: due };
    }
    const opened = GM_getValue(`opened:${site.id}`, 0);
    const last = GM_getValue(`last:${site.id}`, null);
    if (opened && now.getTime() - opened < INFLIGHT_MS
      && (!last || new Date(last.at).getTime() < opened)) {
      return { ...base, status: "inflight", nextAt: new Date(opened + INFLIGHT_MS) };
    }
    if (attempts >= AUTO_ATTEMPT_LIMIT) {
      return { ...base, status: "exhausted", nextAt: nextCycleDue };
    }
    const fail = failInfo(site, cycle);
    if (fail && now.getTime() < fail.nextRetryAt) {
      return { ...base, status: "backoff", nextAt: new Date(fail.nextRetryAt), fail };
    }
    return { ...base, status: "due", nextAt: now, fail };
  }

  function siteDue(site, now = new Date()) {
    return siteState(site, now).status === "due";
  }

  function notifySummary(lines) {
    if (!lines.length) return;
    try {
      GM_notification({
        title: "中转站每日签到",
        text: lines.join("\n"),
        timeout: 6000,
      });
    } catch (_) { /* 通知不可用就算了 */ }
  }

  // 记录结果但不直接通知：通知由批次汇总统一发（一次巡检最多一条）
  function record(site, result) {
    const now = new Date();
    const cycle = cycleStr(site, now);
    const prev = GM_getValue(`last:${site.id}`, null);
    const changed = !prev || prev.status !== result.status;
    GM_setValue(`last:${site.id}`, {
      status: result.status, message: result.message, at: now.toISOString(),
    });
    if (result.status === "success" || result.status === "already") {
      GM_setValue(`done:${site.id}`, cycle);
      GM_setValue(`fail:${site.id}`, null);
    } else {
      const prevFail = failInfo(site, cycle);
      const count = (prevFail ? prevFail.count : 0) + 1;
      // needs-login 自动重试没用（要人登录），退避到本周期结束；
      // 用户手动打开站点页仍可立即重试（见 runOnSite）
      const nextRetryAt = result.status === "needs-login"
        ? dueAt(site, now).getTime() + 24 * 3600 * 1000
        : now.getTime() + backoffMs(site, count);
      GM_setValue(`fail:${site.id}`, {
        cycle, at: now.getTime(), count, status: result.status, nextRetryAt,
      });
    }
    console.log(`[relay-checkin] ${site.name}: ${result.status} ${result.message}`);
    return { changed };
  }

  // 批次汇总：巡检/手动全部打开的站各自回报，最后一个完成时发一条汇总通知。
  // already 静默；失败只在状态变化时进汇总，避免每周期重复吵。
  function summarizeBatch(batch) {
    const lines = Object.values(batch.results || {})
      .filter((r) => r.status === "success" || (r.status !== "already" && r.changed))
      .map((r) => `${r.name}：${r.message}`);
    notifySummary(lines);
  }

  function reportBatch(site, result, changed) {
    const batch = GM_getValue("patrol:batch", null);
    if (!batch || !batch.expected.includes(site.id) || batch.results[site.id]) return;
    batch.results[site.id] = {
      name: site.name, status: result.status, message: result.message, changed,
    };
    if (Object.keys(batch.results).length >= batch.expected.length) {
      GM_setValue("patrol:batch", null);
      summarizeBatch(batch);
    } else {
      GM_setValue("patrol:batch", batch);
    }
  }

  // manual=true 表示用户手动打开/点击：成功或状态变化才 toast，不刷屏
  function recordAndReport(site, result, { manual = false } = {}) {
    const { changed } = record(site, result);
    reportBatch(site, result, changed);
    if (manual && (result.status === "success" || changed)) {
      toast(`${site.name}：${result.message}`);
    }
    return changed;
  }

  function cleanupStaleBatch() {
    const batch = GM_getValue("patrol:batch", null);
    if (batch && Date.now() - batch.startedAt > INFLIGHT_MS) {
      GM_setValue("patrol:batch", null);
      summarizeBatch(batch); // 没回报的站不阻塞汇总
    }
  }

  // ===== 在站点页面里执行的签到逻辑（与扩展版共用同一套接口判断）=====
  async function pageCheckin(type, customPath) {
    const sleepInPage = (ms) => new Promise((r) => setTimeout(r, ms));
    const msgOf = (d) => (d && typeof d === "object"
      ? String(d.message || d.msg || d.error || d.detail || "") : "");
    function deepFind(obj, keys, depth = 0) {
      if (!obj || typeof obj !== "object" || depth > 4) return undefined;
      for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
      for (const v of Object.values(obj)) {
        if (v && typeof v === "object") {
          const hit = deepFind(v, keys, depth + 1);
          if (hit !== undefined) return hit;
        }
      }
      return undefined;
    }
    function alreadyChecked(data) {
      const flag = deepFind(data, ["claimed_today", "checked_in", "checked_in_today",
        "checkedIn", "is_checked_in", "today_checked", "signed_today",
        "has_checked_in", "already_checked_in"]);
      if (flag === true) return true;
      if (/已签到|已经签到|今日已|已领取|already.*(check|sign|claim)/i.test(msgOf(data))) return true;
      // 签到记录列表里有今天的日期（本地或 UTC，兼容不同判日方式）也算已签
      const now = new Date();
      const days = new Set([
        `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
        now.toISOString().slice(0, 10),
      ]);
      const seen = new Set();
      const walk = (v, depth) => {
        if (!v || depth > 5 || seen.has(v)) return false;
        if (typeof v === "string") return days.has(v.slice(0, 10));
        if (typeof v !== "object") return false;
        seen.add(v);
        return Object.values(v).some((x) => walk(x, depth + 1));
      };
      const records = deepFind(data, ["records", "history", "checkin_records",
        "checked_dates", "sign_records", "list"]);
      return records !== undefined && walk(records, 0);
    }
    const amountOf = (d) => deepFind(d, ["amount", "reward", "reward_amount",
      "quota_awarded", "awarded", "bonus"]);
    async function fetchJson(path, options = {}) {
      const res = await fetch(path, { credentials: "include", ...options });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch (_) { /* 非 JSON */ }
      return { status: res.status, ok: res.ok, data };
    }
    const isSuccess = (d) => !!d && (d.success === true || d.code === 0
      || d.code === 200 || d.code === "0" || d.status === "success" || d.status === "ok");

    async function domFallback() {
      for (let i = 0; i < 6; i++) {
        const els = Array.from(document.querySelectorAll(
          'button, a, [role="button"], input[type="button"]'));
        const label = (el) => (el.innerText || el.value || el.textContent || "").trim();
        if (els.some((el) => /已签到|今日已签|已领取/.test(label(el)))) {
          return { status: "already", message: "页面显示今日已签到" };
        }
        const btn = els.find((el) => /每日签到|立即签到|签到领取|签到|check[\s-]?in/i.test(label(el))
          && !/已签到|已领取/.test(label(el)) && !el.disabled && el.offsetParent !== null);
        if (btn) {
          btn.click();
          await sleepInPage(1800);
          return { status: "success", message: "已点击签到按钮，请确认额度到账" };
        }
        await sleepInPage(600);
      }
      return null;
    }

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
      if (!token) return { status: "needs-login", message: "未检测到登录状态，请先登录该站" };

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
          return true;
        } catch (_) { return false; }
      }
      async function authed(path, method) {
        const opt = () => ({
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: method === "POST" ? "{}" : undefined,
        });
        let r = await fetchJson(path, opt());
        if (r.status === 401 && (await refreshToken())) r = await fetchJson(path, opt());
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
          if (alreadyChecked(st.data)) return { status: "already", message: "今日已签到" };
        }
        const post = await authed(path, "POST");
        if (post.status === 404 || post.status === 405) { lastErr = `${path} 不存在`; continue; }
        if (post.status === 401 || post.status === 403) {
          return { status: "needs-login", message: "登录已过期，请重新登录该站" };
        }
        if (alreadyChecked(post.data)) return { status: "already", message: "今日已签到" };
        if (post.ok && (isSuccess(post.data) || amountOf(post.data) !== undefined)) {
          const amt = amountOf(post.data);
          return { status: "success", message: amt !== undefined ? `签到成功，奖励 ${amt}` : "签到成功" };
        }
        lastErr = msgOf(post.data) || `HTTP ${post.status}`;
        const recheck = await authed(path, "GET");
        if (recheck.ok && alreadyChecked(recheck.data)) {
          return { status: "already", message: "今日已签到" };
        }
        return { status: "error", message: `签到接口返回异常：${lastErr}` };
      }
      const dom = await domFallback();
      if (dom) return dom;
      return { status: "unsupported", message: `未找到签到接口（${lastErr}），页面上也没有签到按钮` };
    }

    async function newapiCheckin() {
      function storedUserId() {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          const raw = localStorage.getItem(key);
          if (!raw) continue;
          if (/^(uid|user_id|userId)$/i.test(key) && /^\d+$/.test(raw.trim())) return raw.trim();
          try {
            const u = JSON.parse(raw);
            const obj = u && (u.data || u.user || u);
            if (obj && (obj.id || obj.user_id) && (obj.username || obj.email || obj.display_name)) {
              return String(obj.id || obj.user_id);
            }
          } catch (_) { /* 不是 JSON */ }
        }
        return "";
      }
      let userId = storedUserId();
      const bearer = (() => {
        for (const key of ["access_token", "auth_token", "token"]) {
          const v = localStorage.getItem(key);
          if (v && !v.startsWith("sk-") && v.length > 20 && !v.startsWith("{")) return v;
        }
        return "";
      })();
      const headers = () => {
        const h = { "Content-Type": "application/json" };
        if (userId) h["New-Api-User"] = userId;
        if (bearer) h.Authorization = `Bearer ${bearer}`;
        return h;
      };

      let self = await fetchJson("/api/user/self", { headers: headers() });
      for (let i = 0; i < 3 && !self.data; i++) { // WAF 挑战页可能导致首次非 JSON
        await sleepInPage(2500);
        self = await fetchJson("/api/user/self", { headers: headers() });
      }
      if (self.status === 401 || self.status === 403 || (self.data && self.data.success === false)) {
        const dom = await domFallback();
        if (dom) return dom;
        return { status: "needs-login",
          message: `未登录或登录已过期（${msgOf(self.data) || `HTTP ${self.status}`}），请打开该站确认已登录` };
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
        if (alreadyChecked(st.data)) return { status: "already", message: "今日已签到" };
      }

      const postPaths = [...new Set([customPath, "/api/user/checkin",
        "/api/user/sign_in", "/api/user/check_in"].filter(Boolean))];
      let lastErr = "";
      for (const path of postPaths) {
        const post = await fetchJson(path, { method: "POST", headers: headers() });
        if (post.status === 404 || post.status === 405) { lastErr = `${path} 不存在`; continue; }
        if (post.status === 401 || post.status === 403) {
          return { status: "needs-login", message: "登录已过期，请重新登录该站" };
        }
        if (alreadyChecked(post.data)) return { status: "already", message: "今日已签到" };
        if (post.ok && (isSuccess(post.data) || amountOf(post.data) !== undefined)) {
          const amt = amountOf(post.data);
          let label = amt !== undefined ? `奖励 ${amt}` : "";
          if (typeof amt === "number" && amt >= 10000) {
            try {
              const st2 = await fetchJson("/api/status", { headers: headers() });
              const per = deepFind(st2.data, ["quota_per_unit"]);
              if (per) label = `奖励 $${(amt / per).toFixed(2)}`;
            } catch (_) { /* 显示原始值 */ }
          }
          return { status: "success", message: label ? `签到成功，${label}` : "签到成功" };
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
      if (type === "sub2api") return await sub2apiCheckin();
      if (type === "newapi") return await newapiCheckin();
      // 自动识别：页面有网页登录令牌多半是 Sub2API，否则按 NewAPI
      const hasToken = !!(localStorage.getItem("auth_token") || localStorage.getItem("access_token"));
      return hasToken ? await sub2apiCheckin() : await newapiCheckin();
    } catch (e) {
      return { status: "error", message: `执行出错：${e && e.message ? e.message : e}` };
    }
  }


  // NewAPI 系站点查登录状态要带 New-Api-User 头，只靠 cookie 会被判未登录
  function selfHeaders() {
    const h = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      if (/^(uid|user_id|userId)$/i.test(key) && /^\d+$/.test(raw.trim())) {
        h["New-Api-User"] = raw.trim(); break;
      }
      try {
        const u = JSON.parse(raw);
        const obj = u && (u.data || u.user || u);
        if (obj && (obj.id || obj.user_id) && (obj.username || obj.email || obj.display_name)) {
          h["New-Api-User"] = String(obj.id || obj.user_id); break;
        }
      } catch (_) { /* 不是 JSON */ }
    }
    return h;
  }

  async function fetchSelf() {
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetch("/api/user/self",
          { credentials: "include", headers: selfHeaders() });
        const data = await res.json().catch(() => null);
        if (res.ok && data && data.success !== false) return { ok: true, data };
        if (i === 2) return { ok: false, data, status: res.status };
      } catch (_) {
        if (i === 2) return { ok: false, data: null, status: 0 };
      }
      await sleep(1500);
    }
  }

  // ===== AgentRouter：登录即签到，退出后用 GitHub 重登 =====
  async function agentRouterFlow(site, force = false) {
    const state = GM_getValue("agentrouter:flow", null);
    const onLogin = location.pathname.startsWith("/login");

    if (state && state.cycle === cycleStr(site) && Date.now() - state.at < 5 * 60 * 1000) {
      if (onLogin) {
        // 在登录页点 GitHub 按钮（沿用浏览器已登录的 GitHub）
        for (let i = 0; i < 8; i++) {
          const btn = Array.from(document.querySelectorAll('button, a, [role="button"]'))
            .find((el) => /github/i.test(el.innerText || el.textContent || "")
              && el.offsetParent !== null);
          if (btn) { btn.click(); return; }
          await sleep(800);
        }
        GM_setValue("agentrouter:flow", null);
        recordAndReport(site, { status: "error", message: "登录页没找到 GitHub 按钮，请手动登录一次" }, { manual: force });
        return;
      }
      // 已跳回站点：核对登录状态
      await sleep(1500);
      try {
        const { ok, data } = await fetchSelf();
        GM_setValue("agentrouter:flow", null);
        if (ok) {
          const quota = data.data && data.data.quota;
          const grew = typeof state.quota === "number" && typeof quota === "number"
            && quota > state.quota;
          recordAndReport(site, grew
            ? { status: "success", message: "重登签到成功，额度已到账" }
            : { status: "already", message: "重登完成，额度未变化（今日可能已签到）" }, { manual: force });
          maybeClose(site);
        } else {
          recordAndReport(site, { status: "error", message: "重登后仍未登录，请手动登录一次" }, { manual: force });
        }
      } catch (_) {
        GM_setValue("agentrouter:flow", null);
        recordAndReport(site, { status: "error", message: "重登后核对失败，请手动确认登录状态" }, { manual: force });
      }
      return;
    }

    if ((!force && !siteDue(site)) || onLogin) return;
    // 记录签到前余额，退出，再去登录页
    const { ok, data, status } = await fetchSelf();
    if (!ok) {
      const why = (data && (data.message || data.msg)) || `HTTP ${status}`;
      recordAndReport(site, { status: "needs-login",
        message: `未登录或登录状态读取失败（${why}），请确认已登录该站` }, { manual: force });
      return;
    }
    const quota = data.data && data.data.quota;
    GM_setValue("agentrouter:flow", { cycle: cycleStr(site), at: Date.now(), quota });
    try { await fetch("/api/user/logout", { credentials: "include" }); } catch (_) { /* 继续 */ }
    location.href = "/login";
  }

  function maybeClose(site) {
    // 脚本自动打开的标签页，签完关掉；用户自己打开的不动
    const opened = GM_getValue(`opened:${site.id}`, 0);
    if (opened && Date.now() - opened < 5 * 60 * 1000) {
      GM_setValue(`opened:${site.id}`, 0);
      setTimeout(() => window.close(), 1500);
    }
  }

  // ===== 调度 =====
  function toast(text) {
    try {
      const el = document.createElement("div");
      el.textContent = text;
      el.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:999999;"
        + "background:#222;color:#fff;padding:10px 14px;border-radius:8px;"
        + "font-size:14px;box-shadow:0 4px 16px rgba(0,0,0,.3)";
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 6000);
    } catch (_) { /* 页面不允许注入就算了 */ }
  }

  async function runOnSite(site) {
    if (!site.enabled) return;
    const state = siteState(site);
    if (state.status === "done" || state.status === "waiting") return; // 已签/未到期零打扰
    const batch = GM_getValue("patrol:batch", null);
    const inBatch = !!(batch && batch.expected.includes(site.id) && !batch.results[site.id]);
    const manualOpen = Date.now() - GM_getValue(`manual-open:${site.id}`, 0) < INFLIGHT_MS;
    const scriptOpen = Date.now() - GM_getValue(`opened:${site.id}`, 0) < INFLIGHT_MS;
    // 用户自己打开站点页（或手动点签到打开的）不受退避/尝试上限限制，立即重试；
    // 脚本巡检打开的按批次走；来历不明的脚本标签页仍按到期状态走
    const manualVisit = manualOpen || !scriptOpen;
    if (!inBatch && !manualVisit && state.status !== "due") return;
    if (site.type === "login") { await agentRouterFlow(site, manualVisit || inBatch); return; }
    await sleep(1200); // 等 SPA / WAF cookie 就绪
    const result = await pageCheckin(site.type, site.apiPath);
    recordAndReport(site, result, { manual: manualVisit });
    if (result.status === "success" || result.status === "already") maybeClose(site);
  }

  // ---------- 面板 UI ----------
  function esc(t) {
    return String(t ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function openPanel() {
    document.getElementById("relay-checkin-panel")?.remove();
    const wrap = document.createElement("div");
    wrap.id = "relay-checkin-panel";
    wrap.style.cssText = "position:fixed;inset:0;z-index:999998;background:rgba(0,0,0,.45);"
      + "display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif";
    const fmtAt = (d) => `${d.getMonth() + 1}/${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    const fmtRemain = (ms) => {
      const min = Math.max(1, Math.round(ms / 60000));
      return min >= 60 ? `${Math.floor(min / 60)} 小时 ${min % 60} 分` : `${min} 分钟`;
    };
    const rows = allSites().map((s) => {
      const last = GM_getValue(`last:${s.id}`, null);
      const st = siteState(s); // 只读本地缓存，不发请求
      const status = st.status === "done" ? "本周期已签" : last ? esc(last.message) : "暂无记录";
      const detail = st.status === "backoff"
        ? `退避中，约 ${fmtRemain(st.nextAt.getTime() - Date.now())} 后自动重试`
        : st.status === "exhausted"
          ? `本周期自动尝试已达上限，下次 ${fmtAt(st.nextAt)}`
          : st.status === "due" ? "待签到"
            : `下次签到 ${fmtAt(st.nextAt)}`;
      const custom = !SITES.some((x) => x.id === s.id);
      return `<div style="display:flex;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid #eee">
        <div style="flex:1;min-width:0">
          <b>${esc(s.name)}</b> <span style="color:#888;font-size:12px">${esc(s.host)} · ${esc(s.dueTime)} 签</span>
          <div style="color:#555;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${status}</div>
          <div style="color:#999;font-size:12px">${detail} · 本周期自动尝试 ${st.attempts}/${AUTO_ATTEMPT_LIMIT}</div>
        </div>
        <label style="font-size:13px"><input type="checkbox" data-enable="${esc(s.id)}" ${s.enabled ? "checked" : ""}> 启用</label>
        <button data-sign="${esc(s.id)}">立即签到</button>
        ${custom ? `<button data-del="${esc(s.id)}">删除</button>` : ""}
      </div>`;
    }).join("");
    wrap.innerHTML = `<div style="background:#fff;color:#222;width:min(560px,94vw);max-height:88vh;overflow:auto;
        border-radius:12px;padding:18px 20px;box-shadow:0 10px 40px rgba(0,0,0,.3)">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <h3 style="margin:0">中转站每日自动签到</h3>
        <button id="rc-close">关闭</button>
      </div>
      ${rows}
      <div style="margin-top:12px"><button id="rc-all">全部签到</button></div>
      <h4 style="margin:18px 0 8px">添加站点</h4>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:14px">
        <input id="rc-name" placeholder="名称，如 某某API">
        <input id="rc-url" placeholder="网址 https://example.com">
        <select id="rc-type">
          <option value="auto">自动识别</option>
          <option value="sub2api">Sub2API</option>
          <option value="newapi">NewAPI / OpenAPI</option>
          <option value="login">登录即签到</option>
        </select>
        <input id="rc-time" placeholder="签到时间 00:10" value="00:10">
        <input id="rc-page" placeholder="签到页网址（可选）">
        <input id="rc-api" placeholder="签到接口路径（可选）">
      </div>
      <div style="margin-top:10px"><button id="rc-add">添加</button>
      <span id="rc-msg" style="color:#c00;font-size:13px;margin-left:8px"></span></div>
      <p style="color:#888;font-size:12px;margin:14px 0 0">签到时间按站点重置后 10 分钟填，如 08:00 重置填 08:10。添加后请先在浏览器登录该站。</p>
    </div>`;
    document.body.appendChild(wrap);
    wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); });
    wrap.querySelector("#rc-close").onclick = () => wrap.remove();
    wrap.querySelector("#rc-all").onclick = () => {
      // 手动全部签到不受退避/尝试上限影响，但本周期已签的仍跳过
      const targets = allSites().filter((s) => s.enabled && !isDone(s));
      if (targets.length) startBatch(targets, { manual: true });
      toast(targets.length ? `已打开 ${targets.length} 个待签站点` : "本周期都已签到，无需重复签");
    };
    wrap.querySelectorAll("[data-enable]").forEach((el) => {
      el.onchange = () => {
        const disabled = GM_getValue("disabled", {});
        disabled[el.dataset.enable] = !el.checked;
        GM_setValue("disabled", disabled);
        scheduleNextCheck();
      };
    });
    wrap.querySelectorAll("[data-sign]").forEach((el) => {
      el.onclick = async () => {
        const site = allSites().find((s) => s.id === el.dataset.sign);
        if (!site) return;
        if (isDone(site)) { toast(`${site.name} 本周期已签到，不重复签`); return; }
        if (site.host === location.hostname && site.type !== "login") {
          el.textContent = "签到中…";
          const result = await pageCheckin(site.type, site.apiPath);
          recordAndReport(site, result, { manual: true });
          openPanel();
        } else {
          // 手动打开：不受退避/上限影响（不清除失败记录，自动调度仍按退避走）
          GM_setValue(`manual-open:${site.id}`, Date.now());
          GM_setValue(`opened:${site.id}`, Date.now());
          GM_openInTab(site.url, { active: false, insert: true });
          toast(`已打开 ${site.name} 签到页`);
        }
      };
    });
    wrap.querySelectorAll("[data-del]").forEach((el) => {
      el.onclick = () => {
        GM_setValue("customSites",
          GM_getValue("customSites", []).filter((s) => s.id !== el.dataset.del));
        openPanel();
      };
    });
    wrap.querySelector("#rc-add").onclick = () => {
      const msg = wrap.querySelector("#rc-msg");
      const name = wrap.querySelector("#rc-name").value.trim();
      const urlRaw = wrap.querySelector("#rc-url").value.trim();
      const type = wrap.querySelector("#rc-type").value;
      const time = wrap.querySelector("#rc-time").value.trim() || "00:10";
      const pageRaw = wrap.querySelector("#rc-page").value.trim();
      const apiPath = wrap.querySelector("#rc-api").value.trim();
      let url;
      try { url = new URL(urlRaw.startsWith("http") ? urlRaw : `https://${urlRaw}`); }
      catch (_) { msg.textContent = "网址格式不对"; return; }
      if (!name) { msg.textContent = "请填名称"; return; }
      if (!/^\d{1,2}:\d{2}$/.test(time)) { msg.textContent = "签到时间格式如 00:10"; return; }
      if (allSites().some((s) => s.host === url.hostname)) { msg.textContent = "这个站已经在列表里了"; return; }
      const site = {
        id: `custom-${url.hostname}`,
        name,
        host: url.hostname,
        url: pageRaw || url.href,
        type,
        apiPath,
        dueTime: time,
        ...(type === "login" ? { oauth: "github" } : {}),
      };
      GM_setValue("customSites", [...GM_getValue("customSites", []), site]);
      scheduleNextCheck();
      openPanel();
      toast(`已添加 ${name}，请先登录该站`);
    };
  }

  function showPanelButton() {
    if (document.getElementById("relay-checkin-btn")) return;
    const btn = document.createElement("button");
    btn.id = "relay-checkin-btn";
    btn.textContent = "签到";
    btn.style.cssText = "position:fixed;left:16px;bottom:16px;z-index:999997;"
      + "background:#222;color:#fff;border:0;padding:8px 14px;border-radius:999px;"
      + "font-size:14px;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.3)";
    btn.onclick = openPanel;
    document.body.appendChild(btn);
  }

  // ===== 巡检调度：本地优先、到期才动、多标签页只跑一个 =====
  const tabOwner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let patrolTimer = null;

  function openSiteTab(site) {
    GM_setValue(`opened:${site.id}`, Date.now());
    try {
      GM_openInTab(site.url, { active: false, insert: true });
    } catch (_) {
      window.open(site.url, "_blank");
    }
  }

  // 一批站点错峰后台打开，各自回报，汇总成一条通知
  function startBatch(sites, { manual = false } = {}) {
    GM_setValue("patrol:batch", {
      id: tabOwner, manual, startedAt: Date.now(),
      expected: sites.map((s) => s.id), results: {},
    });
    sites.forEach((site, i) => {
      if (manual) GM_setValue(`manual-open:${site.id}`, Date.now());
      if (i === 0) openSiteTab(site);
      else setTimeout(() => openSiteTab(site), i * 2500);
    });
  }

  // 算所有启用站的下一次到期时刻，定时器直接设到那一刻（+抖动），不轮询。
  // 已有到期站时延迟到浏览器空闲再巡检，不抢页面加载。
  function scheduleNextCheck() {
    if (patrolTimer) { clearTimeout(patrolTimer); patrolTimer = null; }
    const states = allSites().filter((s) => s.enabled).map((s) => siteState(s));
    if (!states.length) return;
    const nextAt = Math.min(...states.map((st) => st.nextAt.getTime()));
    const delay = nextAt - Date.now();
    if (delay <= 0) {
      if (typeof requestIdleCallback === "function") {
        patrolTimer = setTimeout(patrol, 20000); // 空闲回调兜底上限
        requestIdleCallback(() => { clearTimeout(patrolTimer); patrol(); }, { timeout: 20000 });
      } else {
        patrolTimer = setTimeout(patrol, 15000);
      }
    } else {
      const jitter = 5000 + Math.random() * 25000;
      patrolTimer = setTimeout(patrol, delay + jitter);
    }
  }

  function patrol() {
    cleanupStaleBatch();
    const now = Date.now();
    const dueSites = allSites().filter((s) => s.enabled && siteState(s).status === "due");
    if (!dueSites.length) { scheduleNextCheck(); return; } // 没到期：零打扰
    // 节流：距上次巡检 <10 分钟且没有新到期的站，跳过（多标签页恢复时只跑一次）
    const lastPatrol = GM_getValue("patrol:lastAt", 0);
    const newlyDue = dueSites.some((s) => {
      const st = siteState(s);
      return st.dueAt.getTime() > lastPatrol
        || (st.fail && st.fail.nextRetryAt > lastPatrol);
    });
    if (now - lastPatrol < PATROL_THROTTLE_MS && !newlyDue) {
      patrolTimer = setTimeout(patrol, lastPatrol + PATROL_THROTTLE_MS - now);
      return;
    }
    // 巡检锁：同一时刻只有一个标签页巡检
    const lock = GM_getValue("patrol:lock", null);
    if (lock && lock.owner !== tabOwner && lock.expires > now) {
      patrolTimer = setTimeout(patrol, lock.expires - now + 1000);
      return;
    }
    GM_setValue("patrol:lock", { owner: tabOwner, expires: now + PATROL_LOCK_TTL_MS });
    GM_setValue("patrol:lastAt", now);
    // 自动尝试计数在打开时就记，失败/没回报都算一次，本周期最多 2 次
    for (const site of dueSites) {
      const cycle = cycleStr(site);
      GM_setValue(`attempts:${site.id}`, { cycle, count: attemptsOf(site, cycle) + 1 });
    }
    startBatch(dueSites);
    scheduleNextCheck();
  }

  try {
    GM_registerMenuCommand("立即签到全部站点", () => {
      const targets = allSites().filter((s) => s.enabled && !isDone(s));
      if (targets.length) startBatch(targets, { manual: true });
    });
    GM_registerMenuCommand("打开签到面板", openPanel);
    GM_registerMenuCommand("查看签到状态", () => {
      const lines = allSites().map((s) => {
        const last = GM_getValue(`last:${s.id}`, null);
        const st = siteState(s);
        return `${s.name}：${st.status === "done" ? "本周期已签" : last ? last.message : "还没签过"}`
          + `（本周期自动尝试 ${st.attempts}/${AUTO_ATTEMPT_LIMIT}）`;
      });
      alert(lines.join("\n"));
    });
  } catch (_) { /* 菜单不可用就算了 */ }

  const current = allSites().find((s) => location.hostname === s.host);
  if (current) {
    showPanelButton();
    runOnSite(current);
    scheduleNextCheck(); // 本站处理完，其余站按到期时刻定时，不立即巡检
  } else if (window.top === window.self) {
    // 任意网页：先算下一次到期，没到期只设定时器；已到期等空闲再巡检
    scheduleNextCheck();
  }
})();
