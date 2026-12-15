const TYPE_LABEL = {
  sub2api: "Sub2API",
  newapi: "OpenAPI/NewAPI",
  login: "登录即签到",
  auto: "自动识别",
};

const $ = (id) => document.getElementById(id);

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2600);
}

async function getState() {
  const data = await chrome.storage.local.get(["sites", "settings", "logs"]);
  return {
    sites: Array.isArray(data.sites) ? data.sites : [],
    settings: data.settings || { time: "00:10", notify: true },
    logs: Array.isArray(data.logs) ? data.logs : [],
  };
}

function originPattern(url) {
  try {
    return `${new URL(url).origin}/*`;
  } catch (_) {
    return null;
  }
}

// 请求站点权限（必须在用户点击的上下文里调用）
async function ensurePermission(url) {
  const pattern = originPattern(url);
  if (!pattern) return false;
  if (await chrome.permissions.contains({ origins: [pattern] })) return true;
  return chrome.permissions.request({ origins: [pattern] });
}

// 与 background.js 相同的本地状态口径：只读缓存算下次签到/退避，不发请求
const AUTO_ATTEMPT_LIMIT = 2;
function siteState(site, settings, now = new Date()) {
  const t = site.dueTime || (settings && settings.time) || "00:10";
  const [h, m] = String(t).split(":").map((x) => parseInt(x, 10));
  const dueMin = (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 10);
  const boundary = new Date(now);
  boundary.setHours(0, dueMin - 10, 0, 0);
  if (now.getTime() < boundary.getTime()) boundary.setDate(boundary.getDate() - 1);
  const p = (n) => String(n).padStart(2, "0");
  const cycle = `${boundary.getFullYear()}-${p(boundary.getMonth() + 1)}-${p(boundary.getDate())}`;
  const due = new Date(boundary.getTime() + 10 * 60 * 1000);
  const nextCycleDue = new Date(due.getTime() + 24 * 3600 * 1000);
  const attempts = site.attemptsCycle === cycle ? site.attempts || 0
    : site.lastFailCycle === cycle ? 1 : 0;
  const base = { cycle, attempts };
  if (site.lastSuccessDate === cycle) return { ...base, status: "done", nextAt: nextCycleDue };
  if (now.getTime() < due.getTime()) return { ...base, status: "waiting", nextAt: due };
  if (attempts >= AUTO_ATTEMPT_LIMIT) return { ...base, status: "exhausted", nextAt: nextCycleDue };
  if (site.lastFailCycle === cycle && site.nextRetryAt
    && now.getTime() < new Date(site.nextRetryAt).getTime()) {
    return { ...base, status: "backoff", nextAt: new Date(site.nextRetryAt) };
  }
  return { ...base, status: "due", nextAt: now };
}

function fmtAt(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtRemain(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  return min >= 60 ? `${Math.floor(min / 60)} 小时 ${min % 60} 分` : `${min} 分钟`;
}

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function render() {
  const { sites, settings, logs } = await getState();
  $("time").value = settings.time || "00:10";
  $("notify").checked = settings.notify !== false;

  const box = $("sites");
  box.innerHTML = "";
  if (!sites.length) {
    box.innerHTML = '<p class="hint">还没有站点，在下面添加。</p>';
  }
  for (const site of sites) {
    const div = document.createElement("div");
    div.className = "site";

    const head = document.createElement("div");
    head.className = "site-head";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = site.name;
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = TYPE_LABEL[site.type] || site.type;
    const toggleLabel = document.createElement("label");
    toggleLabel.className = "check";
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = !!site.enabled;
    toggle.addEventListener("change", async () => {
      const state = await getState();
      const s = state.sites.find((x) => x.id === site.id);
      if (s) {
        s.enabled = toggle.checked;
        await chrome.storage.local.set({ sites: state.sites });
        await chrome.runtime.sendMessage({ action: "reschedule" });
        toast(toggle.checked ? `已启用 ${site.name}` : `已停用 ${site.name}`);
      }
    });
    toggleLabel.append(toggle, document.createTextNode("自动"));
    head.append(name, badge, toggleLabel);

    const url = document.createElement("div");
    url.className = "url";
    url.textContent = site.url;

    const status = document.createElement("div");
    status.className = `status ${site.lastStatus || ""}`;
    status.textContent = site.lastMessage
      ? `${fmtTime(site.lastRunAt)} ${site.lastMessage}`
      : "尚未签到";

    const st = siteState(site, settings);
    const detail = document.createElement("div");
    detail.className = "url";
    detail.textContent = (st.status === "backoff"
      ? `退避中，约 ${fmtRemain(st.nextAt.getTime() - Date.now())} 后自动重试`
      : st.status === "exhausted"
        ? `本周期自动尝试已达上限，下次 ${fmtAt(st.nextAt)}`
        : st.status === "due" ? "待签到"
          : `下次签到 ${fmtAt(st.nextAt)}`)
      + ` · 本周期自动尝试 ${st.attempts}/${AUTO_ATTEMPT_LIMIT}`;

    const actions = document.createElement("div");
    actions.className = "site-actions";
    const btnCheckin = document.createElement("button");
    btnCheckin.textContent = "立即签到";
    btnCheckin.addEventListener("click", async () => {
      if (!(await ensurePermission(site.url))) {
        toast("未授予站点权限，无法签到");
        return;
      }
      btnCheckin.disabled = true;
      btnCheckin.textContent = "签到中…";
      const resp = await chrome.runtime.sendMessage({ action: "checkinOne", siteId: site.id });
      btnCheckin.disabled = false;
      btnCheckin.textContent = "立即签到";
      toast(resp && resp.results ? resp.results[0].message : (resp && resp.message) || "完成");
      render();
    });
    const btnOpen = document.createElement("button");
    btnOpen.textContent = "打开站点";
    btnOpen.addEventListener("click", () => chrome.tabs.create({ url: site.url }));
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    const btnDel = document.createElement("button");
    btnDel.textContent = "删除";
    btnDel.addEventListener("click", async () => {
      const state = await getState();
      await chrome.storage.local.set({
        sites: state.sites.filter((x) => x.id !== site.id),
      });
      await chrome.runtime.sendMessage({ action: "reschedule" });
      render();
    });
    actions.append(btnCheckin, btnOpen, spacer, btnDel);

    const meta = document.createElement("div");
    meta.className = "meta";
    const dueLabel = document.createElement("label");
    dueLabel.textContent = "签到时间";
    const dueInput = document.createElement("input");
    dueInput.type = "time";
    dueInput.value = site.dueTime || "";
    dueInput.title = "留空用全局时间";
    dueInput.addEventListener("change", async () => {
      const state = await getState();
      const s = state.sites.find((x) => x.id === site.id);
      if (s) {
        s.dueTime = dueInput.value;
        await chrome.storage.local.set({ sites: state.sites });
        await chrome.runtime.sendMessage({ action: "reschedule" });
        toast(dueInput.value ? `${site.name} 每天 ${dueInput.value} 后签到` : `${site.name} 使用全局签到时间`);
      }
    });
    dueLabel.append(dueInput);
    meta.append(dueLabel);
    if (site.type === "login") {
      const oauthLabel = document.createElement("label");
      oauthLabel.textContent = "登录方式";
      const oauthSelect = document.createElement("select");
      for (const [v, t] of [["", "请选择"], ["github", "GitHub"], ["linuxdo", "Linux.do"]]) {
        const opt = document.createElement("option");
        opt.value = v;
        opt.textContent = t;
        if ((site.oauth || "") === v) opt.selected = true;
        oauthSelect.append(opt);
      }
      oauthSelect.addEventListener("change", async () => {
        const state = await getState();
        const s = state.sites.find((x) => x.id === site.id);
        if (s) {
          s.oauth = oauthSelect.value;
          await chrome.storage.local.set({ sites: state.sites });
          toast(oauthSelect.value ? `${site.name} 将用 ${oauthSelect.selectedOptions[0].textContent} 重登签到` : "已清除登录方式");
        }
      });
      oauthLabel.append(oauthSelect);
      meta.append(oauthLabel);
    }
    if (site.checkinUrl) {
      const cu = document.createElement("span");
      cu.textContent = `签到页：${site.checkinUrl}`;
      cu.className = "url";
      meta.append(cu);
    }

    div.append(head, url, status, detail, meta, actions);
    box.append(div);
  }

  const logList = $("log-list");
  logList.innerHTML = "";
  for (const log of logs.slice(0, 10)) {
    const li = document.createElement("li");
    li.textContent = `${fmtTime(log.at)} ${log.site}：${log.message}`;
    logList.append(li);
  }
  if (!logs.length) {
    logList.innerHTML = '<li>暂无记录</li>';
  }
}

$("checkin-all").addEventListener("click", async () => {
  const { sites } = await getState();
  for (const site of sites.filter((s) => s.enabled)) {
    await ensurePermission(site.url);
  }
  const btn = $("checkin-all");
  btn.disabled = true;
  btn.textContent = "签到中…";
  const resp = await chrome.runtime.sendMessage({ action: "checkinAll" });
  btn.disabled = false;
  btn.textContent = "全部签到";
  toast(resp && resp.ok ? "全部签到完成" : (resp && resp.message) || "签到失败");
  render();
});

$("save-settings").addEventListener("click", async () => {
  await chrome.storage.local.set({
    settings: { time: $("time").value || "00:10", notify: $("notify").checked },
  });
  await chrome.runtime.sendMessage({ action: "reschedule" });
  toast(`已保存，每天 ${$("time").value || "00:10"} 自动签到`);
});

$("add-site").addEventListener("click", async () => {
  const name = $("new-name").value.trim();
  let url = $("new-url").value.trim();
  const type = $("new-type").value;
  let checkinUrl = $("new-checkin-url").value.trim();
  const apiPath = $("new-api-path").value.trim();
  const dueTime = $("new-due-time").value;
  if (!url) { toast("请填写站点网址"); return; }
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    toast("网址格式不对");
    return;
  }
  if (checkinUrl && !/^https?:\/\//i.test(checkinUrl)) checkinUrl = `https://${checkinUrl}`;
  if (!(await ensurePermission(url)) || (checkinUrl && !(await ensurePermission(checkinUrl)))) {
    toast("未授予站点权限，添加取消");
    return;
  }
  const state = await getState();
  state.sites.push({
    id: `site-${Date.now()}`,
    name: name || parsed.hostname,
    url: parsed.href,
    checkinUrl,
    apiPath,
    type,
    enabled: true,
    dueTime,
    oauth: "",
    lastStatus: "",
    lastMessage: "",
    lastRunAt: "",
    lastSuccessDate: "", lastFailCycle: "",
    attemptsCycle: "", attempts: 0, failCount: 0, nextRetryAt: "",
  });
  await chrome.storage.local.set({ sites: state.sites });
  await chrome.runtime.sendMessage({ action: "reschedule" });
  $("new-name").value = "";
  $("new-url").value = "";
  $("new-checkin-url").value = "";
  $("new-api-path").value = "";
  $("new-due-time").value = "";
  toast("站点已添加，记得先在浏览器里登录它");
  render();
});

render();
