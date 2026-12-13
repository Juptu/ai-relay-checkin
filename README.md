# 中转站每日自动签到

纯公益中转站每日自动签到，沿用浏览器已登录会话，不保存密码、不导出令牌。

## 适配的中转站类型

| 类型 | 识别方式 | 签到方式 |
| --- | --- | --- |
| **Sub2API** | 面板走网页登录 JWT（localStorage `auth_token`），签到接口在 `/api/v1/` 下 | 先 `GET /api/v1/user/checkin` 读签到记录（`claimed_today`），未签才 `POST` 提交；令牌过期用 `refresh_token` 刷新一次 |
| **OpenAPI / NewAPI / OneAPI** | 面板走 session cookie + `New-Api-User` 头，接口在 `/api/user/` 下 | 先 `GET /api/user/checkin?month=YYYY-MM` 读当月签到记录（`checked_in_today`），未签才 `POST /api/user/checkin`（兼容 `sign_in` / `check_in` 路径） |
| **登录即签到** | 没有独立签到按钮，额度在登录时发放（如 AgentRouter） | 退出后经 OAuth（GitHub / Linux.do）重新登录，核对额度变化 |
| **自动识别** | 不确定类型时选这个 | 页面有网页登录令牌按 Sub2API，否则按 OpenAPI/NewAPI；接口找不到时兜底点击页面上的签到按钮 |

共同原则：**先读签到记录、确认未签才提交**，已签的不重复签；提交结果不明确时只复查记录，
不重复提交。每个站可单独配置签到页、签到接口路径和签到时间
（按站点重置时间 + 10 分钟，如 UTC 判日的站北京时间 08:10 签、中午重置的站 12:10 签）。

预置站点：

| 站点 | 类型 | 签到时间（本地） | 说明 |
| --- | --- | --- | --- |
| 星驰API | Sub2API | 00:10 | |
| AnyRouter | NewAPI | 08:10 | 按 UTC 判日，北京时间 08:00 重置 |
| AgentRouter | 登录即签到 | 00:10 | 退出后用 GitHub 重登，登录即到账 |
| OmniAi | Sub2API | 00:10 | 签到页 `/custom/daily-checkin` |
| ChatflowsAI | Sub2API | 12:10 | 中午 12:00 重置，注册需邀请码 |

## 两种用法

### 篡改猴（Tampermonkey）油猴脚本 —— 可自动更新

先装好篡改猴（Tampermonkey）扩展，然后点这个链接安装：
[relay-checkin.user.js](https://raw.githubusercontent.com/Juptu/ai-relay-checkin/main/userscript/relay-checkin.user.js)

从这个链接安装后，篡改猴会按脚本里的 `@updateURL` 自动检查更新，
以后脚本升级不用手动重装（也可在篡改猴面板里手动「检查更新」）。

原理：脚本在任意网页上巡检，到期的站点会在后台打开签到页完成签到后关掉标签页；
你自己打开站点页面时也会顺手签。失败后退避重试（普通站 3 小时、AgentRouter 6 小时），
不会刷屏。打开预置站点页面，左下角有「签到」按钮，点开面板可看各站状态、
启用/停用、立即签到、添加/删除自定义站点（填名称、网址、类型、签到时间即可，
类型不确定选「自动识别」）；其他网页上可通过篡改猴菜单「打开签到面板」进入。

注意：油猴脚本只能在浏览器开着、且有网页打开时巡检；浏览器完全关闭时不会签，
下次打开任意网页会补签（重置前补上一周期，重置后签新周期）。

### 浏览器扩展（MV3）

`extension/` 目录是 Chrome/Edge 扩展版，后台定时巡检，不依赖打开网页，
功能更全（弹窗管理站点、每站单独配置）。安装：扩展管理页开开发者模式，
「加载已解压的扩展程序」选 `extension` 文件夹。扩展版不能自动更新，
更新时覆盖文件夹后点刷新。

## 说明

- 先在浏览器里登录各站点（AgentRouter 还需 GitHub 保持登录），脚本只复用登录会话。
- 登录过期、需要验证码时脚本会通知并停下，不会硬刷。
- 公益站额度规则随时会变，以站内公告为准。
