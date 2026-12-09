/* =====================================================================
   Q4 新人培养 · 在线协作工作台 —— 后端 server.js
   架构（复刻在线答题考核系统的方式，但更省心）：
     · Express 单服务：托管前端 SPA + 提供 REST 同步 API
     · 服务器是唯一数据源（Single Source of Truth）
     · 身份：账号 + 密码登录；超级管理员创建账号、分配角色、启停账号
             新人由管理员发「邀请链接」→ 本人点开只设一个自己的密码即可进入
             可选：企业微信扫码登录（配置 4 个环境变量即启用）
     · 同步：SSE 实时推送变更 + 客户端按 id/时间戳合并，多端不互相覆盖
     · 持久化：优先本地 data/state.json；若配置了 GitHub，则额外同步到仓库（防免费实例休眠丢数据）
   ===================================================================== */
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const zlib = require("zlib");
const attentionEngine = require("./engine/attention");
const recognitionEngine = require("./engine/recognition");
/* 状态口径统一从引擎取，服务端不再散落 0/1/2/3 魔法数字 */
const { ISSUE_ST, TASK_ST, issueOpen, issueHolder, ESCALATE_H } = attentionEngine;
const PORT = process.env.PORT || 3000;
const APP_SECRET = process.env.APP_SECRET || "q4-workbench-2026";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
/* 部署后的公网地址（企业微信回调 / 邀请链接用），例：https://q4.example.com */
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");

/* ---------- 企业微信扫码登录（可选，配置即启用） ---------- */
const WECOM_CORPID = process.env.WECOM_CORPID || "";
const WECOM_SECRET = process.env.WECOM_SECRET || "";
const WECOM_AGENTID = process.env.WECOM_AGENTID || "";
const WECOM_ON = !!(WECOM_CORPID && WECOM_SECRET);

/* ---------- GitHub 持久化（可选，防休眠丢数据） ---------- */
const GH_TOKEN = process.env.GH_TOKEN || "";
const GH_REPO = process.env.GH_REPO || "";           // 形如 owner/repo
const GH_PATH = process.env.GH_PATH || "data/state.json";
const GH_USERS_PATH = process.env.GH_USERS_PATH || "data/users.json";   // 账号也同步，免费实例重启不丢成员
const GH_BRANCH = process.env.GH_BRANCH || "main";
const GH_ON = !!(GH_TOKEN && GH_REPO);

/* ---------- Supabase 云库（可选，推荐：根除免费实例休眠丢数据） ----------
   只需配 SUPABASE_URL + SUPABASE_SERVICE_KEY，其余自动。
   后端用 PostgREST（fetch），不引入额外依赖，npm ci 更快、不易卡死。
   建表 SQL（在 Supabase → SQL Editor 里执行一次）：
     create table if not exists q4_workbench (
       k text primary key,
       v jsonb not null,
       updated_at timestamptz default now()
     ); */
const SB_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || "";
const SB_TABLE = process.env.SUPABASE_TABLE || "q4_workbench";
const SB_ON = !!(SB_URL && SB_KEY);

/* ---------- 邮件通知（QQ 邮箱 SMTP / Brevo / Resend，配置任一即启用） ----------
   注意：Render 免费实例屏蔽了外发 SMTP 端口 25/465/587，QQ 邮箱直连需付费实例；
        免费实例请用 Brevo 或 Resend 的 HTTP 接口（走 443）。
   QQ 邮箱 SMTP（一个发件账号即可发给任意多位领导，无需每人注册）：
     SMTP_USER  发件 QQ 邮箱，例：916941476@qq.com
     SMTP_PASS  QQ 邮箱「设置 → 账户 → POP3/SMTP 服务」生成的 16 位授权码（不是登录密码）
     SMTP_HOST  默认 smtp.qq.com；SMTP_PORT 默认 465（SSL）
   Brevo（免费 300 封/天；只需验证发件邮箱，收 6 位验证码，无需改 DNS）：
     BREVO_API_KEY  Brevo 控制台 → SMTP & API → API Keys
   企业微信邮件 API（免费；走 HTTPS 不占 SMTP 端口；发件人是企业微信应用邮箱，投递率 100%）：
     复用扫码登录的同一套企业微信自建应用配置：
     WECOM_CORPID      企业微信 → 我的企业 → 企业信息 → 企业ID
     WECOM_SECRET      企业微信 → 应用管理 → 自建应用 → Secret（需将应用加入「可调用应用」列表）
     （发件人由企业微信自动分配，无需配置 MAIL_FROM；收件人填任意邮箱）
   Resend（可选；免发件人验证，但发到任意地址需验证域名 DNS）：
     RESEND_API_KEY
   通用：
     MAIL_FROM       发件人；企业微信通道下自动使用应用邮箱，此项可留空
     ALERT_TO        收件人，多个用逗号分隔；默认 liwf@novastar.tech
     DAILY_REPORT_HOUR  工作日日报时间（北京时间，默认 18）
   优先级：SMTP > 企业微信 > Brevo > Resend；都未配置时降级为「只记录不发送」。 */
const RESEND_KEY = process.env.RESEND_API_KEY || "";
const BREVO_KEY = process.env.BREVO_API_KEY || "";
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const SMTP_HOST = process.env.SMTP_HOST || (SMTP_USER ? "smtp.qq.com" : "");
const SMTP_PORT = +(process.env.SMTP_PORT || 465);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "true") !== "false";
const SMTP_ON = !!(SMTP_HOST && SMTP_USER && SMTP_PASS);

const MAIL_FROM = process.env.MAIL_FROM || (SMTP_USER ? `Q4 工作台 <${SMTP_USER}>` : BREVO_KEY ? "Q4 工作台 <916941476@qq.com>" : "Q4 工作台 <onboarding@resend.dev>");
const MAIL_TO = String(process.env.ALERT_TO || (SMTP_USER ? SMTP_USER : "liwf@novastar.tech")).split(/[,;\s]+/).filter(Boolean);
/* 回复地址：邮件转发给领导后，领导点「回复」即回到这个邮箱（默认取第一个收件人） */
const MAIL_REPLY_TO = process.env.MAIL_REPLY_TO || MAIL_TO[0] || "";
/* 邮件异常只通知管理员本人（默认取超管邮箱，没有再退回第一个收件人），绝不群发 */
const MAIL_ADMIN_ENV = process.env.MAIL_ADMIN || "";
const REPORT_HOUR = +(process.env.DAILY_REPORT_HOUR || 18);
/* 邮件防刷闸门：同一件事 24 小时内只发一次；每人每天最多 10 封自动邮件；
   5 分钟内超过 12 封自动邮件就熔断 1 小时，只给管理员发一封告警。 */
const MAIL_GUARD = { dedupeMs: 24 * 3600e3, capPerDay: 10, burstWindowMs: 5 * 60000, burstMax: 12, pauseMs: 60 * 60000 };
/* 周报发送日：5 = 周五（北京时间）。周五 18:00 与日报合并成一封发出，覆盖本周一至周五。
   周一不再发周报，避免「周五发一次、周一又发一次」的重复。 */
const WEEKLY_WEEKDAY = 5;
/* 是否是周报日（周五） */
const isWeeklyDay = day => bj(day).getUTCDay() === WEEKLY_WEEKDAY;
/* ---------- GitHub Actions 发信中继（推荐：全免费、无需注册任何邮件平台、可精准按人发送） ----------
   Render / Railway 等免费云都封了 25/465/587 端口，服务端自己发不出去。
   方案：服务端只负责「生成邮件 + 触发」，真正的发信交给公开仓库的 GitHub Actions
   （公开仓库 Actions 分钟数不限，runner 可连 QQ 邮箱 SMTP，收件人可任意指定）。
     环境变量：
       GH_DISPATCH_TOKEN  有 Actions 写权限的 GitHub Token（触发 workflow 用）
       GH_DISPATCH_REPO   仓库，默认 FGboss/q4-workbench
       RELAY_TOKEN        中继口令，供定时任务拉取日报内容
   仓库 Secrets（GitHub 里配，不放在本服务）：
       SMTP_USER / SMTP_PASS（QQ 邮箱地址 + 授权码）
   未配置时自动回退到下面各直连通道。 */
/* 触发 workflow 用的 token：优先 GH_DISPATCH_TOKEN；没单独配就复用已有的 GH_TOKEN（少配一个变量） */
const GH_DISPATCH_TOKEN = process.env.GH_DISPATCH_TOKEN || process.env.GH_TOKEN || "";
const GH_DISPATCH_REPO = process.env.GH_DISPATCH_REPO || GH_REPO || "FGboss/q4-workbench";
/* 中继口令：未单独配置 RELAY_TOKEN 时直接复用 GH_DISPATCH_TOKEN，少配一个环境变量 */
const RELAY_TOKEN = process.env.RELAY_TOKEN || GH_DISPATCH_TOKEN || "";
const GHA_ON = !!GH_DISPATCH_TOKEN;
const MAIL_ON = !!(GHA_ON || SMTP_ON || WECOM_ON || BREVO_KEY || RESEND_KEY);
/* 测试收件人保护：设置后所有邮件（含自动日报/事件提醒/测试）只发到这个地址，
   主题加 [测试] 前缀。演练、联调时统一用 MAIL_SAFE_TO=liwf@novastar.tech，
   绝不因为测试数据打扰客户或其他同事。
   本地 / CI 用 /tmp 作为数据目录时自动启用（默认发给 liwf），忘记配也不会误发。 */
const MAIL_SAFE_TO = String(process.env.MAIL_SAFE_TO ||
  (String(DATA_DIR).indexOf("/tmp") === 0 ? "liwf@novastar.tech" : "")).trim();
const MAIL_CHANNEL = GHA_ON ? "github-actions" : SMTP_ON ? "smtp" : (WECOM_ON ? "wecom" : (BREVO_KEY ? "brevo" : (RESEND_KEY ? "resend" : "")));
const MAIL_STATE_FILE = path.join(DATA_DIR, "mail_state.json");

/* ---------- 账号体系（超级管理员分配权限） ---------- */
const ROLES = ["admin", "lead", "mentor", "newbie"];
const ROLE_NAME = { admin: "超级管理员", lead: "主管", mentor: "导师", newbie: "新人" };
/* 业务线：只用于「谁带谁」和邮件分发，不改变任何业务数据与权限。
   用 role + track 表达「技术主管 / 销售主管」，不新增角色，避免权限逻辑分叉。 */
const TRACKS = [["tech", "技术"], ["sales", "销售"], ["all", "全部"]];
const TRACK_NAME = { tech: "技术", sales: "销售", all: "全部", "": "未设置" };
const validTrack = t => (TRACK_NAME[String(t || "")] ? String(t) : "");

// 首次部署预置账号（结构与演示数据一致）。
// · admin：固定初始密码 admin123（公开文档，首次登录必须立即改密）
// · 其余：初始密码在首次启动时随机生成、只打印在服务日志里，由超管分发给本人；仓库中不预置任何可用密码
const DEFAULT_USERS = [
  { id: "admin",  username: "admin",  name: "超级管理员", role: "admin",  pass: "admin123", mustReset: true },
  { id: "lead",   username: "lead",   name: "彭灿",       role: "lead",   random: true },
  { id: "mentor", username: "mentor", name: "李雯锋",     role: "mentor", random: true },
  { id: "zhan",   username: "zhan",   name: "詹祥雨",     role: "newbie", random: true },
  { id: "tong",   username: "tong",   name: "童伟桀",     role: "newbie", random: true },
];

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const newSalt = () => crypto.randomBytes(8).toString("hex");
const newInvite = () => crypto.randomBytes(12).toString("hex");
const hashPass = (p, salt) => sha("p|" + salt + "|" + p + "|" + APP_SECRET);

/* ---------- 邮件订阅（按角色固定内容，管理端不再逐项勾选） ----------
   · 新人：个人学习汇总（每日）+ 个人周报（每周五），范围固定为本人；
   · 导师/主管：整体日报 + 每位新人的个人汇总 + 风险预警 + 本周周报（每周五），范围默认全部新人，
     后续新增导师时可在账号管理里勾选「只关注自己带的几位新人」；
   · 登录不提醒：登录只作为「今天有没有动作」的统计口径，不发任何邮件。 */
const STAFF_MAIL_TYPES = ["daily", "weekly", "personal", "risk", "issue"];
const NEWBIE_MAIL_TYPES = ["personal", "weekly"];
const defaultMailTypes = role => (role === "newbie" ? NEWBIE_MAIL_TYPES : STAFF_MAIL_TYPES).slice();
/* 某角色是否接收某类邮件（事件提醒用） */
const roleAcceptsMail = (role, type) =>
  role === "newbie" ? (type === "personal" || type === "weekly") : true;
/* 周期汇总里每个角色实际会收到的内容：
   新人=本人今日小结 + 本人周报；导师/主管=导师日报（含每人情况、风险、待验收）+ 导师周报。
   风险预警已经内嵌在导师日报里，不再单独占一节，避免重复。 */
const roleDigestTypes = role => role === "newbie" ? ["personal", "weekly"] : ["daily", "weekly"];
let MAIL_SEED_DIRTY = false;
/* 首次升级时把已知的四位成员一次性配置好；只跑一次，之后管理员的手动修改不会被覆盖 */
const MAIL_SEED = [
  { keys: ["李雯锋", "liwf"], role: "mentor", name: "李雯锋", email: "liwf@novastar.tech" },
  { keys: ["彭灿", "pengcan"], role: "lead", name: "彭灿", email: "pengcan@novastar.tech" },
  { keys: ["詹祥雨", "zhan"], role: "newbie", name: "詹祥雨", email: "zhanxy1@novastar.tech" },
  { keys: ["童伟桀", "tong"], role: "newbie", name: "童伟桀", email: "tongwj@novastar.tech" },
];
function pickSeedUser(seed) {
  const us = (USERS.users || []).filter(u => u.role === seed.role && u.active !== false);
  const hit = us.find(u => seed.keys.some(k =>
    String(u.name || "").indexOf(k) >= 0 || String(u.username || "").toLowerCase().indexOf(String(k).toLowerCase()) >= 0));
  /* 只有一个导师/主管（或只有一个新人）时直接视为本人，避免默认账号没改名时配置不生效 */
  return hit || (us.length === 1 ? us[0] : null);
}
function applyMailSeed() {
  const found = {};
  MAIL_SEED.forEach(seed => { const u = pickSeedUser(seed); if (u) found[seed.role + ":" + seed.keys[0]] = u; });
  const mentor = found["mentor:李雯锋"], lead = found["lead:彭灿"];
  MAIL_SEED.forEach(seed => {
    const u = found[seed.role + ":" + seed.keys[0]];
    if (!u) return;
    /* 旧库里默认账号名还是「导师 / 主管」时，顺手改成真实姓名，避免邮件里称呼混乱 */
    if (seed.name && ((seed.role === "mentor" && u.name === "导师") || (seed.role === "lead" && u.name === "主管"))) u.name = seed.name;
    if (!String(u.email || "").trim()) u.email = seed.email;
    if (seed.role === "newbie") {
      u.mailTypes = (u.mailTypes && u.mailTypes.length) ? u.mailTypes : NEWBIE_MAIL_TYPES.slice();
      u.mailScope = [u.id];
      if (!u.mentorId && mentor) u.mentorId = mentor.id;
      if (!u.leadId && lead) u.leadId = lead.id;
    } else {
      u.mailTypes = (u.mailTypes && u.mailTypes.length) ? u.mailTypes : STAFF_MAIL_TYPES.slice();
      u.mailScope = u.mailScope === "all" || (Array.isArray(u.mailScope) && u.mailScope.length) ? u.mailScope : "all";
    }
    if (typeof u.mailAuto !== "boolean") u.mailAuto = true;
  });
  USERS.mailSeedV = 4;
  /* 兜底收件人默认就是导师 + 主管，保证未绑定关系的新人提醒不漏人 */
  const cur = USERS.mailCfg || {};
  if (!Array.isArray(cur.fallbackTo) || !cur.fallbackTo.length) {
    USERS.mailCfg = Object.assign({}, cur, { fallbackTo: MAIL_SEED.filter(s => s.role !== "newbie").map(s => s.email) });
  }
  MAIL_SEED_DIRTY = true;
}

/* ---------- 文件读写 ---------- */
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {} }
function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return dflt; } }
function writeJson(f, obj) { ensureDir(); fs.writeFileSync(f, JSON.stringify(obj), "utf8"); }

/* ---------- 用户库 ----------
   账号改为「启动时初始化」：优先 GitHub（若配置）→ 本地文件 → 默认账号。
   这样部署到 Render 这类免费实例、重启后管理员加过的成员不会丢。 */
let USERS = null;
function ensureUsers() {
  if (!USERS || !Array.isArray(USERS.users) || !USERS.users.length) USERS = readJson(USERS_FILE, null);
  if (!USERS || !Array.isArray(USERS.users) || !USERS.users.length) {
    const now = Date.now();
    const boot = [];
    const users = DEFAULT_USERS.map(u => {
      const pw = u.pass || crypto.randomBytes(4).toString("hex");
      const salt = newSalt();
      boot.push({ username: u.username, name: u.name, role: u.role, pass: pw, mustReset: !!u.mustReset });
      return { id: u.id, username: u.username, name: u.name, role: u.role, salt,
        pass: hashPass(pw, salt), active: true, activated: true, invite: null,
        mustReset: !!u.mustReset, wecom: "", pwless: false, createdAt: now };
    });
    USERS = { v: 2, users, changed: false, teamPasscode: process.env.TEAM_PASSCODE || "" };
    console.log("[首次部署] 已生成初始账号（除 admin 外均为本次随机密码，请分别发给本人）:");
    boot.forEach(b => console.log("  " + b.name + "（" + (ROLE_NAME[b.role] || b.role) + "）· 用户名 " + b.username
      + " · 密码 " + b.pass + (b.mustReset ? "  ← 请登录后立即改密" : "")));
  }
  if (typeof USERS.changed !== "boolean") USERS.changed = true;
  if (typeof USERS.teamPasscode !== "string") USERS.teamPasscode = "";
  // 老数据补齐字段
  (USERS.users || []).forEach(u => {
    if (typeof u.activated !== "boolean") u.activated = true;
    if (!("invite" in u)) u.invite = null;
    if (!("wecom" in u)) u.wecom = "";
    if (!("pwless" in u)) u.pwless = false;
    if (!("email" in u)) u.email = "";
    /* 邮件订阅：旧账号没有配置时按角色补默认值，已有配置一律保留 */
    if (!Array.isArray(u.mailTypes)) u.mailTypes = defaultMailTypes(u.role);
    if (u.role === "newbie") u.mailTypes = u.mailTypes.filter(t => NEWBIE_MAIL_TYPES.indexOf(t) >= 0);
    else u.mailTypes = u.mailTypes.filter(t => t !== "login");   // 登录提醒已下线，清掉历史选项
    if (!u.mailTypes.length) u.mailTypes = defaultMailTypes(u.role);
    if (u.mailScope === undefined) u.mailScope = u.role === "newbie" ? [u.id] : "all";
    if (u.role === "newbie") u.mailScope = [u.id];
    /* 业务线：老数据不改，只补字段；导师/主管默认「全部」，新人留空等管理员在「团队关系」里设置 */
    if (!("track" in u) || !TRACK_NAME[String(u.track || "")]) u.track = u.role === "newbie" ? "" : "all";
    if (u.role === "newbie" && u.track === "all") u.track = "";
    /* 收件范围模式：老账号一律保留现状（custom），不擅自改变已有邮件行为；
       新建的导师/主管默认 auto，跟着「团队关系」走。 */
    if (!("mailScopeMode" in u) || ["self", "auto", "custom"].indexOf(u.mailScopeMode) < 0) {
      u.mailScopeMode = u.role === "newbie" ? "self" : "custom";
    }
    if (u.role === "newbie") u.mailScopeMode = "self";
    /* 推送方式：自动=按设定时间自动发；手动=只在账号管理里手动发送（默认自动） */
    if (typeof u.mailAuto !== "boolean") u.mailAuto = true;
  });
  if (!USERS.mailSeedV || USERS.mailSeedV < 4) applyMailSeed();
  writeJson(USERS_FILE, USERS);
}
/* 账号变更：本地落盘 + 云端同步（串行合并，见 pushUsersSoon） */
function saveUsers() { writeJson(USERS_FILE, USERS); pushUsersSoon(); }
/* 关键标记（如「今日已发」）必须等云端真的写完再返回，休眠唤醒后不会丢 */
function saveUsersNow() { writeJson(USERS_FILE, USERS); return pushUsersNow(); }
const findUser = id => (USERS.users || []).find(u => u.id === id) || null;
const findByUsername = n => (USERS.users || []).find(u => u.username === String(n || "").trim().toLowerCase()) || null;
const findByInvite = t => (USERS.users || []).find(u => u.invite && u.invite === String(t || "")) || null;
const findByWecom = w => (USERS.users || []).find(u => u.wecom && u.wecom === String(w || "")) || null;
const pubUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role,
  active: u.active, activated: !!u.activated, mustReset: !!u.mustReset, wecom: u.wecom || "", pwless: !!u.pwless });

/* 收件范围自动推导：谁带的新人，就收谁的内容。
   · 超管永远全量，避免被关系表挡掉；
   · 导师/主管只看自己名下（mentorId 或 leadId 指向自己）的新人；
   · 名下没人时就是空数组 —— 一封都不发，比误发全量更安全。 */
function autoScopeFor(u) {
  if (u.role === "newbie") return [u.id];
  if (u.role === "admin") return "all";
  return (USERS.users || []).filter(n => n.role === "newbie" && n.active !== false &&
    (n.mentorId === u.id || n.leadId === u.id)).map(n => n.id);
}
/* 只重算「自动」模式的账号；自定义模式的 mailScope 原样保留 */
function applyAutoScopes() {
  (USERS.users || []).forEach(u => {
    if (u.role === "newbie" || u.mailScopeMode !== "auto") return;
    u.mailScope = autoScopeFor(u);
  });
}
/* 角色变化后清理悬空关系：不再是导师/主管的人，不再被新人引用 */
function dropDanglingRelation(id, newRole) {
  (USERS.users || []).forEach(n => {
    if (n.role !== "newbie") return;
    if (newRole !== "mentor" && n.mentorId === id) n.mentorId = "";
    if (newRole !== "lead" && n.leadId === id) n.leadId = "";
  });
}

/* 一次性安全迁移：早期版本用过的弱默认密码（仓库里公开可读），启动时强制换成随机密码并打印到日志，
   避免任何人凭已知密码冒用他人身份。已自行改过密码的账号不受影响。 */
const LEGACY_WEAK = { lead: "8888", mentor: "6666", zhan: "1111", tong: "2222" };
function rotateLegacyWeakPasswords() {
  let n = 0;
  (USERS.users || []).forEach(u => {
    const weak = LEGACY_WEAK[u.username];
    if (weak && u.salt && hashPass(weak, u.salt) === u.pass) {
      u.salt = newSalt();
      const np = crypto.randomBytes(4).toString("hex");
      u.pass = hashPass(np, u.salt);
      console.log("[安全迁移] " + u.name + "（" + u.username + "）初始弱密码已重置为随机密码：" + np + "  ← 请分发给本人");
      n++;
    }
  });
  if (n) saveUsers();
}

/* 令牌：id.base64 + 签名（密码变更/停用后旧令牌自动失效） */
function userToken(u) { return Buffer.from(u.id).toString("base64url") + "." + sha(u.id + "|" + u.pass + "|" + APP_SECRET); }
function verifyToken(t) {
  if (!t || t.indexOf(".") < 0) return null;
  const [b, sig] = t.split(".");
  let id; try { id = Buffer.from(b, "base64url").toString("utf8"); } catch (e) { return null; }
  const u = findUser(id);
  if (!u || !u.active) return null;
  return sig === sha(u.id + "|" + u.pass + "|" + APP_SECRET) ? u : null;
}
function tokenFromReq(req) {
  return verifyToken(req.headers["x-token"]) || verifyToken((req.query && req.query.token) || "");
}
const inviteUrl = u => (PUBLIC_URL || "") + "/?invite=" + u.invite;

/* ---------- 文档（唯一数据源） ---------- */
let DOC = readJson(STATE_FILE, null);

function emptyDoc() {
  return { v: 5, t: 0,
    sec: { t: 0, h: {} }, meta: { t: 0 }, people: { t: 0 }, plan: { t: 0 },
    carriers: { t: 0, list: [] }, issues: { t: 0, list: [] }, drills: { t: 0, list: [] },
    map: { t: 0, checks: [] }, kit: { t: 0, list: [] }, cards: { t: 0, list: [] }, quotes: { t: 0, list: [] },
    triggers: { t: 0, list: [] }, fae: { t: 0, map: {} }, reviews: { t: 0, map: {} }, checkins: { t: 0, list: [] },
    quiz: { t: 0, list: [] }, deposits: { t: 0, list: [] }, reveals: { t: 0, list: [] },
    varState: {}, retests: { t: 0, list: [] }, feedback: { t: 0, list: [] },
    nodeState: { t: 0, list: [] }, brainFeedback: { t: 0, list: [] },
    /* 赋能计划：导师/主管按需发起（液晶专题、工具软件、客户实战），
       新人打卡完成 → 导师评估 → 月度复盘/能力证据引用。 */
    enable: { t: 0, list: [] } };
}
function mergeList(L, R) {
  const m = {};
  [(L && L.list) || [], (R && R.list) || []].forEach(a => a.forEach(x => {
    if (!x || !x.id) return;
    const e = m[x.id];
    if (!e || (x.updatedAt || 0) > (e.updatedAt || 0)) m[x.id] = x;
  }));
  return { t: Math.max((L && L.t) || 0, (R && R.t) || 0), list: Object.values(m) };
}
/* 客户档案里嵌套了任务；如果只按档案 updatedAt 合并，A 端改了任务、B 端改的是同一档案，
   整份档案会被旧版本覆盖，任务改动就丢了。这里对 actions 再做一层按 id+updatedAt 合并。 */
function mergeCarriers(A, B) {
  const la = (A && A.list) || [], lb = (B && B.list) || [];
  const ids = [...new Set([...la.map(x => x.id), ...lb.map(x => x.id)])];
  const list = ids.map(id => {
    const x = la.filter(v => v.id === id)[0], y = lb.filter(v => v.id === id)[0];
    if (!x || !y) return x || y;
    const base = ((x.updatedAt || 0) >= (y.updatedAt || 0)) ? x : y;
    const c = Object.assign({}, base);
    c.actions = mergeList({ list: x.actions || [] }, { list: y.actions || [] }).list;
    return c;
  });
  return { t: Math.max((A && A.t) || 0, (B && B.t) || 0), list };
}
/* 协助的回复是追加数组，整对象合并会丢另一端的回复；按 id 合并 */
function mergeIssues(A, B) {
  const m = mergeList(A, B);
  m.list = m.list.map(x => {
    const a = ((A && A.list) || []).filter(i => i.id === x.id)[0];
    const b = ((B && B.list) || []).filter(i => i.id === x.id)[0];
    const all = [].concat((a && a.replies) || [], (b && b.replies) || []);
    const rm = {};
    all.forEach(r => { if (r && r.id) rm[r.id] = r; });
    if (!Object.keys(rm).length) return x;
    return Object.assign({}, x, { replies: Object.values(rm).sort((p, q) => (p.at || 0) - (q.at || 0)) });
  });
  return m;
}
/* 稳定序列化：只用于计算指纹，保证同一份计划内容在任何机器上得到同一个字符串 */
function stableStr(v) {
  if (v == null) return "null";
  if (Array.isArray(v)) return "[" + v.map(stableStr).join(",") + "]";
  if (typeof v === "object") return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + stableStr(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
/* 培养计划指纹（djb2）：内容一变，指纹就变；前端用同一算法，不一致就说明导师改过计划。
   只算「计划内容」，不含确认状态本身，避免确认动作反而把计划标成已更新。 */
function planFp(doc, id) {
  const src = stableStr({
    p: ((doc && doc.people) || {})[id] || null,
    w: (((doc && doc.plan) || {}).wants || {})[id] || "",
  });
  let h = 5381;
  for (let i = 0; i < src.length; i++) h = ((h << 5) + h + src.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
/* 培养计划是「共享对象 + 每人一个键」：整对象按 t 覆盖会丢掉另一端刚做的确认/留言。
   这里对按人存储的键做逐键合并，其余字段仍按 t 取整份。 */
function mergePlan(A, B) {
  const a = A || {}, b = B || {};
  const base = ((a.t || 0) >= (b.t || 0)) ? a : b;
  const other = (base === a) ? b : a;
  const o = Object.assign({}, base);
  ["confirm", "confirmHash", "confirmAt", "wants", "remind"].forEach(k => {
    const m = Object.assign({}, other[k] || {});
    Object.keys(base[k] || {}).forEach(id => { m[id] = base[k][id]; });
    o[k] = m;
  });
  /* 同一人的确认在两端同时操作：以 confirmAt 更晚的一端为准 */
  const ca = a.confirm || {}, cb = b.confirm || {}, ta = a.confirmAt || {}, tb = b.confirmAt || {};
  [...new Set([...Object.keys(ca), ...Object.keys(cb)])].forEach(id => {
    const xa = ta[id] || 0, xb = tb[id] || 0;
    if (xa !== xb) o.confirm[id] = (xa > xb) ? ca[id] : cb[id];
  });
  return o;
}
function mergeChecks(A, B) {
  const m = {};
  [(A && A.checks) || [], (B && B.checks) || []].forEach(a => a.forEach(x => {
    if (!x || !x.id) return;
    const e = m[x.id]; if (!e || (x.updatedAt || 0) > (e.updatedAt || 0)) m[x.id] = x;
  }));
  return { t: Math.max((A && A.t) || 0, (B && B.t) || 0), checks: Object.values(m) };
}
function mergeMap(A, B) {
  const map = {};
  [(A && A.map) || {}, (B && B.map) || {}].forEach(s => { for (const k in s) { const e = map[k], c = s[k]; if (!e || (c.t || 0) > (e.t || 0)) map[k] = c; } });
  return { t: Math.max((A && A.t) || 0, (B && B.t) || 0), map };
}
function mergePlain(A, B) { return ((A && A.t) || 0) >= ((B && B.t) || 0) ? (A || {}) : (B || {}); }

/* =====================================================================
   状态联动（唯一写入后的对账层）
   ---------------------------------------------------------------------
   平台原来每个模块各改各的：任务归档了、协助还开着；协助闭环了、任务没动静。
   这里在每次保存后做一次幂等对账，把「同一件事」在任务、协助、客户档案之间对齐：
     1. 客户档案归档 → 其任务一并归档、关联协助关闭
     2. 任务闭环/删除 → 关联协助关闭
     3. 协助（人工）闭环 → 回写一条进展到关联任务、解除卡点
     4. 自动升级的协助，在任务改期/闭环/删除后自动关闭
   所有操作只改必要字段，并且带 updatedAt，重复执行不会产生副作用。
   ===================================================================== */
function taskMap(doc) {
  const m = {};
  ((doc && doc.carriers && doc.carriers.list) || []).forEach(c => (c.actions || []).forEach(v => { m[c.id + "." + v.id] = { c, v }; }));
  return m;
}
function snapTasks(doc) {
  const m = {};
  ((doc && doc.carriers && doc.carriers.list) || []).forEach(c => (c.actions || []).forEach(v => {
    m[c.id + "." + v.id] = { cfm: v.cfm || 0, st: v.st || 0, owner: v.owner || c.who, text: v.text || "", carrier: c.name || "" };
  }));
  return m;
}
function snapIssues(doc) {
  const m = {};
  ((doc && doc.issues && doc.issues.list) || []).forEach(x => { m[x.id] = { status: x.status || 0, who: x.who, text: x.text || "", closedBy: x.closedBy || "" }; });
  return m;
}
function snapDrills(doc) {
  const m = {};
  ((doc && doc.drills && doc.drills.list) || []).forEach(x => { m[x.id] = { who: x.who, n: (x.scores || []).length, topic: x.topic || "" }; });
  return m;
}
/* 任务状态机：state = 当前阶段，holder = 现在轮到谁。
   旧数据没有这两个字段，读取时按 st/cfm 推导，保存时自动补齐，不重置任何历史。 */
function taskStateOf(v, ownerId) {
  const d = v.delay || {};
  if ((v.st || 0) === 2) return { state: "done", holder: "" };
  if (d.status === "pending") return { state: "delay_pending", holder: "mentor" };
  if ((v.cfm || 0) === 3) return { state: "submitted", holder: "mentor" };
  if ((v.cfm || 0) === 2) return { state: "returned", holder: ownerId || "newbie" };
  if ((v.st || 0) === 0) return { state: "todo", holder: ownerId || "newbie" };
  return { state: "doing", holder: ownerId || "newbie" };
}
function normalizeTaskStates(doc) {
  let changed = false;
  const now = Date.now(), today = bjKey(now);
  ((doc && doc.carriers && doc.carriers.list) || []).forEach(c => (c.actions || []).forEach(v => {
    /* 挂起到期：到日子自动恢复跟进，避免「挂起至 11-10」永远挂着、红灯被悄悄吞掉 */
    const until = v.hold && String(v.hold.until || "").slice(0, 10);
    if (until && /^\d{4}-\d{2}-\d{2}$/.test(until) && until < today) {
      v.log = v.log || [];
      v.log.push({ id: uid(), by: "system", at: now, text: `挂起到期（${until}），系统自动恢复跟进。` });
      v.hold = null; v.updatedAt = now; changed = true;
    }
    const s = taskStateOf(v, v.owner || c.who);
    if (v.state !== s.state || v.holder !== s.holder) { v.state = s.state; v.holder = s.holder; changed = true; }
  }));
  return changed;
}
function reconcileDoc(doc) {
  if (!doc) return false;
  const now = Date.now(), today = bjKey(now);
  let changed = false;
  const issues = ((doc.issues && doc.issues.list) || []).filter(x => !x.del);
  /* 旧版每次扫描都会追加一条「任务再次触发升级」，一晚上能堆 30 多条，
     把客户档案正文挤没了。这里把重复的系统提示合并成 1 条（保留最新），
     人工回复原样保留。 */
  issues.forEach(x => {
    if (!Array.isArray(x.replies) || x.replies.length < 3) return;
    const seen = new Set(), keep = [];
    for (let i = x.replies.length - 1; i >= 0; i--) {
      const r = x.replies[i];
      const k = r && r.by === "system" ? String(r.text || "") : "";
      if (k && seen.has(k)) { changed = true; continue; }
      if (k) seen.add(k);
      keep.push(r);
    }
    if (keep.length !== x.replies.length) x.replies = keep.reverse();
  });
  /* 历史脏数据一次性校准（幂等）：
     · 旧版本每次扫描都重开，计数能堆到上百（线上有条 113 次的），会让这条任务永远不再重开；
       超过 5 次的统一归零并打标记，之后按新规则最多 5 次。
     · 只要有人在协助里人工回复过，就视为「已接手」，连续重开次数归零；
       「最多 5 次」约束的是连续自动重开，不会因为历史计数把任务锁死。
     · 等新人补充的老协助补上 waitingSince，避免计时从错误的起点算。 */
  issues.forEach(x => {
    const lastHuman = (Array.isArray(x.replies) ? x.replies : [])
      .filter(r => r && r.by && r.by !== "system")
      .sort((a, b) => (b.at || 0) - (a.at || 0))[0];
    if ((x.reopened || 0) > 5 && !x.reopenFixed) {
      x.reopened = 0; x.reopenedAt = 0; x.reopenFixed = 1; changed = true;
    } else if (lastHuman && (x.reopened || 0) > 0 && (lastHuman.at || 0) > (x.reopenedAt || 0)) {
      x.reopened = 0; x.reopenedAt = 0; changed = true;
    }
    if (((Number(x.status)||0) === ISSUE_ST.WAIT_NEWBIE) && !x.waitingSince) {
      x.waitingSince = x.updatedAt || x.createdAt || now; changed = true;
    }
  });
  const carriers = (doc.carriers && doc.carriers.list) || [];
  const findAct = (cid, aid) => {
    const c = carriers.filter(x => x.id === cid)[0];
    return c ? { c, v: (c.actions || []).filter(x => x.id === aid)[0] } : null;
  };
  /* 1. 客户档案归档：任务一并归档，关联协助关闭
     系统自动解除用 status=3（已解除），不能伪装成「人确认的问题已闭环」 */
  carriers.filter(c => c.del).forEach(c => {
    if (!c.delAt) { c.delAt = now; changed = true; }
    (c.actions || []).forEach(v => {
      if (!v.del) { v.del = true; v.delBy = "system"; v.delAt = now; v.updatedAt = now; changed = true; }
    });
    issues.filter(x => x.fromCarrier === c.id && issueOpen(x)).forEach(x => {
      x.status = 3; x.closedBy = "system"; x.releasedBy = "archive"; x.updatedAt = now;
      x.resolve = x.src === "auto" ? "客户档案已归档，升级解除" : "客户档案已归档，问题随档案解除";
      changed = true;
    });
  });

  /* 1.5 误归档可恢复：把归档时被系统暂停的任务和协助一起还原。
     人工删除（delBy=操作人）不动，避免把真正删掉的东西复活。 */
  carriers.filter(c => !c.del).forEach(c => {
    let back = 0;
    (c.actions || []).forEach(v => {
      if (v.del && v.delBy === "system") {
        v.del = false; v.delBy = ""; v.delAt = 0; v.updatedAt = now; back++;
      }
    });
    issues.filter(x => x.fromCarrier === c.id && ((Number(x.status)||0) === ISSUE_ST.RELEASED) && x.releasedBy === "archive").forEach(x => {
      x.status = 0; x.closedBy = ""; x.releasedBy = ""; x.resolve = ""; x.updatedAt = now;
      x.replies = x.replies || [];
      x.replies.push({ id: uid(), by: "system", at: now, text: "客户档案已恢复，协助重新开启。" });
      back++;
    });
    if (back) { delete c.delAt; changed = true; }
  });

  /* 2. 任务闭环 / 删除：关联协助关闭（按 客户+任务 双键匹配，避免不同客户同 id 误伤） */
  carriers.forEach(c => (c.actions || []).forEach(v => {
    if (!(v.del || (v.st || 0) === 2)) return;
    issues.filter(x => x.fromAction === v.id && (!x.fromCarrier || x.fromCarrier === c.id) && issueOpen(x)).forEach(x => {
      x.status = x.src === "auto" ? 3 : 2;
      x.closedBy = "system"; x.updatedAt = now;
      x.resolve = (v.del ? "任务已删除" : "任务已闭环") + (x.src === "auto" ? "，升级解除" : "");
      changed = true;
    });
  }));

  /* 2.5 任务/客户换手：未闭环的协助跟着新责任人走。
     否则旧责任人还被「必回」追着，新责任人看不到上下文，导师以为已经转交完成。 */
  issues.filter(x => issueOpen(x) && x.fromCarrier).forEach(x => {
    const hit = findAct(x.fromCarrier, x.fromAction || "");
    const c = hit ? hit.c : carriers.filter(y => y.id === x.fromCarrier)[0];
    if (!c || c.del) return;
    const owner = (hit && hit.v && hit.v.owner) || c.who || "";
    if (!owner || owner === x.who) return;
    const oldName = (findUser(x.who) || {}).name || x.who || "原责任人";
    const newName = (findUser(owner) || {}).name || owner;
    x.who = owner; x.updatedAt = now; changed = true;
    x.replies = x.replies || [];
    x.replies.push({ id: uid(), by: "system", at: now, text: `责任人已由 ${oldName} 变更为 ${newName}，协助自动转交。` });
  });

  /* 3. 人工关闭的协助：回写一条进展到关联任务，并解除卡点 */
  issues.filter(x => ((Number(x.status)||0) === ISSUE_ST.CLOSED) && x.fromAction && x.src !== "auto").forEach(x => {
    const hit = findAct(x.fromCarrier || "", x.fromAction);
    if (!hit || !hit.v || hit.v.del || (hit.v.st || 0) === 2) return;
    const marker = "【协助已闭环 " + x.id + "】";
    hit.v.log = hit.v.log || [];
    if (!hit.v.log.some(l => l.text && l.text.indexOf(marker) >= 0)) {
      hit.v.log.push({ id: uid(), by: x.closedBy || "system", at: x.updatedAt || now,
        text: marker + String(x.resolve || "导师/主管已在协助里处理") });
      hit.v.updatedAt = now; hit.c.updatedAt = now; changed = true;
    }
    if (hit.v.blocked || hit.v.need) {
      hit.v.blocked = ""; hit.v.need = ""; hit.v.updatedAt = now; changed = true;
    }
  });

  /* 3.5 协助会话状态：最后一条回复是谁，球就在谁那边。
     导师回复 → status=1（等新人），立刻退出“必回”；新人回复 → status=0（等导师）。
     同时把导师回复同步成任务进展，任务侧不用再重复写一遍。 */
  issues.filter(x => issueOpen(x)).forEach(x => {
    const rs = x.replies || [];
    const last = rs[rs.length - 1];
    if (!last || last.by === "system") return;
    const u = findUser(last.by);
    const staff = !!u && u.role !== "newbie";
    const want = staff ? 1 : 0;
    if ((x.status || 0) !== want) { x.status = want; x.updatedAt = now; changed = true; }
    if (x.waitingSince !== last.at) { x.waitingSince = last.at; changed = true; }
    x.holder = staff ? "newbie" : "staff";
    if (staff && last.id && x.syncedReply !== last.id && x.fromAction) {
      const hit = findAct(x.fromCarrier || "", x.fromAction);
      if (hit && hit.v && !hit.v.del && (hit.v.st || 0) !== 2) {
        hit.v.log = hit.v.log || [];
        hit.v.log.push({ id: uid(), by: "system", at: now,
          text: `【协助回复】${String(last.text || "").slice(0, 80)}` });
        hit.v.updatedAt = now; hit.c.updatedAt = now;
      }
      x.syncedReply = last.id; changed = true;
    }
  });

  /* 4. 自动升级的协助：任务改期 / 闭环 / 删除后才关闭。
     注意区分「超期」和「长期没更新」：后者没有截止日，不能按 due 判断。 */
  issues.filter(x => x.src === "auto" && issueOpen(x) && x.key).forEach(x => {
    const key = String(x.key).replace(/^auto:/, "");
    const p = key.split(".");
    const hit = findAct(p[0], p[1]);
    const v = hit && hit.v;
    const kind = x.autoKind || (/没更新/.test(x.text || "") ? "stale" : "overdue");
    let still = false;
    if (v && !v.del && (v.st || 0) !== 2) {
      if (kind === "stale") {
        still = waitDays(toMs(v.updatedAt || v.createdAt)) >= 10;
      } else {
        const due = String(v.due || "").slice(0, 10);
        still = /^\d{4}-\d{2}-\d{2}$/.test(due) && due < today;
      }
    }
    if (!still) {
      let why = "任务状态已变化";
      if (!v || v.del) why = "任务已删除";
      else if ((v.st || 0) === 2) why = "任务已闭环";
      else if (v.hold && String(v.hold.until || "").slice(0, 10) >= today) why = "任务已挂起";
      else if (kind === "stale") why = "任务已更新";
      else why = "任务已改期";
      x.status = 3; x.closedBy = "system"; x.releasedBy = "system"; x.updatedAt = now;
      x.resolve = why + "，升级解除"; changed = true;
    }
  });

  /* 4.1 历史数据迁移：系统自动关闭的协助（status=2 + closedBy=system）改为「已解除」，
     避免在界面上把「改期/挂起」显示成「问题已闭环」。 */
  issues.filter(x => x.src === "auto" && ((Number(x.status)||0) === ISSUE_ST.CLOSED) && x.closedBy === "system").forEach(x => {
    x.status = 3; x.updatedAt = now;
    if (x.resolve && x.resolve.indexOf("解除") < 0) x.resolve += "，升级解除";
    changed = true;
  });

  /* 3.6 触发式加练：完成一次「同主题」演练才算落实；主题不匹配不能自动关。
     手工登记的加练（如「产品演讲演练-每周」）往往跟演练主题对不上字面，
     只要本人在加练之后确实完成了一场对应类型的演练并拿到评分，也算落实。
     历史登记没有完成日期：默认给 7 天期限，先降为「已安排」，逾期再回红。 */
  ((doc.triggers && doc.triggers.list) || []).filter(tg => !tg.del).forEach(tg => {
    const wantWeekly = !tg.reason || String(tg.reason).indexOf("演讲") >= 0;
    const wantOnsite = !!tg.reason && String(tg.reason).indexOf("客户") >= 0;
    const hit = ((doc.drills && doc.drills.list) || []).find(d => {
      if (d.del || d.who !== tg.who || toMs(d.createdAt) < toMs(tg.createdAt)) return false;
      const topicOk = !d.topic || !tg.reason
        || String(d.topic).indexOf(tg.reason) >= 0 || String(tg.reason).indexOf(d.topic) >= 0;
      if (topicOk) return true;
      const scored = !!d.score || (d.scores || []).some(s => s && (s.dims || s.by));
      const kindOk = wantOnsite ? d.kind === "onsite" : (!wantWeekly || !d.kind || d.kind === "weekly");
      return scored && kindOk;
    });
    if (hit) {
      if (tg.status !== "done") { tg.status = "done"; tg.drillId = hit.id; tg.updatedAt = now; changed = true; }
      return;
    }
    /* 演练被删除/改主题后，已完成的加练要退回「已安排」，不能永久关闭 */
    if (tg.status === "done") { tg.status = "scheduled"; tg.drillId = ""; tg.updatedAt = now; changed = true; }
    if (!tg.due) {
      tg.due = bjKey(toMs(tg.createdAt || now) + 7 * 864e5);
      tg.status = "scheduled"; tg.updatedAt = now; changed = true;
    }
  });

  if (normalizeTaskStates(doc)) changed = true;
  if (changed) doc.t = now;
  return changed;
}

/* 延期审批：新人只能「申请/撤回」，批准或驳回只能由导师/主管/超管操作。
   服务端兜底校验，防止新人自己把延期改成通过。 */
function enforceDelay(oldDoc, doc, me) {
  if (!oldDoc || !doc || !me) return false;
  const oldT = taskMap(oldDoc), newT = taskMap(doc);
  const staff = ["admin", "lead", "mentor"].includes(me.role);
  const now = Date.now();
  let changed = false;
  Object.keys(newT).forEach(k => {
    const a = newT[k].v, b = oldT[k] && oldT[k].v;
    if (!b || a.del) return;
    const od = ((b.delay || {}).status) || "", nd = ((a.delay || {}).status) || "";
    if (od === nd) return;
    const owner = a.owner || newT[k].c.who;
    if (!staff) {
      const allowed = (nd === "pending" || nd === "") && owner === me.id;
      if (!allowed) {
        a.delay = b.delay ? JSON.parse(JSON.stringify(b.delay)) : undefined;
        a.due = b.due; a.updatedAt = b.updatedAt; changed = true;
      }
      return;
    }
    if (nd === "approved" && a.delay) {
      if (a.delay.newDue) a.due = a.delay.newDue;
      a.delay.by = me.id; a.delay.at = now; a.st = 1; a.cfm = 0;
      a.log = a.log || [];
      a.log.push({ id: uid(), by: me.id, at: now, text: `延期批准，新截止 ${a.due || "—"}${a.delay.reason ? `：${a.delay.reason}` : ""}` });
      a.updatedAt = now; newT[k].c.updatedAt = now; changed = true;
    } else if (nd === "rejected") {
      a.delay.by = me.id; a.delay.at = now; a.st = 1; a.cfm = 0;
      a.log = a.log || [];
      a.log.push({ id: uid(), by: me.id, at: now, text: `延期驳回${a.delay.reason ? `：${a.delay.reason}` : ""}` });
      a.updatedAt = now; newT[k].c.updatedAt = now; changed = true;
    }
  });
  return changed;
}

/* 换手通知：只在状态真的变化时发一次，不再让新人靠猜 */
function notifyHandoffs(before, doc) {
  if (!MAIL_ON || !before) return;
  const ev = {};
  const push = (who, text) => { if (who) (ev[who] = ev[who] || []).push(text); };
  const nowT = taskMap(doc);
  Object.keys(nowT).forEach(k => {
    const a = nowT[k].v, b = before.tasks[k];
    if (!b) return;
    const who = a.owner || nowT[k].c.who;
    if (b.cfm === 3 && (a.cfm || 0) === 2) push(who, `「${a.text}」被退回，请按导师回复补充后重新提交`);
    else if (b.cfm === 3 && (a.st || 0) === 2) push(who, `「${a.text}」验收通过，已闭环`);
    if (b.owner !== who) push(who, `任务「${a.text}」已转给你，请注意截止时间`);
  });
  ((doc.issues && doc.issues.list) || []).filter(x => !x.del).forEach(x => {
    const b = before.issues[x.id];
    if (b && issueOpen(b) && ((Number(x.status)||0) === ISSUE_ST.CLOSED) && x.closedBy !== "system") {
      push(x.who, `你的协助「${String(x.text || "").slice(0, 24)}」已闭环`);
    }
  });
  ((doc.drills && doc.drills.list) || []).filter(x => !x.del).forEach(x => {
    const b = before.drills[x.id];
    if (b && (x.scores || []).length > b.n) push(x.who, `你的演练「${x.topic || ""}」已评分，去「帮扶」看点评`);
  });
  Object.keys(ev).forEach(who => {
    const u = findUser(who); if (!u || !u.email) return;
    const rows = ev[who].slice(0, 8).map(t => `<li>${h(t)}</li>`).join("");
    sendMail(`【进度更新】${ev[who].length} 条变化`,
      `<p><b>${h(u.name)}</b>，你的记录有了新进展：</p><ul style="margin:6px 0 0 18px;padding:0;font-size:13px">${rows}</ul>`,
      "打开工作台首页即可看到当前该你处理的事。", { to: [u.email], kind: "handoff", trigger: "state" });
  });
}
/* 键值型小表（如 varState）：按条目 at 取最新，双方都没有的键不会丢 */
function mergeKV(A, B) {
  const m = {};
  [A || {}, B || {}].forEach(s => { for (const k in s) { const e = m[k], c = s[k]; if (!e || (c.at || 0) >= (e.at || 0)) m[k] = c; } });
  return m;
}
function mergeDoc(A, B) {
  const a = A || emptyDoc(), b = B || emptyDoc();
  const o = { v: 5, t: Math.max(a.t || 0, b.t || 0) };
  ["sec", "meta", "people"].forEach(k => o[k] = mergePlain(a[k], b[k]));
  o.plan = mergePlan(a.plan, b.plan);
  o.carriers = mergeCarriers(a.carriers, b.carriers);
  o.issues = mergeIssues(a.issues, b.issues);
  ["drills", "kit", "cards", "quotes", "triggers", "checkins", "quiz", "deposits", "reveals", "retests", "feedback", "nodeState", "brainFeedback", "enable"].forEach(k => o[k] = mergeList(a[k], b[k]));
  o.map = mergeChecks(a.map, b.map);
  o.fae = mergeMap(a.fae, b.fae);
  o.reviews = mergeMap(a.reviews, b.reviews);
  /* 变式题审核状态属于「导师操作结果」，必须随 DOC 一起合并，
     否则任何一次前端保存都会把它从内存里抹掉（点了通过、刷新又变回待审） */
  o.varState = mergeKV(a.varState, b.varState);
  return o;
}
function normDoc(r) {
  const e = emptyDoc();
  if (!r || typeof r !== "object" || Array.isArray(r)) return e;
  const o = { v: 5, t: r.t || 0 };
  o.sec = (r.sec && r.sec.h) ? r.sec : e.sec;
  ["meta", "people", "plan"].forEach(k => o[k] = (r[k] && typeof r[k] === "object" && !Array.isArray(r[k])) ? r[k] : e[k]);
  ["carriers", "issues", "drills", "kit", "cards", "quotes", "triggers", "checkins", "quiz", "deposits", "reveals", "feedback", "nodeState", "brainFeedback", "enable"].forEach(k =>
    o[k] = (r[k] && Array.isArray(r[k].list)) ? r[k] : { t: (r[k] && r[k].t) || 0, list: [] });
  o.map = (r.map && Array.isArray(r.map.checks)) ? r.map : { t: 0, checks: [] };
  o.fae = (r.fae && r.fae.map && typeof r.fae.map === "object" && !Array.isArray(r.fae.map)) ? r.fae : { t: 0, map: {} };
  o.reviews = (r.reviews && r.reviews.map && typeof r.reviews.map === "object" && !Array.isArray(r.reviews.map)) ? r.reviews : { t: 0, map: {} };
  o.varState = (r.varState && typeof r.varState === "object" && !Array.isArray(r.varState)) ? r.varState : {};
  o.retests = (r.retests && Array.isArray(r.retests.list)) ? r.retests : { t: 0, list: [] };
  return o;
}

/* ---------- 邮件通知实现（Resend） ---------- */
let MS = readJson(MAIL_STATE_FILE, { logins: [], lastLogin: {}, lastReport: "", lastSent: 0 });
function saveMS() { writeJson(MAIL_STATE_FILE, MS); }
/* 统一时间口径：所有业务数据、登录轨迹、日报/周报都按北京时间（UTC+8）。
   toMs 兼容毫秒/秒时间戳、ISO 字符串、Date 对象，避免旧数据格式不一致导致日期判断失效。 */
const toMs = t => {
  if (t == null || t === "") return 0;
  if (typeof t === "number") return t < 1e11 ? Math.round(t * 1000) : t;
  if (t instanceof Date) return t.getTime();
  const n = new Date(t).getTime();
  return Number.isFinite(n) ? n : 0;
};
const bj = t => new Date((toMs(t) || Date.now()) + 8 * 3600000);     // 北京时间（用 UTC 取值）
const bjKey = t => { const d = bj(t); return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0"); };
const bjTime = t => { const d = bj(t); return (d.getUTCMonth() + 1) + "-" + d.getUTCDate() + " " + String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0"); };
const bjHm = t => { const d = bj(t); return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0"); };
const dayAdd = (day, n) => { const d = new Date(day + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayRange = (end, n) => { const a = []; for (let i = n - 1; i >= 0; i--) a.push(dayAdd(end, -i)); return a; };
const isDay = (t, day) => { const ms = toMs(t); return !!ms && bjKey(ms) === day; };
/* 自动事件邮件只在 08:00–21:00（北京时间）发；夜间不打扰，内容并入次日日报。
   之前 03:38 给主管补发「任务升级」就是夜间触发的。 */
const MAIL_QUIET_START = +(process.env.MAIL_QUIET_START || 21);
const MAIL_QUIET_END = +(process.env.MAIL_QUIET_END || 8);
function inQuietHours(t) {
  const h = bj(t || Date.now()).getUTCHours();
  return MAIL_QUIET_START > MAIL_QUIET_END
    ? (h >= MAIL_QUIET_START || h < MAIL_QUIET_END)
    : (h >= MAIL_QUIET_START && h < MAIL_QUIET_END);
}
/* 近 7 天 / 近 14 天判断用：返回某天与今天相差的自然日数 */
const daysBetween = (a, b) => Math.round((new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 86400000);
const h = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* 兜底收件人：邮件中心里配置过就用它，否则用环境变量 ALERT_TO */
const fallbackEmails = () => {
  const fb = (USERS && USERS.mailCfg && Array.isArray(USERS.mailCfg.fallbackTo))
    ? USERS.mailCfg.fallbackTo.map(x => String(x).trim()).filter(x => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)) : [];
  return fb.length ? fb : MAIL_TO;
};
const mailTo = () => {
  const set = new Set(fallbackEmails());
  (USERS.users || []).forEach(u => { if (u.email && u.active && ["lead", "mentor", "admin"].indexOf(u.role) >= 0) set.add(u.email); });
  return [...set];
};
const nameOf = id => { const u = findUser(id); return u ? u.name : id; };
/* QQ 邮箱等 SMTP 发信：懒加载 nodemailer，连接复用，失败不影响主流程 */
let smtpTransporter = null;
function getSmtp() {
  if (smtpTransporter) return smtpTransporter;
  const nodemailer = require("nodemailer");
  smtpTransporter = nodemailer.createTransport({
    host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_SECURE,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    pool: true, maxConnections: 1, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
  });
  return smtpTransporter;
}
/* 企业微信邮件 API：access_token 缓存（有效期 7200s，提前 5 分钟刷新） */
let wecomToken = { token: "", expire: 0 };
async function getWecomToken() {
  const now = Date.now();
  if (wecomToken.token && wecomToken.expire > now) return wecomToken.token;
  const r = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(WECOM_CORPID)}&corpsecret=${encodeURIComponent(WECOM_SECRET)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errcode) throw new Error("企业微信获取 token 失败：" + (j.errmsg || ("HTTP " + r.status)));
  wecomToken = { token: j.access_token, expire: now + (j.expires_in || 7200) * 1000 - 300000 };
  return j.access_token;
}
/* 按人分邮：新人相关提醒只发给他的直属导师 + 直属主管。
   账号上没绑定时，退化为「全部导师与主管」；都没配邮箱时才用兜底收件人。 */
function staffEmailsFor(newbieId, type) {
  const nb = findUser(newbieId);
  const ok = u => u && u.active && u.email && u.mailAuto !== false &&
    (!type || roleAcceptsMail(u.role, type));
  const direct = [nb && nb.mentorId, nb && nb.leadId].filter(Boolean).map(findUser).filter(ok);
  /* 已绑定直属导师/主管：只发给这两位，避免「手动」账号被兜底收件人绕过 */
  if (direct.length) return [...new Set(direct.map(u => u.email))];
  const set = new Set();
  (USERS.users || []).forEach(u => { if (ok(u) && (u.role === "mentor" || u.role === "lead")) set.add(u.email); });
  /* 一个导师/主管都没配邮箱时，才用兜底收件人，保证不漏人 */
  if (!set.size) fallbackEmails().forEach(e => set.add(e));
  return [...set];
}

/* ---------- 邮件中心配置（超管可在网站内维护，随账号数据一起持久化） ----------
   规则 = 一个人 + 邮箱 + 订阅内容 + 关注的新人范围。
   · 订阅内容：daily 整体日报 / weekly 周报 / personal 个人汇总 / risk 风险预警 / issue 问题提醒
     （登录不再发提醒，只用于「今天有没有动作」的统计）
   · 关注新人：all=全部；或 [新人id...]=只看这几位（日报、周报、个人汇总、风险预警都按此过滤）
   没有配置任何规则时，完全保持原有行为（发给 ALERT_TO + 已填邮箱的导师/主管），不影响已跑通流程。 */
const MAIL_TYPES = [
  ["daily", "整体日报"], ["weekly", "周报"], ["personal", "个人汇总"],
  ["risk", "风险预警"], ["issue", "问题 / 诉求提醒"],
];
const MAIL_TYPE_NAME = MAIL_TYPES.reduce((o, x) => (o[x[0]] = x[1], o), {});
/* 可汇总的周期内容：同一账号勾选的多项合并为 1 封邮件一次发完。
   login / issue 是事件触发的即时提醒，不参与合并。 */
const DIGEST_TYPES = ["daily", "weekly", "personal", "risk"];
const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim());
function defaultMailCfg() {
  return { daily: true, weekly: true, personal: true, personalSelf: true, risk: true, reportHour: REPORT_HOUR, fallbackTo: MAIL_TO, rules: [] };
}
function normMailRule(r) {
  const x = r || {};
  const types = Array.isArray(x.types) ? x.types.filter(t => MAIL_TYPE_NAME[t]) : [];
  let scope = x.scope;
  if (scope !== "all" && !Array.isArray(scope)) scope = "all";
  if (Array.isArray(scope)) scope = scope.map(String).filter(Boolean);
  return { id: String(x.id || uid()), name: String(x.name || "").trim(),
    email: String(x.email || "").trim().toLowerCase(), types, scope, enabled: x.enabled !== false };
}
function getMailCfg() {
  const raw = (USERS && USERS.mailCfg) || {};
  const d = defaultMailCfg();
  const fb = Array.isArray(raw.fallbackTo) ? raw.fallbackTo.map(x => String(x).trim()).filter(Boolean) : d.fallbackTo;
  const h = Number(raw.reportHour);
  return {
    daily: raw.daily !== false,
    weekly: raw.weekly !== false,
    personal: raw.personal !== false,
    personalSelf: raw.personalSelf !== false,
    risk: raw.risk !== false,
    reportHour: Number.isFinite(h) ? Math.max(0, Math.min(23, Math.floor(h))) : d.reportHour,
    fallbackTo: fb.length ? fb : d.fallbackTo,
    rules: (Array.isArray(raw.rules) ? raw.rules : []).map(normMailRule).filter(r => validEmail(r.email)),
  };
}
function saveMailCfg(patch) {
  const cur = getMailCfg();
  const next = {
    daily: patch.daily !== undefined ? !!patch.daily : cur.daily,
    weekly: patch.weekly !== undefined ? !!patch.weekly : cur.weekly,
    personal: patch.personal !== undefined ? !!patch.personal : cur.personal,
    personalSelf: patch.personalSelf !== undefined ? !!patch.personalSelf : cur.personalSelf,
    risk: patch.risk !== undefined ? !!patch.risk : cur.risk,
    reportHour: patch.reportHour !== undefined ? Math.max(0, Math.min(23, Math.floor(Number(patch.reportHour) || 0))) : cur.reportHour,
    fallbackTo: Array.isArray(patch.fallbackTo) ? patch.fallbackTo.map(x => String(x).trim()).filter(validEmail) : cur.fallbackTo,
    rules: Array.isArray(patch.rules) ? patch.rules.map(normMailRule).filter(r => validEmail(r.email)) : cur.rules,
  };
  USERS.mailCfg = next; USERS.changed = true; saveUsers();
  return next;
}
/* 命中某类邮件、且关注范围包含该新人的规则。
   规则来源 = 账号角色（内容固定） + 旧版邮件中心的规则（兼容保留）。
   新人的范围永远是本人，避免把别人的数据发给他。 */
function userMailRules(type, newbieId, opts) {
  const autoOnly = !!(opts && opts.autoOnly);
  const out = [];
  (USERS.users || []).forEach(u => {
    if (!u.active || !validEmail(u.email)) return;
    if (!roleAcceptsMail(u.role, type)) return;
    if (autoOnly && u.mailAuto === false) return;      /* 仅手动：不参与定时推送 */
    const scope = u.role === "newbie" ? [u.id]
      : (u.mailScope === "all" ? "all" : (Array.isArray(u.mailScope) ? u.mailScope : []));
    if (scope !== "all" && newbieId && scope.indexOf(newbieId) < 0) return;
    out.push({ id: "u:" + u.id, name: u.name || "", email: u.email, types: new Set(defaultMailTypes(u.role)), scope, enabled: true });
  });
  return out;
}
function rulesFor(type, newbieId, opts) {
  const legacy = getMailCfg().rules.filter(r => r.enabled !== false && r.types.indexOf(type) >= 0 &&
    (!newbieId || r.scope === "all" || (Array.isArray(r.scope) && r.scope.indexOf(newbieId) >= 0)));
  return userMailRules(type, newbieId, opts).concat(legacy);
}
function ruleEmails(type, newbieId, opts) {
  return [...new Set(rulesFor(type, newbieId, opts).map(r => r.email).filter(validEmail))];
}
/* 发送记录持久化到账号库：免费实例重启后不会把「今日已发」清空，避免重复发日报 */
function mailState() { if (!USERS.mailState || typeof USERS.mailState !== "object") USERS.mailState = {}; return USERS.mailState; }
function markMailSent(kind, key) { const s = mailState(); s[kind] = key; s.lastSent = Date.now(); saveUsers(); }
/* 发送日志：谁在什么时候、因为什么触发、发给了谁、成功还是失败。
   出问题（比如「18:00 没收到邮件」）时可直接在「邮件通知」面板看到原因，不用翻 Render 日志。 */
function logMail(e) {
  const s = USERS;
  s.mailLog = (Array.isArray(s.mailLog) ? s.mailLog : []).concat([{
    at: Date.now(),
    kind: String(e.kind || "mail"),
    trigger: String(e.trigger || ""),
    subject: String(e.subject || "").slice(0, 160),
    to: Array.isArray(e.to) ? e.to.slice(0, 20) : [],
    ok: !!e.ok,
    msg: String(e.msg || "").slice(0, 300),
    channel: String(e.channel || ""),
  }]).slice(-200);
  s.changed = true;
  saveUsers();
}
function recentMailLog(n) { return (Array.isArray(USERS.mailLog) ? USERS.mailLog : []).slice(-(n || 30)).reverse(); }

/* GitHub Actions 中继：把整封邮件塞进 client_payload（base64，避开引号/换行问题），由 workflow 用 QQ SMTP 发出 */
async function dispatchViaGithub(mail) {
  /* 合并后的邮件比单类邮件大，先 gzip 再 base64：HTML 重复度高，压缩后通常只有原体积的 1/5，
     可稳定装进 GitHub repository_dispatch 的 64KB 载荷上限。中继脚本按 payload.gz 解压。 */
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(mail), "utf8"));
  const b64 = gz.toString("base64");
  if (b64.length > 60000) return { ok: false, msg: "邮件内容过大（压缩后 " + Math.round(b64.length / 1024) + "KB），超出 GitHub 触发载荷上限" };
  const r = await fetch(`https://api.github.com/repos/${GH_DISPATCH_REPO}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + GH_DISPATCH_TOKEN,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "q4-workbench",
    },
    body: JSON.stringify({ event_type: "send-mail", client_payload: { b64, gz: true } }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    let msg = "GitHub 触发失败 HTTP " + r.status;
    if (r.status === 401) msg = "GH_DISPATCH_TOKEN 无效或已过期";
    else if (r.status === 404) msg = "仓库不存在或 token 无 Actions 权限（" + GH_DISPATCH_REPO + "）";
    else if (r.status === 403) msg = "token 权限不足（需 Actions: write）";
    console.error("[mail] " + msg, t.slice(0, 200));
    return { ok: false, msg };
  }
  MS.lastSent = Date.now(); saveMS();
  console.log("[mail] 已触发 GitHub Actions 发信：" + mail.subject + " → " + mail.to.join(","));
  return { ok: true, id: "", to: mail.to, channel: "github-actions", async: true };
}
function mailShell(subject, inner, note) {
  return `<div style="font-family:-apple-system,'Microsoft YaHei',sans-serif;max-width:680px;margin:0 auto;color:#16202C;line-height:1.7">
    <div style="background:#17558F;color:#fff;padding:15px 20px;border-radius:10px 10px 0 0">
      <b style="font-size:16px">Q4 新人培养 · 协作工作台</b>
      <div style="font-size:13px;opacity:.9;margin-top:4px">${h(subject)}</div></div>
    <div style="border:1px solid #E3E8EE;border-top:0;border-radius:0 0 10px 10px;padding:18px 20px">${inner}
      <div style="color:#7C8896;font-size:12px;margin-top:16px">${note || ""}${PUBLIC_URL ? `<br>打开工作台：<a href="${h(PUBLIC_URL)}">${h(PUBLIC_URL)}</a>` : ""}</div>
    </div></div>`;
}
/* ---------- 邮件防刷 / 异常守护 ----------
   背景：自动升级邮件曾经每 17 分钟重复发一次（实例休眠重启后「已升级」标记丢失），
   一晚上给导师和主管发了 30 多封。这里做三道闸门：
     1) 同一件事（key 或 主题+收件人）12 小时内只发一次；
     2) 每个收件人每天最多 10 封自动邮件；
     3) 5 分钟内超过 12 封自动邮件 → 熔断 1 小时，只给管理员发一封告警，绝不群发。 */
function mailAdmin() {
  if (MAIL_ADMIN_ENV) return MAIL_ADMIN_ENV;
  const a = (USERS.users || []).find(u => u.role === "admin" && u.active !== false && validEmail(u.email));
  return (a && a.email) || MAIL_TO[0] || "";
}
function mailGuardState() {
  const s = mailState();
  const g = s.guard && typeof s.guard === "object" ? s.guard : (s.guard = {});
  g.keys = g.keys || {}; g.recent = g.recent || []; g.counts = g.counts || {};
  g.day = g.day || ""; g.pausedUntil = g.pausedUntil || 0; g.alertDay = g.alertDay || "";
  return g;
}
function mailHealth() {
  const g = mailGuardState();
  const now = Date.now();
  const recent = (g.recent || []).filter(t => now - t < 3600e3);
  const paused = g.pausedUntil > now;
  const top = Object.keys(g.counts || {}).map(k => ({ email: k, n: g.counts[k] })).sort((a, b) => b.n - a.n);
  return { recentHour: recent.length, paused, pausedUntil: paused ? g.pausedUntil : 0,
    capPerDay: MAIL_GUARD.capPerDay, todayTop: top.slice(0, 5), warn: paused || recent.length >= 6 };
}
function mailGuardAlert(reason, detail) {
  const g = mailGuardState();
  const day = bjKey(Date.now());
  if (g.alertDay === day) return;
  g.alertDay = day;
  saveUsers();
  const to = [mailAdmin()].filter(validEmail);
  if (!to.length) return;
  sendMailRaw("[邮件守护] 自动邮件已暂停，仅通知管理员",
    `<p>系统检测到邮件量异常，已自动暂停自动邮件，避免继续打扰大家。</p>
     <p><b>原因：</b>${h(reason)}</p><p style="color:#5C6772;font-size:13px">${h(detail || "")}</p>
     <p style="color:#5C6772;font-size:13px">1 小时后自动恢复；明细可在工作台「邮件通知」里查看。</p>`,
    "仅发送给管理员本人 · 邮件守护", { to, kind: "mail_guard", trigger: "guard", skipGuard: true })
    .catch(e => console.error("[mail] guard alert", e.message));
}
const isManualMail = o => {
  const t = String((o && o.trigger) || "");
  return t === "manual" || t === "manual-test" || t === "verify" || t === "guard"
    || (o && (o.kind === "test" || o.kind === "mail_guard"));
};
async function sendMail(subject, inner, note, opts) {
  const o = Object.assign({}, opts || {});
  let subj = subject;
  let msg = note;
  /* 测试收件人模式：无论订阅规则、事件收件人是谁，统一改投测试邮箱，并标明 [测试] */
  if (MAIL_SAFE_TO) {
    o.to = [MAIL_SAFE_TO];
    subj = "[测试] " + subject;
    msg = (msg ? msg + " · " : "") + "测试收件人模式：仅发送到 " + MAIL_SAFE_TO;
  }
  /* 自动邮件先过防刷闸门；手动发送 / 测试 / 守护告警不受限制 */
  if (!isManualMail(o)) {
    const g = mailGuardState();
    const now = Date.now();
    g.recent = (g.recent || []).filter(t => now - t < MAIL_GUARD.burstWindowMs);
    const tos = ((o.to && o.to.length ? o.to : mailTo()) || []).map(x => String(x).toLowerCase()).sort();
    if (g.pausedUntil > now) {
      logMail({ kind: o.kind || "mail", trigger: o.trigger || "", subject: subj, to: tos, ok: false,
        msg: "邮件量异常，已熔断暂停", channel: "" });
      return { ok: false, to: tos, skipped: "guard", msg: "邮件量异常，已熔断暂停自动邮件" };
    }
    const key = String(o.key || ("s|" + subj + "|" + tos.join(","))).toLowerCase();
    if (g.keys[key] && now - g.keys[key] < MAIL_GUARD.dedupeMs) {
      return { ok: true, to: tos, skipped: "duplicate", msg: "重复邮件，已跳过" };
    }
    const day = bjKey(now);
    if (g.day !== day) { g.day = day; g.counts = {}; }
    const capped = tos.filter(e => (g.counts[e] || 0) >= MAIL_GUARD.capPerDay);
    if (tos.length && capped.length === tos.length) {
      mailGuardAlert("单日自动邮件超过上限", `今天已给 ${tos.join("、")} 各发满 ${MAIL_GUARD.capPerDay} 封，后续自动邮件已暂缓。`);
      return { ok: false, to: tos, skipped: "cap", msg: "超出单日邮件上限，已暂缓" };
    }
    if (g.recent.length >= MAIL_GUARD.burstMax) {
      g.pausedUntil = now + MAIL_GUARD.pauseMs;
      saveUsers();
      mailGuardAlert("短时间内自动邮件过多", `5 分钟内已有 ${g.recent.length} 封自动邮件，已暂停自动发送 1 小时。`);
      return { ok: false, to: tos, skipped: "burst", msg: "邮件量异常，已熔断" };
    }
    g.keys[key] = now;
    g.recent.push(now);
    tos.forEach(e => { g.counts[e] = (g.counts[e] || 0) + 1; });
    saveUsers();
  }
  const r = await sendMailRaw(subj, inner, msg, o);
  try {
    logMail({ kind: o.kind || "mail", trigger: o.trigger || "", subject: subj,
      to: (r && r.to) || o.to || [], ok: !!(r && r.ok), msg: (r && r.msg) || "", channel: (r && r.channel) || "" });
  } catch (e) { console.error("[mail] log", e.message); }
  return r;
}
async function sendMailRaw(subject, inner, note, opts) {
  const o = Object.assign({}, opts || {});
  let subj = subject;
  let to = (o.to && o.to.length ? o.to : mailTo());
  if (MAIL_SAFE_TO) {
    to = [MAIL_SAFE_TO];
    if (subj.indexOf("[测试]") !== 0) subj = "[测试] " + subj;
  }
  if (!MAIL_ON) return { ok: false, to, msg: "未配置邮件通道（GH_DISPATCH_TOKEN 或 SMTP_USER/SMTP_PASS 或 RESEND_API_KEY），已记录事件但未发送" };
  if (!to.length) return { ok: false, to: [], msg: "没有收件人（配置 ALERT_TO 或给账号填邮箱）" };
  const html = mailShell(subj, inner, note);
  try {
    if (GHA_ON) return await dispatchViaGithub({ to, subject: subj, html, from: MAIL_FROM, replyTo: MAIL_REPLY_TO });
    if (SMTP_ON) {
      const opt = { from: MAIL_FROM, to: to.join(","), subject: subj, html };
      if (MAIL_REPLY_TO) opt.replyTo = MAIL_REPLY_TO;
      const info = await getSmtp().sendMail(opt);
      MS.lastSent = Date.now(); saveMS();
      console.log("[mail] 已发送(" + SMTP_HOST + ")：" + subj + " → " + to.join(",") + " · " + (info.messageId || ""));
      return { ok: true, id: info.messageId || "", to, channel: "smtp" };
    }
    if (WECOM_ON) {
      const token = await getWecomToken();
      const r = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/exmail/app/compose_send?access_token=${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: { emails: to }, subject: subj, content: html, content_type: "html" }),
      });
      const j = await r.json().catch(() => ({}));
      if (j.errcode) {
        let msg = j.errmsg || ("errcode " + j.errcode);
        if (j.errcode === 40014 || j.errcode === 42001) msg = "企业微信 access_token 失效，请检查 WECOM_CORP_ID / WECOM_CORP_SECRET";
        else if (j.errcode === 60020) msg = "企业微信应用未加入「可调用应用」列表，请在管理后台配置";
        console.error("[mail] 企业微信发送失败", j.errcode, msg);
        return { ok: false, msg };
      }
      MS.lastSent = Date.now(); saveMS();
      console.log("[mail] 已发送(wecom)：" + subj + " → " + to.join(","));
      return { ok: true, id: "", to, channel: "wecom" };
    }
    if (BREVO_KEY) {
      const m = String(MAIL_FROM).match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
      const sender = m ? { name: m[1] || "Q4 工作台", email: m[2] } : { name: "Q4 工作台", email: String(MAIL_FROM).trim() };
      const payload = { sender, to: to.map(email => ({ email })), subject: subj, htmlContent: html };
      if (MAIL_REPLY_TO) payload.replyTo = { email: MAIL_REPLY_TO };
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": BREVO_KEY, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { console.error("[mail] Brevo 发送失败", r.status, j.message || j.code || j); return { ok: false, msg: j.message || ("HTTP " + r.status) }; }
      MS.lastSent = Date.now(); saveMS();
      console.log("[mail] 已发送(brevo)：" + subj + " → " + to.join(","));
      return { ok: true, id: j.messageId || "", to, channel: "brevo" };
    }
    const payload = { from: MAIL_FROM, to, subject: subj, html };
    if (MAIL_REPLY_TO) payload.reply_to = MAIL_REPLY_TO;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + RESEND_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      let msg = j.message || ("HTTP " + r.status);
      if (r.status === 403 && /testing emails|verify a domain/i.test(String(msg))) msg = "Resend 未验证发件域名，只能发给注册邮箱本人。请到 resend.com/domains 验证域名（加 DNS 记录），或改用 Brevo / QQ 邮箱通道";
      else if (r.status === 401) msg = "Resend API Key 无效或无发送权限";
      console.error("[mail] 发送失败", r.status, msg);
      return { ok: false, msg };
    }
    MS.lastSent = Date.now(); saveMS();
    console.log("[mail] 已发送(resend)：" + subj + " → " + to.join(","));
    return { ok: true, id: j.id, to, channel: "resend" };
  } catch (e) {
    console.error("[mail]", e.message);
    smtpTransporter = null;   // 认证/连接失败后丢弃旧连接，下次重建
    return { ok: false, msg: e.message };
  }
}

/* 新人登录：只记录登录轨迹，用于「今日是否有动作」的统计。
   不发任何邮件 —— 培养不是监视，登录一次发一封只会变成噪音。 */
function recordLogin(u) {
  const now = Date.now();
  MS.logins = ((MS.logins || []).concat([{ id: u.id, name: u.name, at: now }])).slice(-400);
  MS.lastLogin[u.id] = now;
  /* 登录时间同时写入账号库（持久化到 Supabase / GitHub），免费实例重启后不会丢 */
  u.lastLoginAt = now;
  USERS.changed = true;
  saveMS(); saveUsers();
}

/* 新人发布问题/诉求：先只提醒直属导师；导师 48 小时没处理才升级主管。
   一次保存里同一人的多条合并成一封，绝不群发。 */
function notifyNewIssues(items) {
  if (!MAIL_ON || !items.length) return;
  if (inQuietHours()) { console.log("[mail] 夜间静默，跳过新问题提醒 " + items.length + " 条"); return; }
  const byWho = {};
  items.forEach(x => { (byWho[x.who] = byWho[x.who] || []).push(x); });
  Object.keys(byWho).forEach(who => {
    const list = byWho[who];
    const nb = findUser(who);
    const mentor = nb && nb.mentorId ? findUser(nb.mentorId) : null;
    const lead = nb && nb.leadId ? findUser(nb.leadId) : null;
    const pick = (mentor && validEmail(mentor.email) && mentor.mailAuto !== false) ? mentor
      : (lead && validEmail(lead.email) && lead.mailAuto !== false) ? lead : null;
    const to = [pick ? pick.email : mailAdmin()].filter(validEmail);
    if (!to.length) return;
    const rws = list.slice(0, 6).map(x => `<tr>
       <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE;white-space:nowrap">${x.type === "wish" ? "诉求/吐槽" : "项目问题"}</td>
       <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE">${h(x.text || "").slice(0, 300)}
         ${x.proj ? `<div style="color:#7C8896;font-size:12px">项目：${h(x.proj)}${x.cat ? " · " + h(x.cat) : ""}</div>` : ""}
         ${x.blk ? `<div style="color:#7C8896;font-size:12px">卡点：${h(x.blk).slice(0, 160)}</div>` : ""}
         ${x.need ? `<div style="color:#7C8896;font-size:12px">需要谁：${h(x.need)}</div>` : ""}</td></tr>`).join("");
    const m = list.length > 6 ? `<p style="color:#7C8896;font-size:12px">另有 ${list.length - 6} 条，请到工作台查看。</p>` : "";
    const key = "issue|" + who + "|" + list.map(x => String(x.id || x.text || "").slice(0, 30)).sort().join("|");
    sendMail(`【问题协助】${nameOf(who)} 新提了 ${list.length} 条问题/诉求`,
      `<p><b>${h(nameOf(who))}</b> 在工作台提交了新内容，请尽快回应；48 小时未处理将升级主管。</p>
       <table style="border-collapse:collapse;width:100%;font-size:13px">
       <tr style="background:#EDF4FA;text-align:left"><th style="padding:7px 9px">类型</th><th style="padding:7px 9px">内容</th></tr>
       ${rws}</table>${m}`,
      "问题协助提醒 · 先发直属导师", { to, kind: "issue", trigger: "issue", key });
  });
}

function drillTotalServer(d) {
  const dims = [["content", 30], ["express", 25], ["pro", 25], ["qa", 20]];
  const ss = (d && Array.isArray(d.scores)) ? d.scores.filter(s => s && s.dims && dims.every(x => s.dims[x[0]] != null)) : [];
  if (!ss.length) return null;
  const avg = {}; dims.forEach(x => { avg[x[0]] = Math.round(ss.reduce((a, s) => a + Math.max(0, Math.min(100, +s.dims[x[0]] || 0)), 0) / ss.length); });
  return Math.round(dims.reduce((a, x) => a + avg[x[0]] * x[1], 0) / 100);
}
function helpScoreServer(r) { if (!r || !r.help) return 0; const a = r.acks || {}; const n = (a.mentor ? 1 : 0) + (a.lead ? 1 : 0); return n >= 2 ? 3 : (n === 1 ? 1 : 0); }

/* 产品地图档位（读 public/bank.js，用于日报里的「超期/节奏」判断；读不到则跳过该段） */
let BANK = null;
function loadBank() {
  try {
    const src = fs.readFileSync(path.join(__dirname, "public", "bank.js"), "utf8");
    BANK = new Function("window", src + "\nreturn window.BANK;")({});
    console.log("[bank] 已加载 " + ((BANK && BANK.levels) || []).length + " 个档位");
  } catch (e) { console.log("[bank] 未加载：" + e.message); BANK = null; }
}
function dueOf(L) {
  const s = String((L && L.due) || "").trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return m[1] + "-" + String(+m[2]).padStart(2, "0") + "-" + String(+m[3]).padStart(2, "0");
  const mm = String((L && L.period) || "").match(/(\d{1,2})/);
  if (!mm) return "";
  const y = bj(Date.now()).getUTCFullYear(), mo = +mm[1];
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return y + "-" + String(mo).padStart(2, "0") + "-" + String(last).padStart(2, "0");
}
function mapPaceServer(who, checks, quiz, today) {
  if (!BANK || !BANK.levels) return [];
  const done = completedNodes(who, checks, quiz);
  return BANK.levels.map(L => {
    const d = (L.nodes || []).filter(n => done.has(n.id)).length;
    const remain = Math.max(0, (L.goal || (L.nodes || []).length) - d);
    const due = dueOf(L);
    const left = due ? Math.round((new Date(due + "T00:00:00Z") - new Date(today + "T00:00:00Z")) / 86400000) : 0;
    return { name: L.n, d, goal: L.goal || (L.nodes || []).length, remain, due, left, over: remain > 0 && due && today > due, risk: remain > 0 && due && today <= due && left <= 7 };
  });
}

/* =====================================================================
   统一统计引擎：日报 / 周报 / 个人汇总 / 风险预警 全部走同一套口径
   口径（北京时间自然日）：
     · 活跃：当日有登录，或有任何业务动作（打卡/小测/客户档案/任务/进展/问题/回复/演练/自查/沉淀）
     · 通关节点：以 createdAt 为准（首次完成该节点）
     · 小测正确率：同一节点取当天最后一次作答（重做不重复累计）；累计正确率按每节点最新一次
     · 演练：近 14 天；超期：任务/项目 due < 统计截止日且未闭环
     · 客户档案本身不闭环；闭环只统计档案下经导师确认验收的任务/项目
   ===================================================================== */
function buildActivityMap(D) {
  const map = {};
  const add = (who, t, kind) => { if (!who) return; const ms = toMs(t); if (!ms) return; (map[who] = map[who] || []).push({ at: ms, kind }); };
  ((D.checkins || {}).list || []).filter(x => !x.del).forEach(x => {
    add(x.who, x.createdAt, "通关节点");
    const c = toMs(x.createdAt), u = toMs(x.updatedAt);
    if (u && u > c) add(x.who, x.updatedAt, "重做小测");
  });
  /* 小测作答实时留痕：每答一题都算一次业务动作，退出未交卷也保留 */
  ((D.quiz || {}).list || []).filter(x => !x.del).forEach(x => {
    add(x.who, x.createdAt, "小测作答");
    (x.answerAt || []).forEach(t => add(x.who, t, "小测作答"));
    if (x.status === "done") add(x.who, x.finishedAt || x.updatedAt, "小测交卷");
  });
  /* 只在「确实是后续更新」时记一次更新动作，避免创建当刻 createdAt=updatedAt 被算成两次动作 */
  const upd = (who, c, u, kind) => { if (toMs(u) > toMs(c)) add(who, u, kind); };
  ((D.carriers || {}).list || []).filter(x => !x.del).forEach(c => {
    add(c.who, c.createdAt, "新增客户档案"); upd(c.who, c.createdAt, c.updatedAt, "更新档案/任务");
    (c.actions || []).filter(v => !v.del).forEach(v => {
      add(c.who, v.createdAt, v.kind === "项目" ? "新增项目" : "新增任务");
      upd(c.who, v.createdAt, v.updatedAt, "更新任务/项目");
      /* 删除的进展不计入活跃；导师确认验收单独作为一次关键动作留痕 */
      (v.log || []).filter(l => !l.del).forEach(l => add(l.by || c.who, l.at, "进展记录"));
      if (v.cfm === 1 && v.cfmAt) add(v.cfmBy || c.who, v.cfmAt,
        (v.kind === "项目" ? "项目" : "任务") + "验收闭环");
    });
  });
  ((D.issues || {}).list || []).filter(x => !x.del).forEach(x => {
    add(x.who, x.createdAt, "提出问题"); upd(x.who, x.createdAt, x.updatedAt, "更新问题");
    (x.replies || []).forEach(r => add(r.by, r.at, "回复/互助"));
  });
  ((D.drills || {}).list || []).filter(x => !x.del).forEach(x => {
    add(x.who, x.createdAt, "演练"); upd(x.who, x.createdAt, x.updatedAt, "更新演练");
    (x.scores || []).forEach(sc => add(sc.by, sc.at, "演练评分"));
  });
  ((D.reveals || {}).list || []).filter(x => !x.del).forEach(x => add(x.who, x.at || x.updatedAt, "展开自查"));
  ((D.deposits || {}).list || []).filter(x => !x.del).forEach(x => {
    add(x.who, x.createdAt, "知识沉淀"); upd(x.who, x.createdAt, x.updatedAt, "更新沉淀");
  });
  return map;
}
function snapshot() {
  const D = DOC || emptyDoc();
  return {
    D,
    checkins: (D.checkins.list || []).filter(x => !x.del),
    quiz: ((D.quiz || {}).list || []).filter(x => !x.del),
    carriers: (D.carriers.list || []).filter(x => !x.del),
    issues: (D.issues.list || []).filter(x => !x.del),
    drills: (D.drills.list || []).filter(x => !x.del),
    reveals: ((D.reveals || {}).list || []).filter(x => !x.del),
    deposits: ((D.deposits || {}).list || []).filter(x => !x.del),
    activity: buildActivityMap(D),
  };
}
/* 与前端 gradeRec 同一口径：题库修订后历史成绩只升不降（改题库不清零新人成绩）。
   新作答记录用服务端判卷快照 ansOk；历史记录靠 wrong 文本 + 旧答案 oa / nz 重算。 */
function gradeQuizRec(x) {
  if (!x || !Array.isArray(x.answers) || !(+x.total > 0) || !x.nodeId) return x;
  const nd = bankNode(x.nodeId);
  if (!nd || !Array.isArray(nd.qz) || !nd.qz.length) return x;
  const n = nd.qz.length, ans = x.answers.slice(0, n).map(v => (+v >= 0 ? +v : -1));
  while (ans.length < n) ans.push(-1);
  if (ans.some(v => v < 0)) return x;
  const hasOk = Array.isArray(x.ansOk), hasWrong = Array.isArray(x.wrong);
  if (!hasOk && !hasWrong) return x;
  let correct = 0; const wrong = [];
  nd.qz.forEach((q, i) => {
    let ok;
    if (hasOk && x.ansOk[i] !== undefined) ok = !!x.ansOk[i];
    else if (q.nz) ok = true;
    else if (typeof q.oa === "number" && ans[i] === q.oa) ok = true;
    else ok = !hasWrong || x.wrong.indexOf(q.q) < 0;
    if (ok) correct++; else wrong.push(q.q);
  });
  if (correct === x.correct && wrong.length === (x.wrong || []).length) return x;
  return Object.assign({}, x, { correct, wrong, total: n });
}
/* 每个节点的「官方小测成绩」：独立小测记录优先；旧版打卡里自带成绩的节点作为兜底。
   只看交卷记录，避免做了一半的答案把正确率算进去。
   同一节点重做多次时，取「最早一次交卷」作为首次成绩计入口径；
   重做记录完整保留、单独展示，但不会抬高正确率，避免刷题刷分。 */
function firstQuizPerNode(list, quizList) {
  const legacy = {}, qz = {};
  (list || []).filter(x => (+x.total) > 0 && x.nodeId).forEach(x0 => {
    const x = gradeQuizRec(x0), k = x.nodeId, t = toMs(x.updatedAt || x.createdAt), p = legacy[k];
    if (!p || t < toMs(p.updatedAt || p.createdAt)) legacy[k] = x;
  });
  (quizList || []).filter(x => x.status === "done" && (+x.total) > 0 && x.nodeId).forEach(x0 => {
    const x = gradeQuizRec(x0), k = x.nodeId, t = toMs(x.finishedAt || x.updatedAt || x.createdAt), p = qz[k];
    if (!p || t < toMs(p.finishedAt || p.updatedAt || p.createdAt)) qz[k] = x;
  });
  return Object.values(Object.assign({}, legacy, qz));
}
function quizSum(list) {
  let correct = 0, total = 0;
  list.forEach(x0 => { const x = gradeQuizRec(x0); correct += Math.max(0, +x.correct || 0); total += Math.max(0, +x.total || 0); });
  return { correct, total, acc: total > 0 ? Math.round(correct * 100 / total) : null };
}
/* 已完成小测的节点：独立小测交卷 或 旧版打卡记录里带小测成绩 */
function quizDoneNodes(who, checks, quiz) {
  const s = new Set();
  (checks || []).filter(x => x.who === who && x.nodeId && (+x.total) > 0).forEach(x => s.add(x.nodeId));
  (quiz || []).filter(x => x.who === who && x.nodeId && x.status === "done").forEach(x => s.add(x.nodeId));
  return s;
}
/* 节点通关 = 小测已交卷 + 学/用笔记已打卡；两者分开记录，但都完成才算通关 */
function completedNodes(who, checks, quiz) {
  const qz = quizDoneNodes(who, checks, quiz);
  const note = new Set((checks || []).filter(x => x.who === who && x.nodeId && (x.note || x.use)).map(x => x.nodeId));
  return new Set([...note].filter(id => qz.has(id)));
}
function goalProgress(who, checks, quiz) {
  if (!BANK || !BANK.levels) return null;
  const done = completedNodes(who, checks, quiz);
  let got = 0, total = 0;
  BANK.levels.forEach(L => {
    const nodes = L.nodes || [];
    total += L.goal || nodes.length;
    got += nodes.filter(n => done.has(n.id)).length;
  });
  return total ? { got, total, pct: Math.round(got * 100 / total) } : null;
}
function workdaysAfter(lastDay, endDay) {
  let n = 0, d = lastDay;
  while (d < endDay) {
    d = dayAdd(d, 1);
    const wd = new Date(d + "T00:00:00Z").getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}
function userStats(u, days, S) {
  const snap = S || snapshot();
  const daySet = new Set(days);
  const end = days[days.length - 1];
  const inRange = t => { const ms = toMs(t); return !!ms && daySet.has(bjKey(ms)); };

  const ci = snap.checkins.filter(x => x.who === u.id);
  const newRecs = ci.filter(x => inRange(x.createdAt));
  const quizAll = snap.quiz.filter(x => x.who === u.id);
  const quizDone = quizAll.filter(x => x.status === "done" && (+x.total) > 0);
  /* 官方成绩：每节点首次交卷；旧版打卡里带成绩的记录作为兼容兜底 */
  const official = firstQuizPerNode(ci, quizAll);
  const officialToday = official.filter(x => inRange(x.finishedAt || x.updatedAt || x.createdAt));
  const q = quizSum(officialToday);
  const cum = quizSum(official);
  const officialIds = new Set(official.map(x => x.id));
  const retryRecs = quizDone.filter(x => !officialIds.has(x.id) && inRange(x.finishedAt || x.updatedAt || x.createdAt))
    .concat(ci.filter(x => (+x.total) > 0 && toMs(x.updatedAt) > toMs(x.createdAt) && inRange(x.updatedAt)));

  const cars = snap.carriers.filter(x => x.who === u.id);
  const acts = [];
  cars.forEach(c => (c.actions || []).filter(v => !v.del).forEach(v => acts.push(v)));
  /* 客户档案不闭环：open/overdue 均只针对档案下的任务/项目 */
  const doneActs = acts.filter(v => (v.st || 0) === 2);
  const openActs = acts.filter(v => (v.st || 0) !== 2);
  const reviewActs = openActs.filter(v => v.cfm === 3);
  const overdue = openActs.filter(v => { const due = String(v.due || "").slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(due) && due < end; });

  const ops = snap.issues.filter(x => x.who === u.id && issueOpen(x));
  const opsNew = snap.issues.filter(x => x.who === u.id && inRange(x.createdAt));
  let hs = 0, hn = 0;
  snap.issues.forEach(x => (x.replies || []).forEach(r => {
    if (r.by === u.id && inRange(r.at)) { const s = helpScoreServer(r); hs += s; if (s) hn++; }
  }));

  const drills = snap.drills.filter(x => x.who === u.id);
  const last14 = dayAdd(end, -13);
  const drills14 = drills.filter(x => { const k = bjKey(x.createdAt); return k >= last14 && k <= end; });
  /* 均分与「近 14 天演练次数」同口径，避免次数与均分跨时间范围 */
  const scores = drills14.map(drillTotalServer).filter(v => v != null);
  const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;

  const reveals = snap.reveals.filter(x => x.who === u.id);
  const deposits = snap.deposits.filter(x => x.who === u.id);

  const actsOn = (snap.activity[u.id] || []).filter(a => daySet.has(bjKey(a.at)));
  const lastAct = actsOn.length ? actsOn.reduce((m, a) => (a.at >= m.at ? a : m), actsOn[0]) : null;
  const activityAt = lastAct ? lastAct.at : 0;
  const lastAt = (snap.activity[u.id] || []).reduce((m, a) => Math.max(m, a.at), 0);
  const kinds = {};
  actsOn.forEach(a => { kinds[a.kind] = (kinds[a.kind] || 0) + 1; });

  let loginAt = 0;
  const loginDays = new Set();
  (MS.logins || []).forEach(l => {
    if (l.id !== u.id || !inRange(l.at)) return;
    loginAt = Math.max(loginAt, toMs(l.at));
    loginDays.add(bjKey(l.at));
  });
  if (u.lastLoginAt && inRange(u.lastLoginAt)) { loginAt = Math.max(loginAt, toMs(u.lastLoginAt)); loginDays.add(bjKey(u.lastLoginAt)); }

  const inviteDay = u.createdAt ? bjKey(u.createdAt) : "";
  const doneAll = completedNodes(u.id, ci, quizAll);
  return {
    u, days, end, joinsDays: inviteDay ? daysBetween(inviteDay, end) : 999,
    nodesDone: doneAll.size,
    /* 只统计真正关联到产品地图节点、且已同时完成小测与学/用笔记的记录 */
    nodesNew: new Set(newRecs.filter(x => x.nodeId && doneAll.has(x.nodeId)).map(x => x.nodeId)).size,
    newRecs, retryRecs,
    quizNodes: officialToday.length, quizCorrect: q.correct, quizTotal: q.total, quizAcc: q.acc,
    cumCorrect: cum.correct, cumTotal: cum.total, cumAcc: cum.acc,
    cars: cars.length, carsIn: cars.filter(x => inRange(x.createdAt || x.updatedAt)).length,
    tasks: acts.length, tasksDone: doneActs.length, tasksReview: reviewActs.length,
    tasksTodo: openActs.filter(v => (v.st || 0) === 0).length,
    tasksDoing: openActs.filter(v => (v.st || 0) === 1).length,
    tasksIn: acts.filter(v => inRange(v.createdAt)).length,
    open: openActs.length, overdue: overdue.length, review: reviewActs.length, done: doneActs.length,
    ops: ops.length, opsNew: opsNew.length,
    dr14: drills14.length, drTotal: drills.length, avg, hs, hn,
    reveals: reveals.length, revealsIn: reveals.filter(x => inRange(x.at || x.updatedAt)).length,
    deposits: deposits.length, depositsIn: deposits.filter(x => inRange(x.createdAt)).length,
    activityAt, lastKind: lastAct ? lastAct.kind : "", lastActiveAt: lastAt, lastActiveDay: lastAt ? bjKey(lastAt) : "",
    loginAt, activeAt: Math.max(activityAt, loginAt), activeDays: new Set([...actsOn.map(a => bjKey(a.at)), ...loginDays]).size, kinds,
    paces: mapPaceServer(u.id, snap.checkins, quizAll, end),
    goal: goalProgress(u.id, snap.checkins, quizAll),
  };
}
/* 风险分级在新模板里统一由 riskOf() 计算（见下方邮件模板区），旧 riskItems 已下线 */


/* =====================================================================
   邮件内容：面向行动的四套模板（新人日报/周报、导师主管日报/周报）
   所有数字在发送那一刻从实时数据聚合，无任何写死示例；无数据的段落自动隐藏。
   ===================================================================== */
const DAY_MS = 86400000;
function tasksOf(u, S) {
  const out = [];
  S.carriers.filter(c => c.who === u.id).forEach(c =>
    (c.actions || []).filter(v => !v.del).forEach(v => out.push(Object.assign({}, v, { car: c.name, carId: c.id }))));
  return out;
}
const taskOpen = v => (v.st || 0) !== 2;
function taskOverDays(v, day) {
  const d = String(v.due || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d >= day) return 0;
  return Math.round((new Date(day + "T00:00:00Z") - new Date(d + "T00:00:00Z")) / DAY_MS);
}
const waitDays = t => { const ms = toMs(t); return ms ? Math.max(0, Math.floor((Date.now() - ms) / DAY_MS)) : 0; };
const carNext = c => c.nextAt || c.nextDate || "";
/* 某位新人的风险分级（红/黄/绿），规则按已确认阈值 */
function riskOf(u, S, s, day) {
  const acts = tasksOf(u, S), open = acts.filter(taskOpen);
  const overdue = open.filter(v => taskOverDays(v, day) >= 1).sort((a, b) => taskOverDays(b, day) - taskOverDays(a, day));
  const reviews = open.filter(v => v.cfm === 3).sort((a, b) => toMs(a.updatedAt) - toMs(b.updatedAt));
  const maxOver = overdue.length ? taskOverDays(overdue[0], day) : 0;
  const maxRev = reviews.length ? waitDays(reviews[0].updatedAt) : 0;
  const idle = s.lastActiveDay ? workdaysAfter(s.lastActiveDay, day) : (s.joinsDays >= 1 ? 99 : 0);
  const slowIssues = (S.issues || []).filter(x => x.who === u.id && issueOpen(x) && waitDays(x.createdAt) >= 2);
  const carsLate = S.carriers.filter(c => c.who === u.id).filter(c => {
    const d = carNext(c); if (!d || d >= day) return false;
    const touch = Math.max(toMs(c.updatedAt), ...((c.actions || []).map(v => toMs(v.updatedAt))));
    return !touch || Math.floor((Date.now() - touch) / DAY_MS) >= 3;
  });
  /* 客户阶段目标日已过但还有未闭环任务：和页面预警同一口径 */
  const goalLate = S.carriers.filter(c => c.who === u.id).filter(c => {
    const g = String(c.goalAt || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(g) || g >= day) return false;
    return (c.actions || []).filter(v => !v.del && taskOpen(v)).length > 0;
  });
  const red = [], yellow = [];
  if (maxOver >= 3) red.push(`任务超期 ${maxOver} 天：${overdue[0].text}`);
  if (maxRev >= 3) red.push(`待验收已等 ${maxRev} 天：${reviews[0].text}`);
  if (idle >= 3) red.push(`连续 ${idle} 个工作日无任何动作`);
  if (slowIssues.length) red.push(`问题「${String(slowIssues[0].text || "").slice(0, 30)}」已等 ${waitDays(slowIssues[0].createdAt)} 天未答复`);
  if (carsLate.length) red.push(`客户「${carsLate[0].name}」跟进日已过 ${Math.abs(Math.round((new Date(carsLate[0].nextAt || carsLate[0].nextDate) - new Date(day)) / DAY_MS))} 天且无新进展`);
  if (goalLate.length) red.push(`客户「${goalLate[0].name}」阶段目标日 ${String(goalLate[0].goalAt).slice(0, 10)} 已过，仍有未闭环任务`);
  const stale = open.filter(v => v.cfm !== 3 && waitDays(v.updatedAt) > 5);
  if (stale.length && maxOver < 3) yellow.push(`任务停滞 ${waitDays(stale[0].updatedAt)} 天：${stale[0].text}`);
  if (s.quizTotal > 0 && s.quizAcc != null && s.quizAcc < 70) yellow.push(`小测正确率 ${s.quizAcc}%（${s.quizCorrect}/${s.quizTotal}）`);
  if (s.dr14 === 0 && s.joinsDays >= 14) yellow.push("近 14 天无演练记录");
  if (reviews.length && maxRev < 3) yellow.push(`待验收 ${reviews.length} 项`);
  const noTaskCars = S.carriers.filter(c => c.who === u.id && !(c.actions || []).filter(v => !v.del).length);
  if (noTaskCars.length) yellow.push(`${noTaskCars.length} 个客户档案下还没有任务/项目`);
  if (idle === 2) yellow.push("连续 2 个工作日无动作");
  return { level: red.length ? "red" : (yellow.length ? "yellow" : "green"), red, yellow, overdue, reviews, idle };
}
const LIGHT = {
  red: { t: "需介入", c: "#B03A2E", bg: "#FDEDEA", bd: "#F3CFC9" },
  yellow: { t: "需关注", c: "#A9691B", bg: "#FFFBF0", bd: "#F3E7C9" },
  green: { t: "正常", c: "#3C6B1A", bg: "#F5FFF0", bd: "#CFEBD0" },
};
const lightTag = lv => { const L = LIGHT[lv]; return `<span style="display:inline-block;padding:1px 8px;border-radius:999px;background:${L.bg};border:1px solid ${L.bd};color:${L.c};font-size:11.5px;font-weight:700">${L.t}</span>`; };
const mailBox = (title, inner, tone) => {
  const L = LIGHT[tone || "green"];
  return `<div style="margin-top:14px;background:${L.bg};border:1px solid ${L.bd};border-radius:8px;padding:10px 12px"><b style="color:${L.c}">${title}</b>${inner}</div>`;
};
const ul = (arr, color) => `<ul style="margin:5px 0 0 18px;padding:0;font-size:12.8px;color:${color || "#4A5568"}">${arr.map(t => `<li>${t}</li>`).join("")}</ul>`;
/* 新人下一步：系统按「退回待改 → 超期 → 最近截止 → 客户跟进 → 学习短板」生成 */
function nextStepsFor(u, S, s, day) {
  const open = tasksOf(u, S).filter(taskOpen), out = [];
  open.filter(v => v.cfm === 2).sort((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt)).slice(0, 1)
    .forEach(v => out.push(`按导师意见修改后重新提交：${v.text}`));
  open.filter(v => taskOverDays(v, day) >= 1).sort((a, b) => taskOverDays(b, day) - taskOverDays(a, day)).slice(0, 1)
    .forEach(v => out.push(`优先处理超期任务：${v.text}（已超 ${taskOverDays(v, day)} 天）`));
  open.filter(v => v.due && v.due >= day).sort((a, b) => String(a.due).localeCompare(String(b.due))).slice(0, 1)
    .forEach(v => out.push(`推进最近截止任务：${v.text}（${v.due} 前）`));
  S.carriers.filter(c => c.who === u.id && carNext(c) && carNext(c) <= day).slice(0, 1)
    .forEach(c => out.push(`跟进客户「${c.name}」（原计划 ${carNext(c)}）`));
  /* 若上面规则没凑满 3 条，用「补数据质量」的建议兜底，避免只给一句空泛建议 */
  if (out.length < 3) {
    const cars = S.carriers.filter(c => c.who === u.id);
    const noTask = cars.filter(c => !(c.actions || []).filter(v => !v.del).length);
    const noNext = cars.filter(c => !carNext(c));
    const extra = [];
    if (noTask.length) extra.push(`给「${noTask[0].name}」补一条下一步任务（做什么 + 截止日）`);
    if (noNext.length) extra.push(`给「${noNext[0].name}」补下次跟进日`);
    if (s.quizAcc != null && s.quizAcc < 70) extra.push(`重做错题并回顾节点原文（当前正确率 ${s.quizAcc}%）`);
    else if (!s.quizTotal) extra.push("做一次节点小测，确认这一周的掌握情况");
    if (s.dr14 === 0 && s.joinsDays >= 14) extra.push("安排一次演练（演讲 / 客户培训）并复盘");
    if (!s.activeAt) extra.push("补一条今日进展，说明做到哪一步");
    if (s.depositsIn === 0) extra.push("把本周一个客户的情况整理成知识沉淀，方便下次复用");
    if (s.hn === 0) extra.push("去「② 协助」帮同伴看一个问题，积累互助分");
    extra.push("和导师约 10 分钟复盘，确认下周优先级");
    extra.forEach(t => { if (out.length < 3 && out.indexOf(t) < 0) out.push(t); });
  }
  if (!out.length) out.push("挑一个未闭环任务，今天更新一条进展");
  return [...new Set(out)].slice(0, 3);
}
/* 新人日报/周报的「一句话」在各模板内按当日/当周数据现算，不再单独抽函数 */

/* ---------- 新人日报（发给本人，所有板块固定展示，没数据也写「无」） ---------- */
function buildNewbieDaily(u, day, S0) {
  const S = S0 || snapshot();
  const dayKey = day || bjKey(Date.now());
  const s = userStats(u, [dayKey], S);
  const allTasks = tasksOf(u, S);
  const open = allTasks.filter(taskOpen);
  const returned = open.filter(v => v.cfm === 2);
  const blocked = open.filter(v => v.blocked);
  const mlines = latestEvalRecent(u, "daily", 7).split(/\n+/).map(x => x.replace(/^\s*\d+[.、)]\s*/, "").trim()).filter(Boolean);
  const aiLines = mlines.length ? [] : aiEvalLines(u);
  /* 认可：优先讲今天做了什么；今天没有，再退到本周亮点。没有证据就不硬夸。 */
  const rec = recognitionAll().byWho[u.id] || null;
  const good = rec ? (rec.todayH.length ? rec.todayH : rec.highlights.map(x => x.text).slice(0, 2)) : [];
  const steps = nextStepsFor(u, S, s, dayKey);
  const stepTitle = "我的下一步（按优先级）";

  const closedToday = allTasks.filter(v => (v.st || 0) === 2 && bjKey(v.cfmAt || v.updatedAt) === dayKey);
  const submitted = allTasks.filter(v => v.cfm === 3 && bjKey(v.updatedAt) === dayKey);
  const logs = [];
  allTasks.forEach(v => (v.log || []).filter(y => !y.del && y.by === u.id && bjKey(y.at) === dayKey)
    .forEach(y => logs.push(`${v.car} · ${v.text}：${y.text}`)));
  const nodeNames = [...new Set(s.newRecs.filter(x => x.nodeId).map(x => x.module || x.line || x.nodeId))];
  const newCars = S.carriers.filter(c => c.who === u.id && bjKey(c.createdAt) === dayKey);
  const touchedCars = S.carriers.filter(c => c.who === u.id && bjKey(c.updatedAt) === dayKey && bjKey(c.createdAt) !== dayKey);
  const todayIssues = (S.issues || []).filter(x => x.who === u.id && bjKey(x.createdAt) === dayKey);
  const drillsToday = (S.drills || []).filter(x => x.who === u.id && bjKey(x.createdAt) === dayKey).length;
  const mrv = monthlyReviewFor(u.id);
  if (mrv && mrv.required && !mrv.selfDone) steps.unshift(`完成 ${mrv.label} 复盘自评（约 1 小时，保存即生效，不用等导师/主管）`);

  /* 今日一句话：把当天最有信息量的数字/名称拼出来 */
  const bits = [];
  if (closedToday.length) bits.push(`闭环 ${closedToday.length} 项（${closedToday.map(v => v.text).slice(0, 2).join("、")}）`);
  if (nodeNames.length) bits.push(`通关 ${nodeNames.length} 个节点`);
  if (s.quizTotal > 0) bits.push(`小测 ${s.quizCorrect}/${s.quizTotal}（${s.quizAcc}%）`);
  if (logs.length) bits.push(`更新 ${logs.length} 条任务进展`);
  if (submitted.length) bits.push(`提交验收 ${submitted.length} 项`);
  if (newCars.length) bits.push(`新登记客户 ${newCars.length} 个（${newCars.map(c => c.name).slice(0, 2).join("、")}）`);
  else if (touchedCars.length) bits.push(`跟进客户 ${touchedCars.length} 个（${touchedCars.map(c => c.name).slice(0, 2).join("、")}）`);
  if (returned.length) bits.push(`有 ${returned.length} 项被退回待改`);
  const oneLine = bits.length ? "今天" + bits.join("、") + "。" : (s.activeAt ? "今天有登录/浏览动作，但没有产生可记录的推进。" : "今天还没有任何动作，先从一个小任务开始。");

  const row = (k, v, color) => `<tr><td style="padding:5px 8px;color:#5C6772;white-space:nowrap;vertical-align:top">${k}</td><td style="padding:5px 8px${color ? ";color:" + color : ""}">${v}</td></tr>`;
  const progressTable = `<table style="border-collapse:collapse;width:100%;font-size:12.8px;margin-top:4px">
    ${row("通关节点", nodeNames.length ? nodeNames.slice(0, 6).map(h).join("、") : "今日无通关节点")}
    ${row("小测得分", s.quizTotal > 0 ? `${s.quizCorrect}/${s.quizTotal}（${s.quizAcc}%）` : "今日无小测")}
    ${row("任务/项目进展", logs.length ? logs.slice(0, 5).map(h).join("<br>") : "今日没有更新任务进展")}
    ${row("提交验收", submitted.length ? submitted.map(v => h(v.text)).join("、") : "今日无提交验收")}
    ${row("客户档案", newCars.length ? `新建：${newCars.map(c => h(c.name)).slice(0, 5).join("、")}` : (touchedCars.length ? `更新：${touchedCars.map(c => h(c.name)).slice(0, 5).join("、")}` : "今日无客户档案变更"))}
    ${row("问题 / 求助", todayIssues.length ? `新增 ${todayIssues.length} 条：${todayIssues.slice(0, 2).map(x => h(String(x.text || "").slice(0, 30))).join("；")}` : "今日无新问题")}
    ${row("演练 / 自查 / 沉淀", `演练今日 ${drillsToday} 次（近 14 天 ${s.dr14} 次）· 自查 ${s.revealsIn} 条 · 沉淀 ${s.depositsIn} 篇`)}
    ${row("月度复盘", mrv ? `${h(mrv.label)} · ${h(reviewStatusText(mrv))}${mrv.required && !mrv.selfDone ? "（在「复盘」页完成自评）" : ""}` : "暂无")}
  </table>`;

  const blockItems = [];
  blocked.forEach(v => blockItems.push(`<b>${h(v.text)}</b>：${h(v.blocked)}${v.need ? `（需要：${h(v.need)}）` : ""}`));
  returned.forEach(v => {
    const reason = (v.log || []).filter(y => /退回/.test(y.text || "")).slice(-1).map(y => y.text)[0];
    blockItems.push(`<b>${h(v.text)}</b> 被退回：${h(reason || "请按导师意见补充后重新提交")}`);
  });
  const blockHtml = blockItems.length ? ul(blockItems, "#8C2B1F") : `<div style="font-size:12.5px;color:#3C6B1A">今天没有记录卡点或被退回的内容，继续保持。</div>`;

  return `<div style="border:1px solid #E3E8EE;border-radius:10px;padding:14px 16px;margin-top:12px">
    <div style="font-size:15px;font-weight:700;color:#17558F">${h(u.name)} <span style="font-size:12px;color:#7C8896;font-weight:400">${dayKey} 今日小结</span></div>
    <div style="margin-top:6px;font-size:13px;color:#2C3E50">${oneLine}</div>
    ${mailBox(good.length ? "今天做得好的" : "今天还没有记录",
      good.length
        ? `<ul style="margin:5px 0 0 18px;padding:0;font-size:13px;color:#274A0F">${good.slice(0, 4).map(t => `<li>${h(t)}</li>`).join("")}</ul>
           <div style="font-size:12px;color:#7C8896;margin-top:4px">${h(rec.support || "")}</div>`
        : `<div style="font-size:12.8px;color:#7C8896;margin-top:4px">不用补记录。从一次打卡或一条任务进展开始，系统就会记下来。</div>`, "green")}
    ${mailBox("我的今日进展", progressTable, "green")}
    ${mailBox("卡住的地方", blockHtml, blockItems.length ? "red" : "green")}
    ${mailBox(stepTitle, `<ol style="margin:5px 0 0 18px;padding:0;font-size:13px;color:#1A5276">${steps.map(t => `<li>${h(t)}</li>`).join("")}</ol>`, "yellow")}
    ${mailBox(aiLines.length ? "AI 主管观察（导师暂未点评）" : "导师给你的要求",
      mlines.length ? `<ol style="margin:5px 0 0 18px;padding:0;font-size:13px">${mlines.slice(0, 3).map(t => `<li>${h(t)}</li>`).join("")}</ol><div style="font-size:12px;color:#7C8896;margin-top:3px">导师要求优先于上面的系统建议。</div>`
      : aiLines.length ? `<ol style="margin:5px 0 0 18px;padding:0;font-size:13px">${aiLines.slice(0, 3).map(t => `<li>${h(t)}</li>`).join("")}</ol><div style="font-size:12px;color:#7C8896;margin-top:3px">AI 根据今天的打卡、小测和任务进展生成，不是导师原话；导师点评后以导师为准。</div>`
      : `<div style="font-size:12.8px;color:#7C8896;margin-top:4px">导师暂未填写额外要求，按上面的下一步执行即可。</div>`, "yellow")}
  </div>`;
}


/* ---------- 月度复盘：按上一个自然月取依据 ----------
   月度复盘只针对上一个自然月（12 月复盘 11 月）；只覆盖 Q4 的 10/11/12 月，
   其他月份返回 null，不生成复盘待办，避免跨季度乱提醒。 */
const REVIEW_MONTHS = ["10 月", "11 月", "12 月"];
/* 月度复盘不再用线性状态机：新人自评 / 导师复盘 / 主管复盘各自独立，
   谁写了算谁完成，不设先后顺序；旧 status/submittedAt 只做兼容兜底。 */
function reviewTargetMonth(now) {
  const d = new Date((now || Date.now()) + 8 * 3600e3);
  const bm = d.getUTCMonth();
  const pm = (bm + 11) % 12;
  const idx = [9, 10, 11].indexOf(pm);
  if (idx < 0) return null;
  const year = pm === 11 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
  return { m: idx, label: REVIEW_MONTHS[idx], year, month: pm,
    since: Date.UTC(year, pm + 1, 1) - 8 * 3600e3 };
}
/* 一条复盘记录拆成三部分，各自判断是否已写 */
function reviewParts(c) {
  c = c || {};
  const evid = Array.isArray(c.evid) ? c.evid : [];
  const selfDone = !!(String(c.ev || "").trim() || evid.length) || !!c.selfAt
    || (Number(c.status) || 0) >= 1 || !!c.submittedAt;
  const mentorDone = !!String(c.fb || "").trim() || (Number(c.status) || 0) >= 2;
  const leadDone = !!String(c.concl || "").trim() || (Number(c.status) || 0) >= 3;
  return { selfDone, mentorDone, leadDone, done: selfDone && mentorDone && leadDone };
}
function reviewStatusText(r) {
  if (!r) return "暂无";
  if (!r.required) return `${r.label}不强制（项目 10 月底启动）`;
  return `新人自评 ${r.selfDone ? "✓" : "待写"} · 导师复盘 ${r.mentorDone ? "✓" : "待写"} · 主管复盘 ${r.leadDone ? "✓" : "待写"}`;
}
function monthlyReviewFor(id, now) {
  const t = reviewTargetMonth(now);
  if (!t) return null;
  const c = ((DOC && DOC.reviews && DOC.reviews.map) || {})["m" + t.m + "." + id] || {};
  return Object.assign({
    m: t.m, label: t.label, required: t.m !== 0, since: t.since,
    snap: c.snap || "", snapAt: c.snapAt || 0,
    selfAt: c.selfAt || c.submittedAt || 0, fbAt: c.fbAt || 0, conclAt: c.conclAt || 0,
  }, reviewParts(c));
}
/* 每月 10 日后还没完成，复盘待办升红 */
function reviewLate(now) {
  return new Date((now || Date.now()) + 8 * 3600e3).getUTCDate() > 10;
}

/* ---------- 导师 / 主管每日进展（自动邮件） ----------
   用户反馈：原来的完整日报信息太多、看不懂。这里只讲三件事：
     1) 今天做了什么；2) 还有多少没闭环、停了多久；3) 近 24 小时闭环用了几天的时长。
   每位新人一段，最后一行是「需要你做什么」。 */
function buildStaffDailyDigest(day, newbieIds, opts) {
  const o = opts || {};
  const theDay = day || bjKey(Date.now());
  const S = snapshot();
  const all = (USERS.users || []).filter(u => u.role === "newbie" && u.active !== false);
  const list = newbieIds && newbieIds.length ? all.filter(u => newbieIds.indexOf(u.id) >= 0) : all;
  const now = Date.now(), since24 = now - 24 * 3600e3;
  const rows = list.map(u => {
    const acts = tasksOf(u, S);
    const open = acts.filter(taskOpen);
    const closedToday = acts.filter(v => (v.st || 0) === 2 && bjKey(v.cfmAt || v.updatedAt) === theDay);
    const closed24 = acts.filter(v => (v.st || 0) === 2 && toMs(v.cfmAt) >= since24);
    const avgDays = closed24.length
      ? closed24.reduce((n, v) => n + Math.max(0, (toMs(v.cfmAt) - toMs(v.createdAt || v.updatedAt)) / 86400e3), 0) / closed24.length
      : null;
    const overList = open.map(v => ({ v, over: taskOverDays(v, theDay) })).filter(x => x.over >= 1)
      .sort((a, b) => b.over - a.over);
    const staleList = open.filter(v => !overList.some(x => x.v === v))
      .map(v => ({ v, age: waitDays(v.updatedAt || v.createdAt) })).sort((a, b) => b.age - a.age);
    const logs = [];
    acts.forEach(v => (v.log || []).filter(l => !l.del && l.at && bjKey(l.at) === theDay && l.by === u.id)
      .forEach(l => logs.push(v.text + "：" + String(l.text || "").slice(0, 36))));
    const reviews = open.filter(v => v.cfm === 3);
    const openIssues = (S.issues || []).filter(x => x.who === u.id && issueOpen(x));
    const staffIssues = openIssues.filter(x => ((Number(x.status)||0) === ISSUE_ST.WAIT_STAFF));
    const newbieIssues = openIssues.filter(x => ((Number(x.status)||0) === ISSUE_ST.WAIT_NEWBIE));
    /* 已升级到主管的协助（超过 8 小时没接）——只有这些才需要主管本人处理 */
    const escalated = staffIssues
      .map(x => ({ x, wh: Math.floor((now - toMs(x.waitingSince || x.createdAt)) / 3600000) }))
      .filter(o => o.wh >= ESCALATE_H).sort((a, b) => b.wh - a.wh);
    const over3 = overList.filter(o => o.over >= 3);
    const newIssues = (S.issues || []).filter(x => x.who === u.id && bjKey(x.createdAt) === theDay).length;
    /* 本周赋能计划：只看近 7 天有交集的计划，避免把历史计划算进日报 */
    const plans = (((S.D || {}).enable || {}).list || []).filter(x => !x.del && x.who === u.id
      && (!x.endAt || x.endAt >= dayAdd(theDay, -6)) && (!x.startAt || x.startAt <= theDay));
    const planItems = plans.reduce((a, x) => a.concat((x.items || []).filter(i => i && !i.del)), []);
    const planN = planItems.length, planDone = planItems.filter(i => i.done).length;
    const planPending = plans.filter(x => {
      const its = (x.items || []).filter(i => i && !i.del);
      return its.length > 0 && its.every(i => i.done) && (Number(x.status) || 0) !== 2;
    }).length;
    const drills = (S.drills || []).filter(x => x.who === u.id && bjKey(x.createdAt) === theDay).length;
    const mrv = monthlyReviewFor(u.id, now);
    const bits = [];
    if (closedToday.length) bits.push(`闭环 ${closedToday.length} 项（${closedToday.slice(0, 2).map(v => v.text).join("、")}）`);
    if (logs.length) bits.push(`更新 ${logs.length} 条进展`);
    if (drills) bits.push(`演练 ${drills} 次`);
    if (newIssues) bits.push(`新提问题 ${newIssues} 条`);
    const today = bits.length ? "今天" + bits.join("、") + "。" : "今天没有新的进展记录。";
    const openBits = [];
    if (overList.length) openBits.push(`超期 ${overList.length} 项（最久 ${overList[0].over} 天）`);
    const stale3 = staleList.filter(x => x.age >= 3).length;
    if (stale3) openBits.push(`停滞 ≥3 天 ${stale3} 项`);
    /* 每项都带深链：点任务直达任务卡，不用再自己找 */
    const watch = (overList.length ? overList : staleList).slice(0, 3).map(x => ({
      label: x.v.text,
      note: x.over ? `超期 ${x.over} 天` : `停滞 ${x.age} 天`,
      href: "#tab=plan&task=" + x.v.carId + "." + x.v.id,
    }));
    return { u, today, openN: open.length, openBits, watch, mrv,
      closed24N: closed24.length, avgDays,
      reviewN: reviews.length, answerN: staffIssues.length, waitN: newbieIssues.length,
      need: reviews.length + staffIssues.length, escalated, over3, planN, planDone, planPending };
  });
  const sum = f => rows.reduce((n, r) => n + f(r), 0);
  const totalClosed = rows.reduce((n, r) => n + r.closed24N, 0);
  /* 主管只看「团队合计 + 需要介入的人」，不再把每位新人的明细重复发一遍；
     导师看自己名下每位新人的完整明细。 */
  /* 主管版：只讲「团队合计 + 已升级/严重超期，需要你拍板的人」，不讲每日明细，
     和导师版彻底分开，避免两个人收到几乎一样的两封。 */
  const planT = rows.reduce((n, r) => n + r.planN, 0), planD = rows.reduce((n, r) => n + r.planDone, 0);
  const planP = rows.reduce((n, r) => n + r.planPending, 0);
  if (o.lead) {
    const needRows = rows.filter(r => r.escalated.length || r.over3.length);
    const escN = rows.reduce((n, r) => n + r.escalated.length, 0), o3N = rows.reduce((n, r) => n + r.over3.length, 0);
    const leadHtml = `<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#0B3A63">${theDay} 团队进展（主管）</p>
   <div style="font-size:13px;color:#2C3E50">只列需要你介入的异常；每位新人的日常明细已发给各自导师。</div>
   <div style="font-size:12.5px;color:#7C8896;margin:5px 0 2px">团队合计：未闭环 <b>${sum(r => r.openN)}</b> 项 · 今日闭环 <b>${totalClosed}</b> 项 · 已升级协助 <b>${escN}</b> 条 · 超期 ≥3 天 <b>${o3N}</b> 项${planT ? ` · 本周赋能完成 <b>${planD}/${planT}</b> 项${planP ? ` · 待评估 <b>${planP}</b> 条` : ""}` : ""}</div>
   ${needRows.map(r => `<div style="border:1px solid #EAD9BC;background:#FBF1E1;border-radius:10px;padding:11px 13px;margin-top:9px">
     <div style="font-size:14px;font-weight:700;color:#17558F">${appLink("#tab=plan", r.u.name)}</div>
     ${r.escalated.length ? `<div style="margin-top:4px;font-size:12.8px;color:#8C2B1F">已升级协助 ${r.escalated.length} 条（最久已等 ${r.escalated[0].wh} 小时，直属导师未回复）：${r.escalated.slice(0, 2).map(e => appLink("#tab=assist&issue=" + e.x.id, String(e.x.text || "").replace(/^【[^】]*】/, "").slice(0, 26))).join("；")}</div>` : ""}
     ${r.over3.length ? `<div style="margin-top:3px;font-size:12.8px;color:#7A4C12">超期 ≥3 天任务 ${r.over3.length} 项${r.over3[0] ? `（最久 ${r.over3[0].over} 天）` : ""}</div>` : ""}
   </div>`).join("") || '<div style="color:#3C6B1A;font-size:12.8px">今天没有需要主管介入的事项，按计划推进即可。</div>'}
   <div style="margin-top:9px;font-size:12.6px;color:#5C6772">每人概览：${rows.map(r => `${appLink("#tab=plan", r.u.name)} 未闭环 ${r.openN} / 今日闭环 ${r.closed24N}${r.mrv ? ` / 复盘 ${r.mrv.required ? `${r.mrv.selfDone ? "自评✓" : "自评待"}·${r.mrv.mentorDone ? "导师✓" : "导师待"}·${r.mrv.leadDone ? "主管✓" : "主管待"}` : "不强制"}` : ""}`).join("　·　") || "暂无新人账号"}</div>
   ${rows.filter(r => r.mrv && r.mrv.required && !r.mrv.leadDone).length ? `<div style="margin-top:6px;font-size:12.6px;color:#8C2B1F">你需要写的主管复盘：${rows.filter(r => r.mrv && r.mrv.required && !r.mrv.leadDone).map(r => appLink("#tab=review&rv=" + r.mrv.m, r.u.name + " " + r.mrv.label)).join("、")}</div>` : ""}
   <p style="margin-top:10px;color:#5C6772;font-size:12px">口径：未闭环 = 任务/项目未验收通过；已升级协助 = 直属导师超过 ${ESCALATE_H} 小时未回复、按规则移交主管的协助。每月与每周趋势见周报。生成时间：${bjTime(now)}。</p>`;
    return { html: leadHtml, red: needRows.length, rows };
  }
  const shown = rows;
  const passN = 0;
  const html = `<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#0B3A63">${theDay} 新人每日进展${o.lead ? "（团队汇总）" : ""}</p>
   <div style="font-size:13px;color:#2C3E50">${o.lead ? "只列需要你介入的新人；其余按计划推进。" : "按每位新人列三件事：今天做了什么、还有多少没闭环、近 24 小时闭环用了几天的时长。"}</div>
   <div style="font-size:12.5px;color:#7C8896;margin:5px 0 2px">合计：未闭环 <b>${sum(r => r.openN)}</b> 项 · 今日闭环 <b>${totalClosed}</b> 项 · 需要你动作 <b>${sum(r => r.need)}</b> 项${o.lead && passN ? ` · 其余 <b>${passN}</b> 人按计划推进` : ""}</div>
   ${shown.map(r => `<div style="border:1px solid #E3E8EE;border-radius:10px;padding:11px 13px;margin-top:9px">
     <div style="font-size:14px;font-weight:700;color:#17558F">${appLink("#tab=plan", r.u.name)}</div>
     <div style="margin-top:4px;font-size:12.8px;color:#2C3E50">${h(r.today)}</div>
     <div style="margin-top:3px;font-size:12.8px;color:${r.openN ? "#8C2B1F" : "#274A0F"}">未闭环：${r.openN ? `${r.openN} 项${r.openBits.length ? "（" + r.openBits.join("，") + "）" : ""}` : "无"}${r.closed24N ? `　·　近 24 小时闭环 ${r.closed24N} 项${r.avgDays != null ? `（平均 ${Math.round(r.avgDays * 10) / 10} 天）` : ""}` : ""}</div>
     ${r.watch.length ? `<div style="margin-top:3px;font-size:12.6px;color:#5C6772">先看：${r.watch.map(w => `${appLink(w.href, w.label)}（${h(w.note)}）`).join("；")}</div>` : ""}
     ${r.planN ? `<div style="margin-top:3px;font-size:12.6px;color:${r.planPending ? "#7A4C12" : "#5C6772"}">本周赋能：${r.planDone}/${r.planN} 项${r.planPending ? ` · ${r.planPending} 条待你评估` : ""}</div>` : ""}
     ${r.mrv ? `<div style="margin-top:3px;font-size:12.6px;color:${r.mrv.required && !r.mrv.mentorDone ? "#8C2B1F" : "#7A4C12"}">月度复盘（${h(r.mrv.label)}）：${h(reviewStatusText(r.mrv))}</div>` : ""}
     <div style="margin-top:3px;font-size:12.6px;color:#7A4C12">需要你：${r.mrv && r.mrv.required && !r.mrv.mentorDone ? `${appLink("#tab=review&rv=" + r.mrv.m, "写 " + r.u.name + " 的导师复盘")}　` : ""}${r.reviewN ? `${appLink("#tab=plan", "待验收 " + r.reviewN + " 项")}　` : ""}${r.answerN ? `${appLink("#tab=assist", "待答复 " + r.answerN + " 条")}　` : ""}${r.waitN ? `${appLink("#tab=assist", "等新人补充 " + r.waitN + " 条")}（已在本人待办，不占你的）` : ""}${!(r.mrv && r.mrv.required && !r.mrv.mentorDone) && !r.need && !r.waitN ? "暂无" : ""}</div>
   </div>`).join("") || `<div style="color:#3C6B1A;font-size:12.8px">${o.lead ? "今天没有需要介入的新人，按计划推进即可。" : "暂无新人账号"}</div>`}
   <p style="margin-top:10px;color:#5C6772;font-size:12px">口径：按北京时间自然日；未闭环 = 任务/项目未验收通过；闭环时长 = 从创建到验收通过的天数。等新人补充的协助不占你的待办；超过 8 小时仍未回复才升级主管。生成时间：${bjTime(now)}。</p>`;
  return { html, red: rows.filter(r => r.openN && r.openBits.length).length, rows };
}

/* ---------- 导师/主管日报 ---------- */
function buildDailyReport(day, opts) {
  const o = opts || {};
  const today = day || bjKey(Date.now());
  const S = snapshot();
  const allNewbies = (USERS.users || []).filter(u => u.role === "newbie" && u.active);
  const newbies = o.newbieIds ? allNewbies.filter(u => o.newbieIds.indexOf(u.id) >= 0) : allNewbies;
  const rows = newbies.map(u => {
    const s = userStats(u, [today], S);
    const risk = riskOf(u, S, s, today);
    const rec = recognitionAll().byWho[u.id] || null;
    const steps = nextStepsFor(u, S, s, today);
    const allTasks = tasksOf(u, S);
    const closed = allTasks.filter(v => (v.st || 0) === 2 && bjKey(v.cfmAt || v.updatedAt) === today);
    const closedIds = new Set(closed.map(v => v.id));
    const logs = [];
    allTasks.forEach(v => { if (closedIds.has(v.id)) return;
      (v.log || []).filter(y => !y.del && bjKey(y.at) === today && !/退回/.test(y.text || ""))
        .forEach(y => logs.push(`${v.car} · ${v.text}：${y.text}`)); });
    const newCars = S.carriers.filter(c => c.who === u.id && bjKey(c.createdAt) === today);
    const touchedCars = S.carriers.filter(c => c.who === u.id && bjKey(c.updatedAt) === today && bjKey(c.createdAt) !== today);
    const submitted = allTasks.filter(v => v.cfm === 3 && bjKey(v.updatedAt) === today);
    const nodeNames = [...new Set(s.newRecs.filter(x => x.nodeId).map(x => x.module || x.line || x.nodeId))];
    const todayIssues = (S.issues || []).filter(x => x.who === u.id && bjKey(x.createdAt) === today);
    const drillsToday = (S.drills || []).filter(x => x.who === u.id && bjKey(x.createdAt) === today).length;
    const mrv = monthlyReviewFor(u.id);
    const open = allTasks.filter(taskOpen);
    const blocked = open.filter(v => v.blocked);
    const returned = open.filter(v => v.cfm === 2);
    const mlines = latestEvalRecent(u, "daily", 7).split(/\n+/).map(x => x.replace(/^\s*\d+[.、)]\s*/, "").trim()).filter(Boolean);
    const aiLines = mlines.length ? [] : aiEvalLines(u);
    /* 今日一句话：与新人日报同口径 */
    const bits = [];
    if (closed.length) bits.push(`闭环 ${closed.length} 项（${closed.map(v => v.text).slice(0, 2).join("、")}）`);
    if (nodeNames.length) bits.push(`通关 ${nodeNames.length} 个节点`);
    if (s.quizTotal > 0) bits.push(`小测 ${s.quizCorrect}/${s.quizTotal}（${s.quizAcc}%）`);
    if (logs.length) bits.push(`更新 ${logs.length} 条任务进展`);
    if (submitted.length) bits.push(`提交验收 ${submitted.length} 项`);
    if (newCars.length) bits.push(`新登记客户 ${newCars.length} 个（${newCars.slice(0, 2).map(c => c.name).join("、")}${newCars.length > 2 ? " 等" : ""}）`);
    else if (touchedCars.length) bits.push(`跟进客户 ${touchedCars.length} 个（${touchedCars.map(c => c.name).slice(0, 2).join("、")}）`);
    if (returned.length) bits.push(`有 ${returned.length} 项被退回待改`);
    const oneLine = bits.length ? "今天" + bits.join("、") + "。"
      : (s.activeAt ? "今天有登录/浏览动作，但没有产生可记录的推进。" : "今天还没有任何动作。");
    return { u, s, risk, rec, steps, logs, closed, newCars, touchedCars, submitted, nodeNames, todayIssues, drillsToday, mrv, blocked, returned, mlines, aiLines, oneLine };
  });
  const reds = rows.filter(x => x.risk.level === "red");
  const yels = rows.filter(x => x.risk.level === "yellow");
  const head = reds.length
    ? `今天有 <b>${reds.length}</b> 人需要你介入（${reds.map(x => h(x.u.name)).join("、")}）${yels.length ? `，另有 ${yels.length} 人需关注` : ""}。`
    : yels.length
      ? `今天无人需要紧急介入，<b>${yels.length}</b> 人需关注（${yels.map(x => h(x.u.name)).join("、")}）。`
      : "今天全部正常，无需额外介入。";

  /* 今天必须处理的事：验收积压 > 超期 > 无动作 > 未答复问题 */
  const todo = [];
  rows.forEach(x => {
    x.risk.reviews.forEach(v => todo.push({ p: 0, w: waitDays(v.updatedAt), who: x.u.name,
      what: `验收「${v.text}」`, act: "今天给出结论：通过或退回，并写清原因", due: "今天" }));
    x.risk.overdue.filter(v => taskOverDays(v, today) >= 3).forEach(v => todo.push({ p: 1, w: taskOverDays(v, today), who: x.u.name,
      what: `「${v.text}」已超期 ${taskOverDays(v, today)} 天`, act: "约 10 分钟确认卡点，重排截止日", due: "今天" }));
    if (x.risk.idle >= 3) todo.push({ p: 1, w: x.risk.idle, who: x.u.name,
      what: `连续 ${x.risk.idle} 个工作日无动作`, act: "主动联系确认是否遇到困难", due: "今天" });
  });
  const slowIssues = (S.issues || []).filter(x => issueOpen(x) && newbies.some(u => u.id === x.who) && waitDays(x.createdAt) >= 2);
  slowIssues.slice(0, 2).forEach(x => todo.push({ p: 1, w: waitDays(x.createdAt), who: nameOf(x.who),
    what: `问题「${String(x.text || "").slice(0, 24)}」未答复`, act: "今天回复并给出方向", due: "今天" }));
  const topTodo = todo.sort((a, b) => a.p - b.p || b.w - a.w).slice(0, 3);
  /* 今日变化：只讲「新增 / 已处理 / 仍在队列」，不再把同一批事每天重复一遍 */
  const attNow = attentionPayload(null);
  const resolvedToday = S.carriers.reduce((n, c) => n + (c.actions || []).filter(v => !v.del && (v.st || 0) === 2 && bjKey(v.cfmAt) === today).length, 0)
    + (S.issues || []).filter(x => ((Number(x.status)||0) === ISSUE_ST.CLOSED) && bjKey(x.updatedAt) === today).length;
  const changeLine = `今日新增 <b>${attNow.counts.newToday}</b> 项 · 今日已处理 <b>${resolvedToday}</b> 项 · 仍在队列 <b>${attNow.counts.total}</b> 项`;

  const cardHtml = rows.map(x => {
    const r2 = (k, v) => `<tr><td style="padding:4px 8px;color:#5C6772;white-space:nowrap;vertical-align:top;font-size:12.5px">${k}</td><td style="padding:4px 8px;font-size:12.5px">${v}</td></tr>`;
    const progress = `<table style="border-collapse:collapse;width:100%;margin-top:4px">
      ${r2("通关节点", x.nodeNames.length ? `${x.nodeNames.slice(0, 6).map(h).join("、")}${x.nodeNames.length > 6 ? ` 等 ${x.nodeNames.length} 个` : ""}` : "今日无通关节点")}
      ${r2("小测得分", x.s.quizTotal > 0 ? `${x.s.quizCorrect}/${x.s.quizTotal}（${x.s.quizAcc}%）` : "今日无小测")}
      ${r2("任务/项目进展", x.logs.length ? `${x.logs.slice(0, 5).map(h).join("<br>")}${x.logs.length > 5 ? `<br>…等 ${x.logs.length} 条` : ""}` : "今日没有更新任务进展")}
      ${r2("提交验收", x.submitted.length ? x.submitted.map(v => h(v.text)).join("、") : "今日无提交验收")}
      ${r2("客户档案", x.newCars.length ? `新建 ${x.newCars.length} 个：${x.newCars.slice(0, 6).map(c => h(c.name)).join("、")}${x.newCars.length > 6 ? " 等" : ""}${x.touchedCars.length ? `<br>跟进 ${x.touchedCars.length} 个：${x.touchedCars.slice(0, 6).map(c => h(c.name)).join("、")}` : ""}` : (x.touchedCars.length ? `跟进 ${x.touchedCars.length} 个：${x.touchedCars.slice(0, 6).map(c => h(c.name)).join("、")}` : "今日无客户档案变更"))}
      ${r2("问题 / 求助", x.todayIssues.length ? `新增 ${x.todayIssues.length} 条：${x.todayIssues.slice(0, 2).map(q => h(String(q.text || "").slice(0, 28))).join("；")}` : "今日无新问题")}
      ${r2("演练/自查/沉淀", `演练今日 ${x.drillsToday} 次（近 14 天 ${x.s.dr14} 次）· 自查 ${x.s.revealsIn} 条 · 沉淀 ${x.s.depositsIn} 篇`)}
      ${r2("月度复盘", x.mrv ? `${h(x.mrv.label)} · ${h(reviewStatusText(x.mrv))}` : "暂无")}
    </table>`;
    const blockBits = [];
    x.blocked.forEach(v => {
      const over = taskOverDays(v, today);
      blockBits.push(`${v.text}：${v.blocked}${over ? `（超期 ${over} 天）` : ""}`);
    });
    x.returned.forEach(v => {
      const reason = (v.log || []).filter(y => /退回/.test(y.text || "")).slice(-1).map(y => y.text)[0];
      blockBits.push(`${v.text} 被退回：${reason || "待按导师意见修改"}`);
    });
    const risks = x.risk.red.concat(x.risk.yellow)
      .filter(t => !x.blocked.concat(x.returned).some(v => String(t).indexOf(v.text) >= 0));
    const riskLine = blockBits.concat(risks);
    return `<div style="border:1px solid #E3E8EE;border-radius:10px;padding:12px 14px;margin-top:10px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div style="font-size:14.5px;font-weight:700;color:#17558F">${h(x.u.name)} ${lightTag(x.risk.level)}</div>
        <div style="font-size:12px;color:#7C8896">今日动作：${x.s.activityAt ? bjHm(x.s.activityAt) + " · " + h(x.s.lastKind || "") : (x.s.loginAt ? "仅登录" : "无")}</div>
      </div>
      <div style="margin-top:5px;font-size:12.9px;color:#2C3E50">${x.oneLine}</div>
      ${progress}
      ${x.rec && (x.rec.todayH.length || x.rec.highlights.length)
        ? `<div style="margin-top:5px;font-size:12.6px;color:#274A0F"><b>值得肯定：</b>${(x.rec.todayH.length ? x.rec.todayH : x.rec.highlights.map(y => y.text)).slice(0, 3).map(h).join("；")}</div>`
        : ""}
      <div style="margin-top:5px;font-size:12.6px;color:#8C2B1F"><b>卡点与风险：</b>${riskLine.length ? riskLine.slice(0, 4).map(h).join("；") : '<span style="color:#3C6B1A">今日无明显卡点</span>'}</div>
      <div style="margin-top:4px;font-size:12.6px;color:#1A5276"><b>建议下一步：</b>${x.steps.map(h).join("；")}</div>
      <div style="margin-top:4px;font-size:12.6px;color:#7A4C12"><b>${x.aiLines.length ? "AI 主管观察（导师暂未点评）" : "导师要求"}：</b>${x.mlines.length ? x.mlines.slice(0, 3).map(h).join("；")
        : x.aiLines.length ? x.aiLines.slice(0, 3).map(h).join("；")
        : '<span style="color:#7C8896">未填写，建议今天给一句明确要求</span>'}</div>
    </div>`;
  }).join("");

  const reviewRows = [];
  rows.forEach(x => x.risk.reviews.forEach(v => reviewRows.push({ who: x.u.name, v })));
  const reviewHtml = reviewRows.length
    ? `<table style="border-collapse:collapse;width:100%;font-size:12.5px;margin-top:6px"><tr style="background:#EDF4FA;text-align:left"><th style="padding:6px 8px">新人</th><th style="padding:6px 8px">任务/项目</th><th style="padding:6px 8px">已等待</th><th style="padding:6px 8px">你要做的</th></tr>${reviewRows.map(r => `<tr><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE">${h(r.who)}</td><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE">${h(r.v.text)}</td><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE;color:${waitDays(r.v.updatedAt) >= 3 ? "#B03A2E" : "#A9691B"}">${waitDays(r.v.updatedAt)} 天</td><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE">确认是否达标；不达标请退回并写原因</td></tr>`).join("")}</table>`
    : "";
  const issueHtml = slowIssues.length
    ? ul(slowIssues.slice(0, 5).map(x => `${h(nameOf(x.who))}：${h(String(x.text || "").slice(0, 50))}（已等 ${waitDays(x.createdAt)} 天）`), "#8C2B1F")
    : "";
  const closedAll = [];
  rows.forEach(x => x.closed.forEach(v => closedAll.push({ who: x.u.name, car: v.car, text: v.text })));
  const closedHtml = closedAll.length
    ? `<table style="border-collapse:collapse;width:100%;font-size:12.5px;margin-top:6px"><tr style="background:#F5FFF0;text-align:left"><th style="padding:6px 8px">新人</th><th style="padding:6px 8px">客户</th><th style="padding:6px 8px">闭环的任务/项目</th></tr>${closedAll.map(c => `<tr><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE">${h(c.who)}</td><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE">${h(c.car)}</td><td style="padding:6px 8px;border-bottom:1px solid #E3E8EE">${h(c.text)}</td></tr>`).join("")}</table>`
    : `<div style="font-size:12.5px;color:#7C8896;margin-top:4px">今日无闭环。</div>`;

  const html = `<p style="margin:0 0 10px;font-size:15px;font-weight:700;color:#0B3A63">${today} 导师 / 主管日报</p>
     <div style="font-size:13.2px;color:#2C3E50">${head}${reviewRows.length ? ` 另有 <b>${reviewRows.length}</b> 项待你验收。` : ""}</div>
     <div style="font-size:12.4px;color:#7C8896;margin-top:4px">${changeLine}</div>
     ${topTodo.length ? mailBox("今天必须处理的 " + topTodo.length + " 件事", `<table style="border-collapse:collapse;width:100%;font-size:12.6px;margin-top:6px"><tr style="text-align:left"><th style="padding:5px 6px">谁</th><th style="padding:5px 6px">什么事</th><th style="padding:5px 6px">建议动作</th><th style="padding:5px 6px">时限</th></tr>${topTodo.map(t => `<tr><td style="padding:5px 6px;border-bottom:1px solid #E3E8EE;white-space:nowrap">${h(t.who)}</td><td style="padding:5px 6px;border-bottom:1px solid #E3E8EE">${h(t.what)}</td><td style="padding:5px 6px;border-bottom:1px solid #E3E8EE">${h(t.act)}</td><td style="padding:5px 6px;border-bottom:1px solid #E3E8EE;white-space:nowrap">${t.due}</td></tr>`).join("")}</table>`, "yellow") : mailBox("今天必须处理的事", `<div style="font-size:12.5px;color:#3C6B1A">暂无，保持关注即可。</div>`, "green")}
     ${mailBox("每位新人今天的情况", cardHtml || `<div style="font-size:12.5px;color:#7C8896">暂无新人账号</div>`, reds.length ? "red" : (yels.length ? "yellow" : "green"))}
     ${reviewHtml ? mailBox("待验收清单（你确认后才闭环）", reviewHtml, "yellow") : ""}
     ${issueHtml ? mailBox("等你答复的问题", issueHtml, "red") : ""}
     ${mailBox("今日闭环", closedHtml, closedAll.length ? "green" : "yellow")}
     <p style="margin-top:12px;color:#5C6772;font-size:12px">口径：全部按北京时间自然日，数据取自工作台实时记录（打卡/小测/任务/进展/客户档案/问题/演练）。红灯=任务超期≥3天、待验收≥3天、连续≥3个工作日无动作、问题≥2天未答复、客户跟进过期且3天无新进展；黄灯=任务停滞>5天、小测<70%、近14天无演练、待验收1–2项、档案下无任务、连续2个工作日无动作。生成时间：${bjTime(Date.now())}。</p>`;
  return { today, rows, html };
}

/* 周报周期：
   · 周五（周报日）发送 → 统计「本周一 ~ 今天」，当天 18:00 之后就是完整工作周；
   · 其余日期（补发 / 手动发送）→ 统计上一个自然周（周一 ~ 周日），口径固定不跳变。 */
function weekRangeFor(day) {
  const d = new Date(day + "T00:00:00Z");
  const dow = d.getUTCDay();
  const sinceMon = (dow + 6) % 7;
  const thisMon = dayAdd(day, -sinceMon);
  if (dow === WEEKLY_WEEKDAY) {
    const days = [];
    for (let i = 0; i <= sinceMon; i++) days.push(dayAdd(thisMon, i));
    return { start: thisMon, end: day, days, current: true };
  }
  const end = dayAdd(thisMon, -1);
  const days = [];
  for (let i = 6; i >= 0; i--) days.push(dayAdd(end, -i));
  return { start: days[0], end, days, current: false };
}
/* 周报用的赋能进度：与本周区间有交集的计划（含跨周计划），口径与站内卡片、日报一致。
   只统计本人、未归档；计划无日期也算进行中；旧数据缺 items/status 时按空与 0 处理。 */
function weeklyEnableStats(who, S, range) {
  const list = ((((S.D || {}).enable || {}).list) || []).filter(x => x && !x.del && x.who === who)
    .filter(x => {
      const st = String(x.startAt || "").slice(0, 10), en = String(x.endAt || "").slice(0, 10);
      return (!st || st <= range.end) && (!en || en >= range.start);
    });
  const items = x => (x.items || []).filter(i => i && !i.del);
  const total = list.reduce((n, x) => n + items(x).length, 0);
  const done = list.reduce((n, x) => n + items(x).filter(i => i.done).length, 0);
  /* status=2 为导师已评估；全部完成但未评估的才计入待办，避免重复提醒 */
  const pending = list.filter(x => {
    const its = items(x);
    return its.length && its.every(i => i.done) && (Number(x.status) || 0) !== 2;
  }).length;
  return { list, total, done, pending };
}
function buildWeeklyReport(day, opts) {
  const o = opts || {};
  const range = weekRangeFor(day || bjKey(Date.now()));
  const rl = range.current ? "本周" : "上周";
  const S = snapshot();
  const allNewbies = (USERS.users || []).filter(u => u.role === "newbie" && u.active);
  const newbies = o.newbieIds ? allNewbies.filter(u => o.newbieIds.indexOf(u.id) >= 0) : allNewbies;
  /* 与上周「同期」对比：本周（周一至发送日）对应上周同样的工作日，避免周末拉低均值 */
  const prevDays = [];
  if (range.current) { for (let i = 7; i >= 3; i--) prevDays.push(dayAdd(range.start, -i)); }
  else { for (let i = 7; i >= 1; i--) prevDays.push(dayAdd(range.start, -i)); }
  const rows = newbies.map(u => {
    const s = userStats(u, range.days, S);
    const p = userStats(u, prevDays, S);
    const risk = riskOf(u, S, s, range.end);
    const acts = tasksOf(u, S);
    const doneIn = acts.filter(v => (v.st || 0) === 2 && range.days.indexOf(bjKey(v.cfmAt || v.updatedAt)) >= 0);
    const steps = nextStepsFor(u, S, s, range.end);
    const en = weeklyEnableStats(u.id, S, range);
    const mrv = monthlyReviewFor(u.id);
    return { u, s, p, risk, doneIn, steps, en, mrv };
  });
  const reds = rows.filter(x => x.risk.level === "red");
  const yels = rows.filter(x => x.risk.level === "yellow");
  const totalDone = rows.reduce((n, x) => n + x.doneIn.length, 0);
  const enTotal = rows.reduce((n, x) => n + x.en.total, 0);
  const enDone = rows.reduce((n, x) => n + x.en.done, 0);
  const enPend = rows.reduce((n, x) => n + x.en.pending, 0);
  const enBit = enTotal ? `；本周赋能完成 <b>${enDone}/${enTotal}</b> 项${enPend ? `（${enPend} 条待评估）` : ""}` : "";
  const head = reds.length
    ? `${rl}有 <b>${reds.length}</b> 人需要介入（${reds.map(x => h(x.u.name)).join("、")}）${yels.length ? `，${yels.length} 人需关注` : ""}；共闭环 <b>${totalDone}</b> 项任务/项目${enBit}。`
    : yels.length
      ? `${rl}无人需要紧急介入，<b>${yels.length}</b> 人需关注（${yels.map(x => h(x.u.name)).join("、")}）；共闭环 <b>${totalDone}</b> 项${enBit}。`
      : `${rl}整体正常，共闭环 <b>${totalDone}</b> 项任务/项目${enBit}。`;

  const arrow = (a, b) => {
    if (a == null || b == null) return "";
    if (a === b) return `<span style="color:#7C8896">持平</span>`;
    return a > b ? `<span style="color:#3C6B1A">↑ ${a - b}</span>` : `<span style="color:#B03A2E">↓ ${b - a}</span>`;
  };
  const personBlocks = rows.map(x => {
    const ach = [];
    x.doneIn.forEach(v => ach.push(`闭环：${v.car} · ${v.text}`));
    if (x.s.nodesNew) ach.push(`通关 ${x.s.nodesNew} 个节点（累计 ${x.s.nodesDone}）`);
    if (x.s.quizTotal > 0) ach.push(`小测 ${x.s.quizCorrect}/${x.s.quizTotal}（${x.s.quizAcc}%）`);
    if (x.s.carsIn) ach.push(`客户档案有动作 ${x.s.carsIn} 个`);
    if (x.s.opsNew) ach.push(`新提问题/诉求 ${x.s.opsNew} 条`);
    if (x.s.dr14) ach.push(`演练 ${x.s.dr14} 次${x.s.avg != null ? `（均分 ${x.s.avg}）` : ""}`);
    const mentorAct = [];
    if (x.risk.reviews.length) mentorAct.push(`本周完成 ${x.risk.reviews.length} 项验收并给具体意见`);
    if (x.risk.idle >= 2) mentorAct.push("安排一次 1:1，确认卡点与资源");
    if (x.s.quizAcc != null && x.s.quizAcc < 70) mentorAct.push("指定复习节点并抽查一遍");
    if (x.s.dr14 === 0 && x.s.joinsDays >= 14) mentorAct.push("安排一次演练并当场点评");
    if (S.carriers.some(c => c.who === x.u.id && !(c.actions || []).filter(v => !v.del).length)) mentorAct.push("带他把「有档案无任务」的客户拆出下一步");
    if (!mentorAct.length) mentorAct.push("保持每周一次复盘，确认下周重点");
    return `<div style="border:1px solid #E3E8EE;border-radius:10px;padding:12px 14px;margin-top:10px">
      <div style="font-size:14.5px;font-weight:700;color:#17558F">${appLink("#tab=plan", x.u.name)} ${lightTag(x.risk.level)}</div>
      <div style="margin-top:6px;font-size:12.8px;color:#2C3E50"><b>${rl}成果：</b>${ach.length ? ach.slice(0, 4).map(h).join("；") : "无闭环，学习/业务动作较少"}</div>
      <div style="margin-top:4px;font-size:12.5px;color:#5C6772"><b>与上周对比：</b>活跃天数 ${x.s.activeDays} 天 ${arrow(x.s.activeDays, x.p.activeDays)}　·　通关 ${x.s.nodesNew} 个 ${arrow(x.s.nodesNew, x.p.nodesNew)}　·　小测 ${x.s.quizAcc != null ? x.s.quizAcc + "%" : "—"} ${arrow(x.s.quizAcc, x.p.quizAcc)}　·　闭环 ${x.doneIn.length} 项</div>
      ${x.en.total ? `<div style="margin-top:4px;font-size:12.8px;color:${x.en.pending ? "#7A4C12" : "#1A5276"}"><b>本周赋能：</b>${x.en.done}/${x.en.total} 项${x.en.pending ? ` · ${x.en.pending} 条已完成待你评估` : ""}${x.en.list.length ? `（${x.en.list.slice(0, 2).map(p => h(p.title || "未命名")).join("、")}${x.en.list.length > 2 ? " 等" : ""}）` : ""}</div>` : ""}
      ${x.mrv ? `<div style="margin-top:4px;font-size:12.8px;color:${x.mrv.required && (!x.mrv.selfDone || !x.mrv.mentorDone || !x.mrv.leadDone) ? "#8C2B1F" : "#7A4C12"}"><b>月度复盘（${h(x.mrv.label)}）：</b>${h(reviewStatusText(x.mrv))}</div>` : ""}
      ${(x.risk.red.concat(x.risk.yellow)).length ? `<div style="margin-top:4px;font-size:12.8px;color:#8C2B1F"><b>风险：</b>${x.risk.red.concat(x.risk.yellow).slice(0, 3).map(h).join("；")}</div>` : ""}
      <div style="margin-top:4px;font-size:12.8px;color:#1A5276"><b>下周重点：</b>${x.steps.map(h).join("；")}</div>
      <div style="margin-top:4px;font-size:12.8px;color:#7A4C12"><b>建议我做什么：</b>${mentorAct.slice(0, 2).map(h).join("；")}</div>
    </div>`;
  }).join("");

  /* 团队共性：高频错题、演练、档案质量、问题闭环率 */
  const wrongCount = {};
  newbies.forEach(u => {
    firstQuizPerNode(S.checkins.filter(x => x.who === u.id), S.quiz.filter(x => x.who === u.id))
      .forEach(x => (x.wrong || []).forEach(w => { wrongCount[w] = (wrongCount[w] || 0) + 1; }));
  });
  const topWrong = Object.entries(wrongCount).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const noTask = [], noNext = [];
  S.carriers.filter(c => newbies.some(u => u.id === c.who)).forEach(c => {
    if (!(c.actions || []).filter(v => !v.del).length) noTask.push(`${nameOf(c.who)}·${c.name}`);
    if (!carNext(c)) noNext.push(`${nameOf(c.who)}·${c.name}`);
  });
  const allIssues = (S.issues || []).filter(x => newbies.some(u => u.id === x.who));
  const closedIssues = allIssues.filter(x => ((Number(x.status)||0) === ISSUE_ST.CLOSED));
  const drillAvgs = rows.map(x => x.s.avg).filter(v => v != null);
  const teamBits = [];
  if (topWrong.length) teamBits.push(`高频错题：${topWrong.map(([q, n]) => `${h(String(q).slice(0, 28))}（${n} 次）`).join("、")}`);
  if (drillAvgs.length) teamBits.push(`演练均分：${Math.round(drillAvgs.reduce((a, b) => a + b, 0) / drillAvgs.length)} 分（${drillAvgs.length} 人有记录）`);
  if (noTask.length) teamBits.push(`有档案但无任务：${noTask.slice(0, 4).map(h).join("、")}${noTask.length > 4 ? ` 等 ${noTask.length} 个` : ""}`);
  if (noNext.length) teamBits.push(`未设下次跟进日：${noNext.slice(0, 4).map(h).join("、")}${noNext.length > 4 ? ` 等 ${noNext.length} 个` : ""}`);
  if (allIssues.length) teamBits.push(`问题闭环率：${closedIssues.length}/${allIssues.length}（${Math.round(closedIssues.length * 100 / allIssues.length)}%）`);

  const weekActions = [];
  if (reds.length) weekActions.push(`逐个过一遍红灯项（${reds.map(x => x.u.name).join("、")}），当场定责任人与截止日`);
  if (rows.some(x => x.risk.reviews.length)) weekActions.push("把待验收清零，验收意见写清「差什么、怎么改」");
  if (rows.some(x => x.en.pending)) weekActions.push("把已完成的赋能计划评估掉，写清掌握程度与下一步练法");
  if (rows.some(x => x.s.dr14 === 0)) weekActions.push("安排下周演练排期，至少每人 1 次");
  const rvRows = rows.filter(x => x.mrv && x.mrv.required);
  const rvSelf = rvRows.filter(x => !x.mrv.selfDone).length;
  const rvMentor = rvRows.filter(x => !x.mrv.mentorDone).length;
  const rvLead = rvRows.filter(x => !x.mrv.leadDone).length;
  if (rvSelf || rvMentor || rvLead) weekActions.push(`月度复盘：新人自评待写 ${rvSelf} 人 · 导师复盘待写 ${rvMentor} 人 · 主管复盘待写 ${rvLead} 人`);
  if (noTask.length || noNext.length) weekActions.push("带着新人把「有档案无任务」「无下次跟进」的客户补齐下一步");
  if (!weekActions.length) weekActions.push("保持每周复盘节奏，提前锁定下周 3 件事");

  const decisions = [];
  if (rows.every(x => x.doneIn.length === 0)) decisions.push("本周无人闭环，需确认客户机会是否足够、任务是否拆得过大");
  if (rows.some(x => x.s.joinsDays > 30 && x.s.cars === 0)) decisions.push("有人入职超 30 天仍无客户档案，需确认分工");
  if (reds.length >= 2) decisions.push("多人同时红灯，建议安排一次集中复盘");

  const html = `<p style="margin:0 0 10px;font-size:15px;font-weight:700;color:#0B3A63">${range.start} ～ ${range.end} 导师 / 主管周报</p>
     <div style="font-size:13.2px;color:#2C3E50">${head}</div>
     ${mailBox("每人本周情况", personBlocks || `<div style="font-size:12.5px;color:#7C8896">暂无新人账号</div>`, reds.length ? "red" : (yels.length ? "yellow" : "green"))}
     ${teamBits.length ? mailBox("团队共性问题", ul(teamBits), "yellow") : ""}
     ${mailBox("下周带教动作（建议 3 条）", `<ol style="margin:5px 0 0 18px;padding:0;font-size:12.8px;color:#1A5276">${weekActions.slice(0, 3).map(t => `<li>${h(t)}</li>`).join("")}</ol>`, "green")}
     ${decisions.length ? mailBox("需要主管决策", ul(decisions, "#8C2B1F"), "red") : ""}
     <p style="margin-top:12px;color:#5C6772;font-size:12px">口径：${range.start} 至 ${range.end}（北京时间自然日），与上周同期对比；闭环=导师确认验收通过的任务/项目；演练取近 14 天记录；全部来自工作台实时数据。生成时间：${bjTime(Date.now())}。</p>`;
  return { range, rows, html };
}

/* ---------- 新人周报（发给本人，所有板块固定展示） ---------- */
function buildNewbieWeekly(u, day, S0) {
  const S = S0 || snapshot();
  const range = weekRangeFor(day || bjKey(Date.now()));
  const s = userStats(u, range.days, S);
  const prevDays = [];
  if (range.current) { for (let i = 7; i >= 3; i--) prevDays.push(dayAdd(range.start, -i)); }
  else { for (let i = 7; i >= 1; i--) prevDays.push(dayAdd(range.start, -i)); }
  const p = userStats(u, prevDays, S);
  const acts = tasksOf(u, S);
  const inRange = t => range.days.indexOf(bjKey(t)) >= 0;
  const doneIn = acts.filter(v => (v.st || 0) === 2 && inRange(v.cfmAt || v.updatedAt));
  const prevDone = acts.filter(v => (v.st || 0) === 2 && prevDays.indexOf(bjKey(v.cfmAt || v.updatedAt)) >= 0);
  const returned = acts.filter(v => taskOpen(v) && v.cfm === 2);
  const blocked = acts.filter(v => taskOpen(v) && v.blocked);
  const mlines = latestEvalRecent(u, "weekly", 7).split(/\n+/).map(x => x.replace(/^\s*\d+[.、)]\s*/, "").trim()).filter(Boolean);
  const aiLines = mlines.length ? [] : aiEvalLines(u);
  const recW = recognitionAll().byWho[u.id] || null;
  const steps = nextStepsFor(u, S, s, range.end);
  const stepTitle = "下周 3 件事（系统建议）";

  const newCars = S.carriers.filter(c => c.who === u.id && inRange(c.createdAt));
  const touchedCars = S.carriers.filter(c => c.who === u.id && inRange(c.updatedAt) && !inRange(c.createdAt));
  const en = weeklyEnableStats(u.id, S, range);
  const mrv = monthlyReviewFor(u.id);
  if (mrv && mrv.required && !mrv.selfDone) steps.unshift(`完成 ${mrv.label} 复盘自评并保存（保存即生效，不用等导师/主管）`);
  const enLines = en.list.map(x => {
    const its = (x.items || []).filter(i => i && !i.del);
    const d = its.filter(i => i.done).length;
    const ty = (x.types || []).filter(Boolean).slice(0, 2).join(" / ") || x.type || "";
    const rv = (Number(x.status) || 0) === 2 && x.review && +x.review.rating
      ? ` · 导师评估 ${"★".repeat(Math.max(0, Math.min(5, +x.review.rating)))}` : "";
    return `${h(String(x.title || "未命名").slice(0, 30))}${ty ? `（${h(String(ty).slice(0, 16))}）` : ""} · ${d}/${its.length} 项${rv}`;
  });
  const logsIn = [];
  acts.forEach(v => (v.log || []).filter(y => !y.del && y.by === u.id && inRange(y.at))
    .forEach(y => logsIn.push(`${v.car} · ${v.text}：${y.text}`)));

  const ach = [];
  doneIn.forEach(v => ach.push(`闭环：${v.car} · ${v.text}`));
  if (newCars.length) ach.push(`新登记客户 ${newCars.length} 个：${newCars.slice(0, 6).map(c => c.name).join("、")}${newCars.length > 6 ? " 等" : ""}`);
  if (touchedCars.length) ach.push(`跟进客户 ${touchedCars.length} 个：${touchedCars.slice(0, 6).map(c => c.name).join("、")}${touchedCars.length > 6 ? " 等" : ""}`);
  if (logsIn.length) ach.push(`更新任务进展 ${logsIn.length} 条`);
  if (s.nodesNew) ach.push(`通关 ${s.nodesNew} 个节点（累计 ${s.nodesDone}）`);
  if (s.quizTotal > 0) ach.push(`小测 ${s.quizCorrect}/${s.quizTotal}（${s.quizAcc}%）`);
  if (s.dr14) ach.push(`演练 ${s.dr14} 次${s.avg != null ? `（均分 ${s.avg}）` : ""}`);
  if (s.opsNew) ach.push(`提出 / 跟进问题 ${s.opsNew} 条`);
  if (s.hs) ach.push(`帮同伴支招 ${s.hs} 分（${s.hn} 条）`);
  if (s.depositsIn) ach.push(`知识沉淀 ${s.depositsIn} 篇`);
  if (s.revealsIn) ach.push(`自查 ${s.revealsIn} 条`);

  const cmp = [
    `<tr><td style="padding:5px 8px;color:#5C6772">活跃天数</td><td style="padding:5px 8px">${s.activeDays} 天</td><td style="padding:5px 8px;color:#7C8896">${p.activeDays} 天</td></tr>`,
    `<tr><td style="padding:5px 8px;color:#5C6772">通关节点</td><td style="padding:5px 8px">${s.nodesNew} 个</td><td style="padding:5px 8px;color:#7C8896">${p.nodesNew} 个</td></tr>`,
    `<tr><td style="padding:5px 8px;color:#5C6772">小测正确率</td><td style="padding:5px 8px">${s.quizAcc != null ? s.quizAcc + "%" : "—"}</td><td style="padding:5px 8px;color:#7C8896">${p.quizAcc != null ? p.quizAcc + "%" : "—"}</td></tr>`,
    `<tr><td style="padding:5px 8px;color:#5C6772">闭环任务/项目</td><td style="padding:5px 8px">${doneIn.length} 项</td><td style="padding:5px 8px;color:#7C8896">${prevDone.length} 项</td></tr>`,
    `<tr><td style="padding:5px 8px;color:#5C6772">演练次数</td><td style="padding:5px 8px">${s.dr14} 次</td><td style="padding:5px 8px;color:#7C8896">${p.dr14} 次</td></tr>`
  ].join("");

  /* 本周卡点与应对：卡点 / 退回原因 / 停滞任务，并给出建议动作 */
  const blockItems = [];
  blocked.forEach(v => blockItems.push(`<b>${h(v.text)}</b>：${h(v.blocked)}　<span style="color:#5C6772">→ 建议：先把卡点写进「转求助」或找导师确认方向</span>`));
  returned.forEach(v => {
    const reason = (v.log || []).filter(y => /退回/.test(y.text || "")).slice(-1).map(y => y.text)[0];
    blockItems.push(`<b>${h(v.text)}</b> 被退回：${h(reason || "按导师意见补充后重新提交")}`);
  });
  acts.filter(v => taskOpen(v) && v.cfm !== 3 && waitDays(v.updatedAt) > 5)
    .slice(0, 2).forEach(v => blockItems.push(`<b>${h(v.text)}</b> 已停滞 ${waitDays(v.updatedAt)} 天，建议本周内更新进展或重排截止日`));
  const blockHtml = blockItems.length ? ul(blockItems, "#8C2B1F") : `<div style="font-size:12.5px;color:#3C6B1A">本周没有记录卡点或被退回的内容。</div>`;

  const oneLine = (doneIn.length || s.nodesNew || s.carsIn || s.quizTotal || en.total)
    ? `本周闭环 ${doneIn.length} 项、通关 ${s.nodesNew} 个节点、小测 ${s.quizAcc != null ? s.quizAcc + "%" : "—"}${newCars.length ? `、新登记客户 ${newCars.length} 个` : ""}${en.total ? `、赋能 ${en.done}/${en.total} 项` : ""}${returned.length ? `；${returned.length} 项被退回待改` : ""}。`
    : "本周记录较少，下周先从一个小目标开始。";

  return { range, html: `<div style="border:1px solid #E3E8EE;border-radius:10px;padding:14px 16px;margin-top:12px">
    <div style="font-size:15px;font-weight:700;color:#17558F">${h(u.name)} <span style="font-size:12px;color:#7C8896;font-weight:400">${range.start} ～ ${range.end} 周报</span></div>
    <div style="margin-top:6px;font-size:13px;color:#2C3E50">${oneLine}</div>
    ${recW && recW.highlights.length ? mailBox("本周高光",
      `<ul style="margin:5px 0 0 18px;padding:0;font-size:13px;color:#274A0F">${recW.highlights.map(x => `<li>${h(x.text)}</li>`).join("")}</ul>
       <div style="font-size:12px;color:#7C8896;margin-top:4px">${h(recW.support)}</div>`, "green") : ""}
    ${mailBox("本周成果", ach.length ? ul(ach) : `<div style="font-size:12.5px;color:#7C8896">本周还没有闭环或学习记录</div>`, "green")}
    ${en.total ? mailBox("本周赋能",
      `<div style="font-size:12.8px;color:#2C3E50">导师/主管本周为你安排 ${en.list.length} 项专题，完成 <b>${en.done}/${en.total}</b> 项${en.pending ? `，其中 ${en.pending} 条已完成待导师评估` : ""}。</div>
       ${enLines.length ? ul(enLines) : ""}`, en.pending ? "yellow" : "green") : ""}
    ${mrv ? mailBox(`月度复盘（${h(mrv.label)}）`,
      `<div style="font-size:12.8px;color:${mrv.required && !mrv.selfDone ? "#8C2B1F" : "#2C3E50"}">${h(reviewStatusText(mrv))}${mrv.required && !mrv.selfDone ? "：下周请在「复盘」页完成自评并保存，保存即生效。" : ""}</div>`,
      mrv.required && !mrv.selfDone ? "yellow" : "green") : ""}
    ${mailBox("与上周对比", `<table style="border-collapse:collapse;width:100%;font-size:12.5px;margin-top:4px"><tr style="text-align:left"><td style="padding:5px 8px;color:#7C8896">指标</td><td style="padding:5px 8px;color:#7C8896">本周</td><td style="padding:5px 8px;color:#7C8896">上周同期</td></tr>${cmp}</table>`, "yellow")}
    ${mailBox("本周卡点与应对", blockHtml, blockItems.length ? "red" : "green")}
    ${mailBox(stepTitle, `<ol style="margin:5px 0 0 18px;padding:0;font-size:13px;color:#1A5276">${steps.map(t => `<li>${h(t)}</li>`).join("")}</ol>`, "yellow")}
    ${mailBox(aiLines.length ? "AI 主管观察（导师本周未点评）" : "导师评价",
      mlines.length ? `<ol style="margin:5px 0 0 18px;padding:0;font-size:13px">${mlines.slice(0, 3).map(t => `<li>${h(t)}</li>`).join("")}</ol><div style="font-size:12px;color:#7C8896;margin-top:3px">导师要求优先于上面的系统建议。</div>`
      : aiLines.length ? `<ol style="margin:5px 0 0 18px;padding:0;font-size:13px">${aiLines.slice(0, 3).map(t => `<li>${h(t)}</li>`).join("")}</ol><div style="font-size:12px;color:#7C8896;margin-top:3px">AI 根据本周打卡、小测和任务数据生成，不是导师原话；导师点评后以导师为准。</div>`
      : `<div style="font-size:12.8px;color:#7C8896;margin-top:4px">导师本周未点评（系统已提醒导师）。有疑问可直接在工作台「② 协助」发起求助。</div>`, "green")}
   </div>` };
}

/* 个人汇总：新人日报的合并版本（导师侧已不再单独发送，保留给手动预览/补发） */
function buildPersonalReport(users, day) {
  const S = snapshot();
  const today = day || bjKey(Date.now());
  const list = users || [];
  const html = `<p style="margin:0 0 6px"><b>${today}</b> 新人个人汇总</p>
    <p style="color:#5C6772;font-size:12.5px">每位新人的当日进展、卡点与下一步；数据以工作台实时记录为准（北京时间）。</p>
    ${list.map(u => buildNewbieDaily(u, today, S)).join("") || "<p style=\"color:#7C8896\">暂无新人数据</p>"}`;
  return { today, list, html };
}

/* 风险预警内容：只列有风险的新人；无风险返回 null */
function buildRiskReport(users, day) {
  const theDay = day || bjKey(Date.now());
  const S = snapshot();
  const list = (users || []).map(u => {
    const s = userStats(u, [theDay], S);
    const r = riskOf(u, S, s, theDay);
    return { u, s, r, rs: r.red.concat(r.yellow) };
  }).filter(x => x.rs.length);
  if (!list.length) return null;
  const html = `<p style="margin:0 0 8px"><b>${theDay}</b> 风险预警（仅列有风险的新人）</p>
    ${list.map(x => `<div style="margin-top:10px"><b>${h(x.u.name)}</b> ${lightTag(x.r.level)}<ul style="margin:4px 0 0 18px;padding:0;color:#8C2B1F;font-size:13px">${x.rs.map(t => `<li>${h(t)}</li>`).join("")}</ul></div>`).join("")}
    <p style="margin-top:12px;color:#5C6772;font-size:12px">统计口径与日报一致（北京时间自然日），阈值见日报底部。</p>`;
  return { html, count: list.length, list };
}
/* ---------- 合并汇总：同一账号勾选的多项内容 → 只发 1 封 ----------
   withWeekly=true 时才带上周报（仅周五）。
   新人账号固定只发「自己的」内容：勾了整体日报/风险预警也按个人范围处理，避免收到别人的数据。 */
/* ---------- 邮件「只发变化 + 一键直达」 ----------
   原则：自动邮件只讲「上次邮件之后发生了什么」和「现在还需要你处理什么」，
   不再把整份日报重新贴一遍；没有任何变化时不发（周报日除外）。
   每封邮件里的每一项都带一个 hash 深链，点开直接落到对应页面 / 协助 / 任务。 */
let BANK_NODES = null, BANK_NODES_SRC = null;
function bankNodes() {
  let b = null;
  try { b = BANK_DATA || BANK; } catch (e) { b = BANK; }
  if (!b) return [];
  if (BANK_NODES && BANK_NODES_SRC === b) return BANK_NODES;
  BANK_NODES_SRC = b; BANK_NODES = [];
  (b.levels || []).forEach(L => (L.nodes || []).forEach(nd => BANK_NODES.push({ id: nd.id, t: nd.t || nd.id, level: L.n || L.k })));
  return BANK_NODES;
}
function nodeTitle(id) {
  const n = bankNodes().filter(x => x.id === id)[0];
  return n ? n.t : String(id || "");
}
const appLink = (hash, label) => {
  if (!PUBLIC_URL) return h(label || hash);
  return `<a href="${h(PUBLIC_URL + "/" + (hash || ""))}" style="color:#17558F;text-decoration:none">${h(label || "打开")}</a>`;
};
/* 事实变化流：页面 diff、AI 判断、邮件共用同一份口径 */
function factDiff(scopeIds, sinceMs, untilMs) {
  const S = snapshot();
  const since = +sinceMs || 0, until = +untilMs || Date.now();
  const ids = (scopeIds === null || scopeIds === undefined) ? null : new Set(scopeIds);
  const inScope = who => !ids || ids.has(who);
  const nameOf = id => (findUser(id) || {}).name || id;
  const out = [];
  const seen = {};
  const add = (at, kind, who, text, link) => {
    const t = toMs(at);
    if (!t || t <= since || t > until || !who || !inScope(who)) return;
    const k = kind + "|" + who + "|" + text;
    if (seen[k]) return;
    seen[k] = 1;
    out.push({ at: t, kind, who, name: nameOf(who), text: String(text || ""), link: link || "" });
  };
  S.carriers.forEach(c => {
    if (!inScope(c.who)) return;
    add(c.createdAt, "customer", c.who, `新登记客户「${c.name}」`, "#tab=plan");
    (c.actions || []).filter(v => !v.del).forEach(v => {
      const owner = v.owner || c.who;
      const link = "#tab=plan&task=" + c.id + "." + v.id;
      add(v.createdAt, "task_new", owner, `新任务：「${v.text}」`, link);
      if ((v.st || 0) === 2 && v.cfmAt) add(v.cfmAt, "task_done", owner, `任务「${v.text}」已闭环`, link);
      else if ((v.cfm || 0) === 3) add(v.cfmAt || v.updatedAt, "task_submit", owner, `提交验收：「${v.text}」`, link);
      else if ((v.cfm || 0) === 2) add(v.cfmAt || v.updatedAt, "task_back", owner, `任务「${v.text}」被退回待改`, link);
      if (v.delay && v.delay.status === "pending" && v.delay.reqAt) add(v.delay.reqAt, "delay", owner, `申请延期「${v.text}」至 ${v.delay.newDue || ""}`, link);
      (v.log || []).filter(y => !y.del && y.by === owner).forEach(y => {
        add(y.at, "task_log", owner, `更新「${v.text}」：${String(y.text || "").slice(0, 60)}`, link);
      });
    });
  });
  S.issues.forEach(x => {
    const link = "#tab=assist&issue=" + x.id;
    add(x.createdAt, "issue_new", x.who, `发起协助：「${String(x.text || "").slice(0, 40)}」`, link);
    (x.replies || []).filter(r => !r.del && r.by && r.by !== "system").forEach(r => {
      const u = findUser(r.by);
      add(r.at, "issue_reply", x.who, `${u && u.role !== "newbie" ? "导师回复" : "新人回复"}：「${String(x.text || "").slice(0, 30)}」`, link);
    });
    if (((Number(x.status)||0) === ISSUE_ST.CLOSED) && x.updatedAt) add(x.updatedAt, "issue_closed", x.who, `协助已闭环：${String(x.text || "").slice(0, 30)}`, link);
  });
  S.drills.forEach(d => add(d.createdAt, "drill", d.who, `完成演练「${d.topic || ""}」${d.score ? " · " + d.score : ""}`, "#tab=coach"));
  S.checkins.forEach(c => add(c.createdAt, "checkin", c.who, `学习打卡：${nodeTitle(c.nodeId)}`, "#tab=plan&node=" + c.nodeId));
  S.quiz.filter(q => q.status === "done").forEach(q => add(q.finishedAt || q.updatedAt, "quiz", q.who,
    `小测交卷：${nodeTitle(q.nodeId)} ${q.correct || 0}/${q.total || 0}`, "#tab=plan&node=" + q.nodeId));
  const plan = (DOC && DOC.plan) || {};
  Object.keys(plan.confirmAt || {}).forEach(id => {
    if (plan.confirm && plan.confirm[id]) add(plan.confirmAt[id], "plan", id, "确认了培养计划", "#tab=plan&plan=" + id);
  });
  ((DOC && DOC.triggers && DOC.triggers.list) || []).filter(x => !x.del)
    .forEach(tg => add(tg.createdAt, "trigger", tg.who, `触发加练：${tg.reason || ""}`, "#tab=coach"));
  out.sort((a, b) => b.at - a.at);
  const counts = {};
  out.forEach(x => { counts[x.kind] = (counts[x.kind] || 0) + 1; });
  return { since, until, items: out.slice(0, 60), counts };
}
function dayStartMs(dayKey) { return Date.parse(dayKey + "T00:00:00+08:00") || Date.now(); }
/* 变化区块：给邮件和 AI 共用；没有变化返回 null */
function changePartFor(target, theDay, weekly) {
  const last = (MS.lastDigestAt && MS.lastDigestAt[String(target.email || "").toLowerCase()]) || 0;
  const since = Math.max(last, weekly ? dayStartMs(dayAdd(theDay, -6)) : dayStartMs(theDay) - 864e5);
  const diff = factDiff(target.ids, since, Date.now());
  if (!diff.items.length) return null;
  const items = diff.items.slice(0, 14);
  const rows = items.map(x => `<div style="padding:7px 0;border-top:1px dashed #E3E8EE;font-size:12.8px;color:#2C3E50">
      <span style="color:#7C8896;font-size:11.8px;white-space:nowrap">${h(bjTime(x.at))}</span>
      <b style="margin-left:6px">${h(x.name)}</b>
      <span style="margin-left:6px">${h(x.text)}</span>
      ${x.link && PUBLIC_URL ? `<span style="margin-left:6px">${appLink(x.link, "打开")}</span>` : ""}
    </div>`).join("");
  return {
    key: "change", label: `变化 ${diff.items.length} 条（自 ${bjKey(since)} 起）`, short: "变化",
    count: diff.items.length, items,
    html: `<div style="font-size:12.6px;color:#5C6772;margin-bottom:2px">只列上次邮件之后的新变化，按时间倒序；点「打开」直达对应页面。</div>${rows}
      ${diff.items.length > items.length ? `<div style="font-size:12px;color:#7C8896;margin-top:6px">另有 ${diff.items.length - items.length} 条变化未展开，打开工作台查看全部。</div>` : ""}`,
  };
}
function todoItemsFor(target) {
  let data;
  try { data = attentionPayload(null); } catch (e) { return []; }
  const ids = target.ids === null || target.ids === undefined ? null : new Set(target.ids);
  const isNew = target.role === "newbie";
  let items = (data.items || []).filter(x => {
    if (isNew) return x.role === "newbie" && (!ids || ids.has(x.who));
    return (!ids || ids.has(x.who) || ids.has(x.ownerId));
  });
  /* 月度复盘是本月必须完成的动作，邮件里优先露出，避免被红灯队列挤掉 */
  const rvFirst = x => /^monthly_review/.test(x.type) ? 0 : 1;
  items = items.slice().sort((a, b) => rvFirst(a) - rvFirst(b));
  /* 同一件事只留最高优先级的一条 */
  const seen = {};
  return items.filter(x => {
    const k = x.type + "|" + (x.ownerId || x.who) + "|" + (x.ref && (x.ref.carrierId || "") + "." + (x.ref.actionId || ""));
    if (seen[k]) return false; seen[k] = 1; return true;
  }).slice(0, 6);
}
function todoPartFor(target, items) {
  const list = items || todoItemsFor(target);
  if (!list.length) return null;
  const isNew = target.role === "newbie";
  const linkOf = it => {
    if (it.ref && it.ref.kind === "review") return "#tab=review&rv=" + (it.ref.month == null ? "" : it.ref.month);
    if (it.ref && it.ref.issueId) return "#tab=assist&issue=" + it.ref.issueId;
    if (it.type === "drill_due" || it.type === "drill_trigger") return "#tab=coach";
    if (it.type === "retest") return "#tab=plan";
    if (it.type === "node_stuck") return "#tab=plan&node=" + (it.ref.nodeId || "");
    if (it.type === "plan_unconfirmed") return "#tab=plan&plan=" + (it.who || "");
    if (it.type === "followup_late" || it.type === "followup_none" || it.type === "customer_goal") return "#tab=plan";
    return isNew ? "#tab=plan" : "#tab=monitor";
  };
  const rows = list.map(it => `<div style="padding:7px 0;border-top:1px dashed #E3E8EE;font-size:12.8px;color:#2C3E50">
      <span class="tag" style="background:${it.level === "red" ? "#FDEDEA" : "#FBF1E1"};color:${it.level === "red" ? "#8C2B1F" : "#7A4C12"};padding:1px 8px;border-radius:999px;font-size:11.6px">${it.level === "red" ? "红灯" : "关注"}</span>
      <span style="margin-left:6px">${h(it.title)}</span>
      ${it.detail ? `<span style="color:#7C8896;font-size:11.8px;margin-left:6px">${h(it.detail)}</span>` : ""}
      ${PUBLIC_URL ? `<span style="margin-left:6px">${appLink(linkOf(it), "去处理")}</span>` : ""}
    </div>`).join("");
  return { key: "todo", label: `现在需要处理 ${list.length} 件`, short: "待处理", html: rows, count: list.length };
}
function digestSubscribers(withWeekly) {
  const alive = new Set((USERS.users || []).filter(u => u.role === "newbie" && u.active).map(u => u.id));
  const map = new Map();
  const add = (email, types, scope, role) => {
    if (!validEmail(email)) return;
    let e = map.get(email);
    if (!e) { e = { email, role: role || "staff", types: new Set(), all: false, ids: new Set() }; map.set(email, e); }
    types.forEach(t => e.types.add(t));
    if (scope === "all" || scope == null) e.all = true;
    else (scope || []).forEach(id => { if (alive.has(id)) e.ids.add(id); });
  };
  (USERS.users || []).forEach(u => {
    if (!u.active || !validEmail(u.email) || u.mailAuto === false) return;
    const types = roleDigestTypes(u.role).filter(t => withWeekly || t !== "weekly");
    if (!types.length) return;
    const scope = u.role === "newbie" ? [u.id]
      : (u.mailScope === "all" ? "all" : (Array.isArray(u.mailScope) ? u.mailScope : []));
    add(u.email, types, scope, u.role);
  });
  /* 兼容旧版邮件中心的收件人规则；同一邮箱自动合并类型与关注范围，避免重复发 */
  getMailCfg().rules.forEach(r => {
    if (r.enabled === false) return;
    const types = (r.types || []).filter(t => DIGEST_TYPES.indexOf(t) >= 0 && (withWeekly || t !== "weekly"));
    if (!types.length) return;
    add(r.email, types, r.scope, "staff");
  });
  return [...map.values()].map(e => ({ email: e.email, role: e.role, types: e.types, ids: e.all ? null : [...e.ids] }))
    .filter(e => e.ids === null || e.ids.length);
}
function buildDigestParts(theDay, target, mode) {
  const ids = target.ids;
  const isNewbie = target.role === "newbie";
  const allNewbies = (USERS.users || []).filter(u => u.role === "newbie" && u.active);
  const newbies = ids === null ? allNewbies : allNewbies.filter(u => ids.indexOf(u.id) >= 0);
  const parts = [];
  /* 自动邮件：
     · 导师 / 主管 → 每个工作日固定一封「每位新人今日进展 + 未闭环 + 闭环时长」，
       不再只在有变化时发，也不再分开发（原来导师、主管各收一套重复内容）；
     · 新人 → 保留原来的「只发变化 + 待办」。
     完整日报/个人汇总/风险预警仍保留给「邮件中心」手动预览和补发。 */
  if (mode === "auto" && !isNewbie && ["daily", "personal", "risk"].some(t => target.types.has(t))) {
    const isLead = target.role === "lead";
    const dg = buildStaffDailyDigest(theDay, ids === null ? undefined : ids, { lead: isLead });
    parts.push({ key: "daily", label: isLead ? "团队进展（主管）" : "新人每日进展（未闭环 / 闭环时长）",
      short: isLead ? "团队进展" : "每日进展", html: dg.html });
    parts.red = dg.red;
    if (target.types.has("weekly")) {
      const r = buildWeeklyReport(theDay, { newbieIds: ids === null ? undefined : ids });
      parts.push({ key: "weekly", label: `周报 ${r.range.start}～${r.range.end}`, short: "周报", html: r.html });
    }
    return parts;
  }
  if (mode === "auto") {
    const hasDaily = ["daily", "personal", "risk"].some(t => target.types.has(t));
    if (hasDaily) {
      const ch = changePartFor(target, theDay);
      const items = todoItemsFor(target);
      const red = items.filter(x => x.level === "red").length;
      parts.red = red;
      const lastRed = MS.lastRed && MS.lastRed[String(target.email || "").toLowerCase()];
      const grew = lastRed == null ? red > 0 : red > lastRed;
      /* 没有变化、红灯也没变多：不发。红灯变多说明有新东西冒出来，必须提醒。 */
      if (ch || grew) {
        parts.push(ch || { key: "change", label: "红灯比上次多了", short: "红灯新增",
          html: `<div style="font-size:12.8px;color:#5C6772">上次邮件之后没有任务 / 协助 / 学习变化，但红灯数量增加了，具体见下面待处理。</div>` });
        const td = todoPartFor(target, items);
        if (td) parts.push(td);
      }
    }
    if (target.types.has("weekly")) {
      if (isNewbie && newbies.length) {
        const u = newbies[0];
        const r = buildNewbieWeekly(u, theDay);
        parts.push({ key: "weekly", label: `周报 ${r.range.start}～${r.range.end}`, short: "周报", html: r.html });
      } else {
        const r = buildWeeklyReport(theDay, { newbieIds: ids === null ? undefined : ids });
        parts.push({ key: "weekly", label: `周报 ${r.range.start}～${r.range.end}`, short: "周报", html: r.html });
      }
      if (!parts.length || (parts.length === 1 && parts[0].key === "weekly")) {
        parts.unshift({ key: "change", label: "本周没有新增变化", short: "无变化",
          html: `<div style="font-size:12.8px;color:#5C6772">上次邮件之后没有新的任务、协助、学习或计划变化。下面是本周汇总，用于回顾。</div>` });
      }
    }
    return parts;
  }
  if (target.types.has("daily")) {
    const r = buildDailyReport(theDay, { newbieIds: ids === null ? undefined : ids });
    parts.push({ key: "daily", label: "导师 / 主管日报", short: "日报", html: r.html });
  }
  if (target.types.has("personal") && newbies.length) {
    if (isNewbie) {
      const u = newbies[0];
      parts.push({ key: "personal", label: `今日小结 · ${u.name}`, short: "今日小结", html: buildNewbieDaily(u, theDay) });
    } else {
      const r = buildPersonalReport(newbies, theDay);
      parts.push({ key: "personal", label: "每位新人的个人汇总", short: "个人汇总", html: r.html });
    }
  }
  if (target.types.has("weekly")) {
    if (isNewbie && newbies.length) {
      const u = newbies[0];
      const r = buildNewbieWeekly(u, theDay);
      parts.push({ key: "weekly", label: `周报 ${r.range.start}～${r.range.end}`, short: "周报", html: r.html });
    } else {
      const r = buildWeeklyReport(theDay, { newbieIds: ids === null ? undefined : ids });
      parts.push({ key: "weekly", label: `周报 ${r.range.start}～${r.range.end}`, short: "周报", html: r.html });
    }
  }
  if (target.types.has("risk")) {
    const r = buildRiskReport(newbies, theDay);
    if (r) parts.push({ key: "risk", label: `风险预警（${r.count} 位新人）`, short: "风险预警", html: r.html });
  }
  return parts;
}
function digestSubject(theDay, parts) {
  const labels = parts.map(p => p.short);
  if (labels.length === 1) return `【Q4 工作台】${theDay} ${labels[0]}`;
  return `【Q4 工作台】${theDay} 汇总 · ${labels.join(" / ")}`;
}
function renderDigest(parts) {
  const nav = parts.map(p => p.label).join(" · ");
  return `<div style="background:#EDF4FA;border:1px solid #CFE2F3;border-radius:8px;padding:9px 12px;font-size:12.5px;color:#1A5276">
      <b>本封汇总（1 封）</b>：${h(nav)}
      <div style="color:#5C6772;font-size:11.8px;margin-top:2px">内容按角色固定并合并为一封；问题 / 诉求提醒为即时单发（登录不发提醒）。</div>
    </div>
    ${parts.map((p, i) => `<div style="${i ? "margin-top:22px;padding-top:16px;border-top:2px solid #E3E8EE;" : "margin-top:14px;"}">
      <div style="font-size:15px;font-weight:700;color:#0B3A63;margin-bottom:6px">${i + 1}. ${h(p.label)}</div>
      ${p.html}
    </div>`).join("")}`;
}
async function sendDigestAll(day, opts) {
  const o = opts || {};
  const cfg = getMailCfg();
  const theDay = day || bjKey(Date.now());
  const withWeekly = o.withWeekly !== undefined ? !!o.withWeekly : isWeeklyDay(theDay);
  const skip = new Set((o.skipEmails || []).map(x => String(x).toLowerCase()));
  const onlyTo = o.onlyTo ? String(o.onlyTo).trim().toLowerCase() : "";
  const onlyTypes = Array.isArray(o.onlyTypes) && o.onlyTypes.length
    ? new Set(o.onlyTypes.filter(t => DIGEST_TYPES.indexOf(t) >= 0)) : null;
  const pick = types => onlyTypes ? new Set([...types].filter(t => onlyTypes.has(t))) : types;
  /* auto：自动邮件，只发变化+待办（周五加周报）；full：邮件中心手动预览/补发，保留完整报表 */
  const mode = o.mode || (onlyTo || onlyTypes ? "full" : "auto");
  const note = onlyTypes
    ? `手动补发 · ${withWeekly ? "本周周报" : "指定内容"} · ${theDay}。`
    : mode === "auto"
      ? `自动发送 · 工作日 ${cfg.reportHour}:00 给导师/主管一封「每位新人今日进展 + 未闭环 + 闭环时长」；新人只发变化与待办${withWeekly ? "；周五附本周周报" : ""}。`
      : `手动发送 · 工作日 ${cfg.reportHour}:00 自动发送；本封为完整报表。`;
  const onlyUser = onlyTo ? (USERS.users || []).find(u => String(u.email || "").toLowerCase() === onlyTo) : null;
  const onlyRole = onlyUser ? onlyUser.role : "staff";
  const onlyIds = onlyUser && onlyUser.role === "newbie" ? [onlyUser.id] : null;
  const targets = onlyTo
    ? [{ email: onlyTo, role: onlyRole, ids: onlyIds,
      types: pick(new Set(roleDigestTypes(onlyRole).filter(t => withWeekly || t !== "weekly"))) }]
    : digestSubscribers(withWeekly).map(t => ({ email: t.email, role: t.role, types: pick(t.types), ids: t.ids }))
      .filter(t => t.types.size && !skip.has(t.email.toLowerCase()));
  const results = [];
  if (!targets.length) {
    if (skip.size) return { ok: true, to: [], skipped: true, results, msg: "今日收件人均已发送" };
    if (onlyTypes) return { ok: true, to: [], skipped: true, results, msg: "没有可发送的收件人" };
    /* 兜底只给「还没有任何导师/主管邮箱」的早期部署用。
       只要已有导师/主管邮箱，就说明订阅范围是人为设定的（手动 / 名下暂无新人），
       不能再广播给全体，否则「自动跟随关系、名下没人」会变成收到所有人的邮件。 */
    const hasStaffEmail = (USERS.users || []).some(u => u.role !== "newbie" && u.active && validEmail(u.email));
    const fb = hasStaffEmail ? [] : mailTo();
    if (!fb.length) return { ok: true, to: [], skipped: true, results, msg: "没有自动订阅收件人" };
    const types = pick(new Set(["daily"].concat(withWeekly ? ["weekly"] : [])));
    const parts = buildDigestParts(theDay, { types, ids: null, role: "staff" }, mode);
    if (!parts.length) return { ok: true, to: [], skipped: true, results, msg: "没有变化，也没有待处理事项，不发送" };
    const subject = digestSubject(theDay, parts);
    const x = await sendMail(subject, renderDigest(parts), note, { to: fb, kind: "digest", trigger: o.trigger || "" });
    return Object.assign({ to: fb, subject, merged: true, results: [Object.assign({ to: fb }, x)] }, x);
  }
  for (const t of targets) {
    const parts = buildDigestParts(theDay, t, mode);
    if (!parts.length) { results.push({ to: [t.email], skipped: true, msg: "没有变化，不发送" }); continue; }
    const subject = digestSubject(theDay, parts);
    const x = await sendMail(subject, renderDigest(parts), note, { to: [t.email], kind: "digest", trigger: o.trigger || "" });
    /* 记录每位收件人的「上次变化邮件时间」，下次只算这之后的变化。
       测试收件人模式（MAIL_SAFE_TO）或手动补发不更新，避免影响真实收件人的节奏。 */
    if (x && x.ok && mode === "auto" && !MAIL_SAFE_TO && !onlyTo && !onlyTypes) {
      MS.lastDigestAt = MS.lastDigestAt || {};
      MS.lastDigestAt[String(t.email).toLowerCase()] = Date.now();
      MS.lastRed = MS.lastRed || {};
      MS.lastRed[String(t.email).toLowerCase()] = parts.red || 0;
      saveMS();
    }
    results.push(Object.assign({ to: [t.email], subject, merged: true,
      types: parts.map(p => p.key), labels: parts.map(p => p.label) }, x));
  }
  const sent = results.filter(x => x.ok);
  if (!sent.length) {
    const allSkipped = results.length && results.every(x => x.skipped);
    const first = results.find(x => x.msg) || {};
    return { ok: allSkipped, skipped: allSkipped, to: [], results, msg: first.msg || "没有可发送的内容" };
  }
  return { ok: true, to: sent.map(x => x.to[0]), channel: (sent.find(x => x.channel) || {}).channel || "", results, msg: "" };
}
/* 今日是否已完整发过：以 lastDigest 为准；兼容升级当天旧版按类型分开发的记录。
   周报日若只发过日报、周报还没发，仍要继续补一次（不会重复日报，sentTo 会兜住）。 */
function digestDone(st, key, withWeekly) {
  if (st.lastDigest === key) return true;
  /* 二次兜底：云端只保住「已成功收件人」、标记却丢了（旧版并发写库会留下这种残缺快照）。
     当天所有订阅者都已在 sentTo 里就视为已发，顺手把标记补回，避免又被唤醒补发一次。 */
  const sent = (st.sentTo && Array.isArray(st.sentTo[key]) ? st.sentTo[key] : []).map(x => String(x).toLowerCase());
  const subs = digestSubscribers(withWeekly);
  if (sent.length && subs.length && subs.every(t => sent.indexOf(String(t.email).toLowerCase()) >= 0)) {
    st.lastDigest = key; saveUsers(); return true;
  }
  if (st.lastDaily === key || st.lastPersonal === key || st.lastRisk === key) {
    if (!withWeekly) { st.lastDigest = key; saveUsers(); return true; }
    if (st.lastWeekly === key || st.weeklyDay === key) { st.lastDigest = key; saveUsers(); return true; }
    return false;
  }
  return false;
}
/* 定时任务统一入口：每个订阅账号只发 1 封合并邮件（周五含本周周报）。
   幂等：按「日期 + 已成功收件人」记录，失败的下一次自动重试，成功的不重复发。 */
let scheduledLock = false;
async function runScheduled(day, opts) {
  const o = opts || {};
  if (scheduledLock) return { ok: true, skipped: "正在发送中" };
  scheduledLock = true;
  try {
    const theDay = day || bjKey(Date.now());
    const onlyTypes = Array.isArray(o.onlyTypes) && o.onlyTypes.length
      ? o.onlyTypes.filter(t => DIGEST_TYPES.indexOf(t) >= 0) : null;
    const withWeekly = isWeeklyDay(theDay) || !!(onlyTypes && onlyTypes.indexOf("weekly") >= 0);
    const st = mailState();
    const sentToday = (st.sentTo && Array.isArray(st.sentTo[theDay])) ? st.sentTo[theDay] : [];
    /* 只补某一类内容（如补发周报）或只发给指定邮箱验证时，不看「今日已发」，也不改写当天状态 */
    if (!o.force && !o.onlyTo && !onlyTypes && digestDone(st, theDay, withWeekly)) return { ok: true, skipped: "今日已发", withWeekly, day: theDay };
    if (!o.onlyTo && !digestSubscribers(withWeekly).length && !mailTo().length) return { ok: true, skipped: "没有订阅收件人", withWeekly, day: theDay };
    const out = await sendDigestAll(theDay, {
      withWeekly, onlyTo: o.onlyTo, onlyTypes, trigger: o.trigger || "auto",
      skipEmails: o.force || o.onlyTo ? [] : sentToday,
    });
    const st2 = mailState();
    st2.sentTo = st2.sentTo || {};
    const cur = new Set((st2.sentTo[theDay] || []).map(x => String(x).toLowerCase()));
    if (!o.onlyTo && !onlyTypes) (out.results || []).forEach(r => { if (r.ok && r.to && r.to[0]) cur.add(String(r.to[0]).toLowerCase()); });
    st2.sentTo[theDay] = [...cur];
    /* 只保留最近 14 天的已发记录，避免账号文件无限膨胀 */
    Object.keys(st2.sentTo).forEach(k => { if (k < dayAdd(theDay, -14)) delete st2.sentTo[k]; });
    const failed = (out.results || []).filter(r => r.ok === false && !r.skipped);
    if (!o.onlyTo && !onlyTypes && !failed.length && (out.ok || out.skipped)) {
      st2.lastDigest = theDay;
      st2.lastDaily = theDay; st2.lastPersonal = theDay; st2.lastRisk = theDay;
      if (withWeekly) { st2.lastWeekly = theDay; st2.weeklyDay = theDay; }
      st2.lastSent = Date.now();
      st2.tries = {};
    } else if (failed.length) {
      st2.tries = st2.tries || {};
      st2.tries[theDay] = (st2.tries[theDay] || 0) + 1;
      st2.lastFail = { at: Date.now(), day: theDay, msg: (failed[0] && failed[0].msg) || out.msg || "发送失败" };
    }
    /* 「今日已发」必须在云端落库后才算数：免费实例随时会休眠，内存和本地盘都会清空 */
    await saveUsersNow();
    return Object.assign({ ok: out.ok, day: theDay, withWeekly, sentTo: st2.sentTo[theDay], failed: failed.length }, out);
  } finally { scheduledLock = false; }
}
/* 按类型生成邮件内容（供「邮件中心」预览 / 手动发送，与自动发送共用同一套统计口径） */
function reportOf(type, day, ids) {
  const theDay = day || bjKey(Date.now());
  const allNewbies = (USERS.users || []).filter(u => u.role === "newbie" && u.active);
  const sel = ids && ids.length ? allNewbies.filter(u => ids.indexOf(u.id) >= 0) : allNewbies;
  const scope = ids && ids.length ? ids : undefined;
  if (type === "weekly") {
    const r = buildWeeklyReport(theDay, { newbieIds: scope });
    return { subject: `【周报】${r.range.start}～${r.range.end} 新人培养周报`, html: r.html,
      note: `手动发送 · ${r.range.current ? "本周（周一至发送日）" : "上一自然周（周一至周日）"}。` };
  }
  if (type === "personal") {
    const r = buildPersonalReport(sel, theDay);
    return { subject: `【个人汇总】${theDay} 学习进展与风险提示`, html: r.html,
      note: "手动发送 · 个人汇总（含目标达成率与风险提示）。" };
  }
  if (type === "risk") {
    const r = buildRiskReport(sel, theDay);
    if (!r) return null;
    return { subject: `【风险预警】${theDay} 有 ${r.count} 位新人需要关注`, html: r.html,
      note: "手动发送 · 仅列有风险的新人。" };
  }
  const r = buildDailyReport(theDay, { newbieIds: scope });
  return { subject: `【导师日报】${r.today} 新人培养进展与风险`, html: r.html,
    note: `手动发送 · 工作日 ${getMailCfg().reportHour}:00 自动发送。` };
}
/* 供 GitHub Actions 定时任务拉取日报（只生成内容，不在服务端发送；Render 免费实例会休眠，定时器不可靠） */
function reportPayload() {
  const r = buildDailyReport();
  const subject = `【每日进度】${r.today} 新人培养整体进度`;
  const note = `自动发送 · 工作日 ${getMailCfg().reportHour}:00 汇总。`;
  return { to: mailTo(), subject, html: mailShell(subject, r.html, note), from: MAIL_FROM, replyTo: MAIL_REPLY_TO, today: r.today };
}
/* 工作日到点自动发：每分钟检查一次（实例醒着时 18:00 准点发出）。
   Render 免费实例会休眠，所以真正的准点保障靠 GitHub Actions 定时唤醒 + /api/daily_ping。
   发送失败会自动重试：每次间隔 5 分钟，当天最多 6 次；成功后不再重复。 */
function startDailyReportTimer() {
  setInterval(() => {
    if (!MAIL_ON) return;
    const cfg = getMailCfg();
    const d = bj(Date.now());
    const wd = d.getUTCDay(), hour = d.getUTCHours();
    if (wd === 0 || wd === 6) return;
    if (hour < cfg.reportHour) return;
    const key = bjKey(Date.now());
    const withWeekly = isWeeklyDay(key);
    const st = mailState();
    if (digestDone(st, key, withWeekly)) return;
    if (!digestSubscribers(withWeekly).length && !mailTo().length) return;
    const tries = (st.tries && st.tries[key]) || 0;
    if (tries >= 6) return;
    if (MS.lastTry && Date.now() - MS.lastTry < 5 * 60000) return;
    MS.lastTry = Date.now(); saveMS();
    runScheduled(key, { trigger: "timer" }).then(r => {
      if (!r.ok) console.log("[mail] 定时发送未完成：", r.msg || "");
      else if (!r.skipped) console.log("[mail] 定时邮件已处理：" + key + (r.withWeekly ? "（含周报）" : ""));
    });
  }, 60000);
}

/* ---------- GitHub 持久化 ---------- */
async function ghFetchPath(pathInRepo, method, body) {
  const url = `https://api.github.com/repos/${GH_REPO}/contents/${pathInRepo}` + (method === "GET" ? `?ref=${GH_BRANCH}` : "");
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "q4-workbench" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error("GitHub " + res.status);
  return res.json();
}
const ghFetch = (method, body) => ghFetchPath(GH_PATH, method, body);
async function ghGetJson(pathInRepo) {
  const cur = await ghFetchPath(pathInRepo, "GET");
  if (!cur || !cur.content) return null;
  return JSON.parse(Buffer.from(cur.content, "base64").toString("utf8"));
}
async function ghPutJson(pathInRepo, obj, tag) {
  let shaPrev = null;
  try { const cur = await ghFetchPath(pathInRepo, "GET"); if (cur && cur.sha) shaPrev = cur.sha; } catch (e) {}
  await ghFetchPath(pathInRepo, "PUT", {
    message: tag + " " + new Date().toISOString(),
    content: Buffer.from(JSON.stringify(obj)).toString("base64"),
    branch: GH_BRANCH, sha: shaPrev || undefined,
  });
}
async function ghPush() {
  if (!GH_ON || !DOC) return;
  try { await ghPutJson(GH_PATH, DOC, "workbench sync"); }
  catch (e) { console.error("[ghPush]", e.message); }
}
async function ghPull() {
  if (!GH_ON) return;
  try {
    const d = await ghGetJson(GH_PATH);
    if (d) { DOC = normDoc(d); console.log("[ghPull] loaded from GitHub"); }
  } catch (e) { console.error("[ghPull]", e.message); }
}
async function ghPushUsers() {
  if (!GH_ON || !USERS) return;
  try { await ghPutJson(GH_USERS_PATH, USERS, "users sync"); }
  catch (e) { console.error("[ghPushUsers]", e.message); }
}
async function ghPullUsers() {
  if (!GH_ON) return false;
  try {
    const d = await ghGetJson(GH_USERS_PATH);
    if (d && Array.isArray(d.users) && d.users.length) { USERS = d; console.log("[ghPullUsers] loaded from GitHub"); return true; }
  } catch (e) { console.error("[ghPullUsers]", e.message); }
  return false;
}

/* ---------- Supabase 读写（PostgREST） ---------- */
function sbHeaders(extra) {
  return Object.assign({
    apikey: SB_KEY,
    Authorization: "Bearer " + SB_KEY,
    "Content-Type": "application/json",
  }, extra || {});
}
async function sbGet(key) {
  const r = await fetch(`${SB_URL}/rest/v1/${SB_TABLE}?k=eq.${encodeURIComponent(key)}&select=v`, { headers: sbHeaders() });
  if (!r.ok) throw new Error("Supabase GET " + r.status + " " + (await r.text()).slice(0, 160));
  const rows = await r.json();
  return rows && rows[0] ? rows[0].v : null;
}
async function sbPut(key, value) {
  const r = await fetch(`${SB_URL}/rest/v1/${SB_TABLE}`, {
    method: "POST",
    headers: sbHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify([{ k: key, v: value, updated_at: new Date().toISOString() }]),
  });
  if (!r.ok) throw new Error("Supabase PUT " + r.status + " " + (await r.text()).slice(0, 160));
}
async function sbPullUsers() {
  if (!SB_ON) return false;
  try {
    const d = await sbGet("users");
    if (d && Array.isArray(d.users) && d.users.length) { USERS = d; console.log("[sbPullUsers] loaded from Supabase"); return true; }
  } catch (e) { console.error("[sbPullUsers]", e.message); }
  return false;
}
async function sbPullDoc() {
  if (!SB_ON) return;
  try {
    const d = await sbGet("state");
    if (d) { DOC = normDoc(d); console.log("[sbPullDoc] loaded from Supabase"); }
  } catch (e) { console.error("[sbPullDoc]", e.message); }
}
/* ---------- 状态写库：串行 + 合并 ----------
   以前每次保存都各自发一个 upsert，多个请求并发、完成顺序不确定：旧快照可能后到，
   把新快照盖掉。免费实例休眠唤醒后从云端拉回的就是这种残缺快照 —— 「今日已发」标记
   因此丢失，补发定时器在实例被唤醒的那一刻又重发了一遍日报（2026-10-26 一天三次）。
   现在同一时刻只允许 1 个写入在途，期间的改动合并成一次补写；最后落库的一定是最新快照。 */
function serialWriter(task) {
  let busy = false, dirty = false, waiters = [];
  async function run() {
    busy = true;
    try {
      while (dirty) {
        dirty = false;
        for (let i = 0; i < 2; i++) {   // 失败重试 1 次；仍失败只记日志，不阻塞后续写入
          try { await task(); break; }
          catch (e) { console.error("[push]", e.message); }
        }
      }
    } finally {
      busy = false;
      if (dirty) run();
      else { const ws = waiters; waiters = []; ws.forEach(fn => fn()); }
    }
  }
  return {
    kick() { dirty = true; if (!busy) run(); },
    flush() { dirty = true; return new Promise(res => { waiters.push(res); if (!busy) run(); }); },
  };
}
const usersWriter = serialWriter(async () => {
  if (SB_ON) await sbPut("users", USERS);
  if (GH_ON) await ghPushUsers();
});
const docWriter = serialWriter(async () => {
  if (SB_ON) await sbPut("state", DOC);
  if (GH_ON) await ghPush();
});
function pushUsersSoon() { usersWriter.kick(); }
function pushUsersNow() { return usersWriter.flush(); }

/* ---------- 企业微信（可选）：换取 access_token / userid ---------- */
let WX_TOKEN = { v: "", exp: 0 };
async function wecomAccessToken() {
  if (WX_TOKEN.v && Date.now() < WX_TOKEN.exp) return WX_TOKEN.v;
  const r = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${WECOM_CORPID}&corpsecret=${WECOM_SECRET}`);
  const d = await r.json();
  if (d.errcode) throw new Error("wecom gettoken errcode=" + d.errcode);
  WX_TOKEN = { v: d.access_token, exp: Date.now() + (d.expires_in - 120) * 1000 };
  return WX_TOKEN.v;
}
async function wecomUseridByCode(code) {
  const t = await wecomAccessToken();
  const r = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=${t}&code=${encodeURIComponent(code)}`);
  const d = await r.json();
  if (d.errcode) throw new Error("wecom getuserinfo errcode=" + d.errcode);
  return d.userid || d.openid || "";
}

/* ---------- SSE 实时推送 ---------- */
const sseClients = new Set();
function broadcast() {
  const payload = `data: ${JSON.stringify({ ts: Date.now() })}\n\n`;
  for (const res of sseClients) { try { res.write(payload); } catch (e) {} }
}

/* ---------- Express ---------- */
const app = express();
app.use(express.json({ limit: "8mb" }));
app.use((req, res, next) => { res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type,x-token");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204); next(); });

/* 登录页需要：角色清单 + 企业微信是否可用（不对外暴露任何账号密码） */
app.get("/api/config", (req, res) => {
  const me = tokenFromReq(req);
  /* 我的可见新人范围：超管=全部；导师/主管=名下；新人=本人。
     前端用它把「客户 / 帮扶 / 认可 / 待办」都收在自己的组里。 */
  const myNewbies = !me ? null : (me.role === "admin" ? null : autoScopeFor(me));
  res.json({ ok: true, roles: ROLES, roleName: ROLE_NAME,
    users: (USERS.users || []).filter(u => u.active).map(pubUser), myNewbies,
    initialized: !!(DOC && Object.keys(DOC.people || {}).length),
    wecom: { enabled: WECOM_ON, corpid: WECOM_CORPID, agentid: WECOM_AGENTID },
    github: GH_ON, supabase: SB_ON, publicUrl: PUBLIC_URL });
});

/* 账号 + 密码登录 */
app.post("/api/login", (req, res) => {
  const username = (req.body && req.body.username || "").trim().toLowerCase();
  const password = (req.body && req.body.password || "");
  const u = findByUsername(username);
  if (!u) return res.status(401).json({ ok: false, msg: "账号或密码不正确" });
  if (!u.active) return res.status(403).json({ ok: false, msg: "账号已停用，请联系管理员" });
  if (!u.activated) return res.status(403).json({ ok: false, msg: "账号未激活：请使用管理员发来的邀请链接设置密码" });
  if (hashPass(password, u.salt) !== u.pass) return res.status(401).json({ ok: false, msg: "账号或密码不正确" });
  if (u.role === "newbie") { try { recordLogin(u); } catch (e) { console.error("[mail] login", e.message); } }
  res.json({ ok: true, token: userToken(u), user: pubUser(u), roleName: ROLE_NAME[u.role] });
});

/* ---------- 学员自助注册：姓名 + 用户名 + 密码 → 注册即「新人」身份 ---------- */
app.post("/api/register", (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").trim();
  const username = String(b.username || "").trim().toLowerCase();
  const password = String(b.password || "");
  if (!name) return res.status(400).json({ ok: false, msg: "请填写姓名" });
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ ok: false, msg: "用户名需为 3–20 位小写字母 / 数字 / 下划线" });
  if (password.length < 4) return res.status(400).json({ ok: false, msg: "密码至少 4 位" });
  if (findByUsername(username)) return res.status(409).json({ ok: false, msg: "该用户名已被占用，请换一个" });
  const salt = newSalt();
  const u = { id: uid(), username, name, role: "newbie", salt,
    pass: hashPass(password, salt), active: true, activated: true, invite: null,
    mustReset: false, wecom: "", pwless: false, createdAt: Date.now() };
  USERS.users.push(u);
  saveUsers();
  res.json({ ok: true, token: userToken(u), user: pubUser(u), roleName: ROLE_NAME[u.role] });
});

app.get("/api/me", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  res.json({ ok: true, user: pubUser(me), roleName: ROLE_NAME[me.role] });
});

/* ---------- 邀请链接（本人首次进入必须设置一个自己的密码） ---------- */
app.get("/api/invite_info", (req, res) => {
  const u = findByInvite(req.query.invite);
  if (!u) return res.json({ ok: false, msg: "邀请链接无效或已使用" });
  if (!u.active) return res.json({ ok: false, msg: "账号已停用，请联系管理员" });
  res.json({ ok: true, name: u.name, role: u.role, roleName: ROLE_NAME[u.role], username: u.username });
});
app.post("/api/activate", (req, res) => {
  const b = req.body || {};
  const u = findByInvite(b.invite);
  if (!u) return res.status(400).json({ ok: false, msg: "邀请链接无效或已使用" });
  if (!u.active) return res.status(403).json({ ok: false, msg: "账号已停用，请联系管理员" });
  const np = String(b.password || "");
  if (np.length < 4) return res.status(400).json({ ok: false, msg: "请设置至少 4 位密码（不接受免密码进入）" });
  u.salt = newSalt();
  u.pass = hashPass(np, u.salt);
  u.pwless = false;
  u.activated = true; u.invite = null; u.mustReset = false;
  saveUsers();
  res.json({ ok: true, token: userToken(u), user: pubUser(u), roleName: ROLE_NAME[u.role] });
});

app.get("/api/state", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  res.json({ ok: true, who: me.id, role: me.role, doc: docForClient(me, DOC || null) });
});

/* 新人保存整份文档时，只允许改自己赋能计划的「任务完成 / 收获」；
   不能新建计划、改标题/日期/类型、自评或归档，也不能碰别人的计划。 */
function sanitizeNewbieEnable(incoming, me) {
  if (!incoming || !incoming.enable || !Array.isArray(incoming.enable.list)) return incoming;
  const oldMap = {};
  ((DOC && DOC.enable && DOC.enable.list) || []).forEach(x => { if (x && x.id) oldMap[x.id] = x; });
  const out = [];
  incoming.enable.list.forEach(x => {
    if (!x || x.who !== me.id) return;
    const old = oldMap[x.id];
    if (!old) return;
    const reviewed = (Number(old.status) || 0) === 2 || !!(old.review && old.review.at);
    const inItems = {};
    (x.items || []).forEach(i => { if (i && i.id) inItems[i.id] = i; });
    const items = reviewed ? (old.items || []) : (old.items || []).map(i => {
      if (!i || i.del) return i;
      const n = inItems[i.id];
      if (!n) return i;
      return Object.assign({}, i, { done: !!n.done, doneAt: n.done ? (n.doneAt || i.doneAt || Date.now()) : 0 });
    });
    const its = items.filter(i => i && !i.del);
    const allDone = its.length > 0 && its.every(i => i.done);
    out.push(Object.assign({}, old, {
      items,
      note: reviewed ? (old.note || "") : (typeof x.note === "string" ? x.note.slice(0, 2000) : (old.note || "")),
      status: reviewed ? 2 : (allDone ? 1 : 0),
      review: old.review || null,
      /* 用服务器时间，避免客户端时钟异常或伪造超大时间戳压过导师后续修改 */
      updatedAt: Date.now()
    }));
  });
  incoming.enable = { t: Math.max(Number(incoming.enable.t) || 0, Date.now()), list: out };
  return incoming;
}

/* 新人保存整份文档时，只允许写自己的月度自评：
   · ev / evid 可随时改，不再受「先提交」状态限制；fb / concl / 他人记录一律以服务器为准；
   · 第一次有人保存时冻结当月依据快照，之后不覆盖；
   · tech.<id> 只允许改 self / selfAt（技术评级自评），审批结果不动。 */
function sanitizeNewbieReviews(incoming, me) {
  const oldMap = (DOC && DOC.reviews && DOC.reviews.map && typeof DOC.reviews.map === "object") ? DOC.reviews.map : {};
  const inMap = (incoming && incoming.reviews && incoming.reviews.map && typeof incoming.reviews.map === "object") ? incoming.reviews.map : {};
  const out = {};
  Object.keys(oldMap).forEach(k => { out[k] = oldMap[k]; });
  Object.keys(inMap).forEach(k => {
    if (k.split(".")[1] !== me.id) return;                 // 不改别人的记录
    const old = oldMap[k] || {};
    const n = inMap[k] || {};

    if (k.indexOf("tech.") === 0) {
      const selfChanged = typeof n.self === "string" && n.self !== (old.self || "");
      if (!selfChanged) return;                            // 没改就保留服务器原值
      out[k] = Object.assign({}, old, {
        self: n.self.slice(0, 2000),
        selfAt: n.selfAt || old.selfAt || Date.now(),
        t: Math.max(Number(old.t) || 0, Number(n.t) || 0, Date.now()),
      });
      return;
    }

    const evIn = typeof n.ev === "string" ? n.ev.slice(0, 4000) : null;
    const evidIn = Array.isArray(n.evid) ? n.evid.filter(x => typeof x === "string").slice(0, 40) : null;
    const evChanged = (evIn != null && evIn !== (old.ev || ""))
      || (evidIn != null && JSON.stringify(evidIn) !== JSON.stringify(old.evid || []));
    const snapIn = typeof n.snap === "string" ? n.snap.slice(0, 600) : "";
    const needSnap = !old.snap && !!snapIn;
    if (!evChanged && !needSnap) return;                   // 没有实际改动：保留原记录与时间戳

    const next = Object.assign({}, old);
    if (evChanged) {
      next.ev = evIn != null ? evIn : (old.ev || "");
      next.evid = evidIn != null ? evidIn : (old.evid || []);
      next.selfAt = Date.now();
    }
    if (needSnap) { next.snap = snapIn; next.snapAt = Date.now(); }
    next.t = Math.max(Number(old.t) || 0, Number(n.t) || 0, Date.now());
    out[k] = next;
  });
  incoming.reviews = { t: Math.max(Number(incoming.reviews && incoming.reviews.t) || 0, Date.now()), map: out };
  return incoming;
}

/* 导师 / 主管保存时按字段归属合并，避免互相覆盖：
   导师只写 fb / fbAt，主管只写 concl / conclAt；新人的自评与对方的内容一律保留服务器值。 */
function sanitizeStaffReviews(incoming, me) {
  const oldMap = (DOC && DOC.reviews && DOC.reviews.map && typeof DOC.reviews.map === "object") ? DOC.reviews.map : {};
  const inMap = (incoming && incoming.reviews && incoming.reviews.map && typeof incoming.reviews.map === "object") ? incoming.reviews.map : {};
  const out = {};
  Object.keys(oldMap).forEach(k => { out[k] = oldMap[k]; });
  const isMentor = me.role === "mentor";
  const field = isMentor ? "fb" : "concl";
  const atField = isMentor ? "fbAt" : "conclAt";
  Object.keys(inMap).forEach(k => {
    if (!/^m[0-2]\./.test(k)) { out[k] = inMap[k]; return; }   // tech.* 等技术评级保持原有行为
    const old = oldMap[k] || {};
    const n = inMap[k] || {};
    const val = typeof n[field] === "string" ? n[field].slice(0, 4000) : null;
    const changed = val != null && val !== (old[field] || "");
    const snapIn = typeof n.snap === "string" ? n.snap.slice(0, 600) : "";
    const needSnap = !old.snap && !!snapIn;
    if (!changed && !needSnap) return;

    const next = Object.assign({}, old);
    if (changed) { next[field] = val; next[atField] = Date.now(); }
    if (needSnap) { next.snap = snapIn; next.snapAt = Date.now(); }
    next.t = Math.max(Number(old.t) || 0, Number(n.t) || 0, Date.now());
    out[k] = next;
  });
  incoming.reviews = { t: Math.max(Number(incoming.reviews && incoming.reviews.t) || 0, Date.now()), map: out };
  return incoming;
}

app.post("/api/save", async (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  const incoming = normDoc(req.body && req.body.doc);
  if (me.role === "newbie") { sanitizeNewbieEnable(incoming, me); sanitizeNewbieReviews(incoming, me); }
  else if (me.role === "mentor" || me.role === "lead") sanitizeStaffReviews(incoming, me);
  const oldIds = new Set(((DOC && DOC.issues && DOC.issues.list) || []).map(x => x.id));
  const oldActs = new Set();
  ((DOC && DOC.carriers && DOC.carriers.list) || []).forEach(c => (c.actions || []).forEach(v => oldActs.add(c.id + "." + v.id)));
  /* 保存前的状态快照：用于识别「换手」，只有真的变化才发通知 */
  const before = DOC ? { tasks: snapTasks(DOC), issues: snapIssues(DOC), drills: snapDrills(DOC) } : null;
  const oldDoc = DOC;
  DOC = DOC ? mergeDoc(DOC, incoming) : incoming;
  enforceDelay(oldDoc, DOC, me);
  reconcileDoc(DOC);
  DOC.t = Date.now();
  ensureDir(); writeJson(STATE_FILE, DOC);
  broadcast();
  docWriter.kick();
  /* 新人新发的问题 / 诉求 → 立即邮件提醒导师、主管 */
  try {
    const fresh = ((DOC.issues && DOC.issues.list) || []).filter(x => !x.del && !oldIds.has(x.id) && findUser(x.who) && findUser(x.who).role === "newbie");
    if (fresh.length) notifyNewIssues(fresh);
  } catch (e) { console.error("[mail] issue", e.message); }
  /* 导师/主管给新人新派的任务 → 邮件提醒新人（站内提示由待办引擎的 new_task 自动生成） */
  try {
    const assigned = [];
    ((DOC.carriers && DOC.carriers.list) || []).filter(c => !c.del).forEach(c => (c.actions || []).forEach(v => {
      if (v.del || oldActs.has(c.id + "." + v.id)) return;
      const owner = findUser(v.owner || c.who);
      if (!owner || owner.role !== "newbie") return;
      const by = findUser(v.by);
      if (!by || by.role === "newbie") return;          // 新人自己建的任务不算「派任务」
      assigned.push({ ownerId: owner.id, carrierName: c.name, text: v.text || "", due: v.due || "" });
    }));
    if (assigned.length) notifyAssignedTasks(assigned);
  } catch (e) { console.error("[mail] assign", e.message); }
  /* 状态真的换了手：退回 / 通过 / 转派 / 协助闭环 / 演练评分 → 通知本人一次 */
  try { notifyHandoffs(before, DOC); } catch (e) { console.error("[mail] handoff", e.message); }
  res.json({ ok: true, doc: docForClient(me, DOC) });
});

/* ---------- 账号管理（仅超级管理员） ---------- */
function requireAdmin(req, res) {
  const me = tokenFromReq(req);
  if (!me) { res.status(401).json({ ok: false, msg: "未登录或会话失效" }); return null; }
  if (me.role !== "admin") { res.status(403).json({ ok: false, msg: "仅超级管理员可管理账号" }); return null; }
  return me;
}

app.get("/api/users", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ ok: true, teamPasscode: USERS.teamPasscode || "",
    users: (USERS.users || []).map(u => Object.assign(pubUser(u), { email: u.email || "", mentorId: u.mentorId || "", leadId: u.leadId || "",
      track: u.track || "", mailScopeMode: u.mailScopeMode || (u.role === "newbie" ? "self" : "custom"),
      mailTypes: Array.isArray(u.mailTypes) ? u.mailTypes.slice() : defaultMailTypes(u.role),
      mailScope: u.role === "newbie" ? [u.id] : (u.mailScope === "all" ? "all" : (Array.isArray(u.mailScope) ? u.mailScope.slice() : "all")),
      mailAuto: u.mailAuto !== false,
      inviteUrl: u.invite ? inviteUrl(u) : "" })) });
});

/* 团队口令（可选）：全组共用一个，开启后「选名字进入」需带上它；留空=完全免口令 */
app.post("/api/team_passcode", (req, res) => {
  const me = requireAdmin(req, res); if (!me) return;
  const np = String((req.body || {}).passcode || "").trim();
  if (np && (np.length < 3 || np.length > 20)) return res.status(400).json({ ok: false, msg: "团队口令请用 3–20 个字符（或留空表示不需要口令）" });
  USERS.teamPasscode = np; USERS.changed = true; saveUsers();
  res.json({ ok: true, needPasscode: !!np });
});

app.post("/api/users", (req, res) => {
  const me = requireAdmin(req, res); if (!me) return;
  const b = req.body || {};
  const username = String(b.username || "").trim().toLowerCase();
  const name = String(b.name || "").trim();
  const role = String(b.role || "").trim();
  const password = String(b.password || "");
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ ok: false, msg: "登录名需 3–20 位小写字母/数字/下划线" });
  if (!name) return res.status(400).json({ ok: false, msg: "请填写姓名" });
  if (ROLES.indexOf(role) < 0) return res.status(400).json({ ok: false, msg: "角色无效" });
  if (findByUsername(username)) return res.status(409).json({ ok: false, msg: "登录名已存在" });
  const salt = newSalt();
  const id = uid();
  const email = String(b.email || "").trim();
  if (email && !validEmail(email)) return res.status(400).json({ ok: false, msg: "邮箱格式不正确" });
  /* 新账号自带默认邮件订阅：新人只收自己的个人日报/周报；导师/主管默认「自动跟随团队关系」 */
  const track = role === "newbie" ? (validTrack(b.track) === "all" ? "" : validTrack(b.track)) : (validTrack(b.track) || "all");
  const subs = {
    email, mailTypes: defaultMailTypes(role), mailAuto: true, track,
    mailScopeMode: role === "newbie" ? "self" : "auto",
    mailScope: role === "newbie" ? [id] : [],
  };
  let u;
  if (password) {
    if (password.length < 4) return res.status(400).json({ ok: false, msg: "密码至少 4 位" });
    u = Object.assign({ id, username, name, role, salt, pass: hashPass(password, salt), active: true, activated: true, invite: null, mustReset: true, wecom: "", pwless: false, createdAt: Date.now() }, subs);
  } else {
    // 不设密码 → 生成邀请链接，由本人自己设密码（管理员无需记录任何口令）
    u = Object.assign({ id, username, name, role, salt, pass: "", active: true, activated: false, invite: newInvite(), mustReset: false, wecom: "", pwless: false, createdAt: Date.now() }, subs);
  }
  USERS.users.push(u); USERS.changed = true; applyAutoScopes(); saveUsers();
  res.json({ ok: true, user: Object.assign(pubUser(u), { inviteUrl: u.invite ? inviteUrl(u) : "", track: u.track,
    mailScopeMode: u.mailScopeMode, mailScope: u.mailScope }) });
});

/* ---------- 账号停用 / 删除前的数据交接 ----------
   一个人离开时，客户、任务、未闭环协助不能留在孤儿账号名下；
   要么明确转交给另一个人，要么直接拒绝操作并告诉管理员还差什么。 */
function userDataCounts(id) {
  const carriers = ((DOC && DOC.carriers && DOC.carriers.list) || []).filter(c => !c.del);
  const owns = carriers.filter(c => c.who === id).length;
  const openTasks = carriers.reduce((n, c) => n + (c.actions || [])
    .filter(v => !v.del && (v.st || 0) !== 2 && (v.owner || c.who) === id).length, 0);
  const openIssues = ((DOC && DOC.issues && DOC.issues.list) || [])
    .filter(x => !x.del && issueOpen(x) && x.who === id).length;
  const openTriggers = ((DOC && DOC.triggers && DOC.triggers.list) || [])
    .filter(x => !x.del && x.who === id && x.status !== "done").length;
  return { owns, openTasks, openIssues, openTriggers, total: owns + openTasks + openIssues + openTriggers };
}
function handoverTargetOf(u, toId) {
  if (!toId || !u) return null;
  const t = findUser(String(toId));
  if (!t || t.id === u.id || t.active === false) return null;
  if (u.role === "newbie" ? t.role !== "newbie" : t.role === "newbie") return null;
  return t;
}
function handoverUserData(id, toId) {
  if (!DOC || !toId || toId === id) return null;
  const to = findUser(toId);
  if (!to) return null;
  const now = Date.now();
  let cars = 0, tasks = 0, issues = 0, triggers = 0;
  ((DOC.carriers && DOC.carriers.list) || []).filter(c => !c.del).forEach(c => {
    if (c.who === id) { c.who = toId; c.updatedAt = now; cars++; }
    (c.actions || []).forEach(v => {
      if (!v.del && v.owner === id) { v.owner = ""; v.updatedAt = now; tasks++; }
    });
  });
  ((DOC.issues && DOC.issues.list) || []).filter(x => !x.del && issueOpen(x) && x.who === id).forEach(x => {
    x.who = toId; x.updatedAt = now;
    x.replies = x.replies || [];
    x.replies.push({ id: uid(), by: "system", at: now, text: `原责任人账号已停用/删除，协助转交给 ${to.name}。` });
    issues++;
  });
  /* 加练是个人训练任务，不转给别人；直接关闭并留痕 */
  ((DOC.triggers && DOC.triggers.list) || []).filter(x => !x.del && x.who === id && x.status !== "done").forEach(x => {
    x.who = ""; x.status = "cancelled";
    x.note = (x.note ? x.note + "；" : "") + "原责任人账号已停用/删除，加练关闭";
    x.updatedAt = now; triggers++;
  });
  if (DOC.plan) {
    ["confirm", "confirmHash", "confirmAt"].forEach(k => { if (DOC.plan[k]) delete DOC.plan[k][id]; });
  }
  DOC.carriers.t = now; DOC.issues.t = now;
  if (DOC.triggers) DOC.triggers.t = now;
  if (DOC.plan) DOC.plan.t = now;
  return { to: toId, toName: to.name, cars, tasks, issues, triggers };
}
function notifyHandover(ho, fromName) {
  if (!ho || !MAIL_ON) return;
  const u = findUser(ho.to);
  if (!u || !u.email) return;
  sendMail(`【转交】${fromName} 名下的记录已转到你这里`,
    `<p><b>${h(u.name)}</b>，原责任人「${h(fromName)}」的账号已停用 / 删除，以下记录已转给你：</p>
     <ul style="margin:6px 0 0 18px;padding:0;font-size:13px">
       <li>客户档案 ${ho.cars} 个</li><li>未闭环任务 ${ho.tasks} 个</li>
       <li>未关闭协助 ${ho.issues} 条</li><li>已关闭加练 ${ho.triggers} 条</li></ul>
     <p style="margin-top:8px">请打开工作台确认截止时间；有新进展及时更新，不要压着不动。</p>`,
    "任务转交后，待办会在你的首页出现。", { to: [u.email], kind: "handover", trigger: "account" }).catch(e => console.error("[mail] handover", e.message));
}

app.post("/api/user_update", (req, res) => {
  const me = requireAdmin(req, res); if (!me) return;
  const b = req.body || {};
  const u = findUser(String(b.id || ""));
  if (!u) return res.status(404).json({ ok: false, msg: "账号不存在" });
  if (b.name != null && String(b.name).trim()) u.name = String(b.name).trim();
  if (b.role != null && ROLES.indexOf(b.role) >= 0) {
    if (u.id === me.id && b.role !== "admin") return res.status(400).json({ ok: false, msg: "不能取消自己的超级管理员角色" });
    const oldRole = u.role;
    u.role = b.role;
    /* 角色变了就清理悬空关系，避免「已不是导师的人」还挂在新人名下 */
    if (oldRole !== b.role) dropDanglingRelation(u.id, b.role);
    if (u.role === "newbie") {
      u.mailScopeMode = "self"; u.mailScope = [u.id];
      if (u.track === "all") u.track = "";
    } else {
      if (u.mailScopeMode === "self") u.mailScopeMode = "auto";
      if (!u.track) u.track = "all";
    }
  }
  let handover = null;
  if (b.active != null) {
    if (u.id === me.id && !b.active) return res.status(400).json({ ok: false, msg: "不能停用当前登录账号" });
    if (b.active === false) {
      /* 停用前必须安排交接：否则客户/任务留在停用账号名下，谁都不会再收到提醒 */
      const counts = userDataCounts(u.id);
      const target = handoverTargetOf(u, String(b.handoverTo || ""));
      if (counts.total && !target) {
        return res.status(409).json({ ok: false, msg:
          `「${u.name}」名下还有 ${counts.owns} 个客户、${counts.openTasks} 个未闭环任务、${counts.openIssues} 条未关闭协助。\n` +
          "请选择一位接手的同事完成转交，再停用账号。" });
      }
      if (target) {
        handover = handoverUserData(u.id, target.id);
        if (u.role !== "newbie") {
          (USERS.users || []).forEach(n => {
            if (n.mentorId === u.id) n.mentorId = "";
            if (n.leadId === u.id) n.leadId = "";
          });
          applyAutoScopes();
        }
      }
    }
    u.active = !!b.active;
  }
  if (b.wecom != null) u.wecom = String(b.wecom).trim();
  if (b.track != null) {
    const t = validTrack(b.track);
    u.track = u.role === "newbie" ? (t === "all" ? "" : t) : (t || "all");
  }
  if (b.email != null) {
    const em = String(b.email).trim();
    if (em && !validEmail(em)) return res.status(400).json({ ok: false, msg: "邮箱格式不正确" });
    u.email = em;
  }
  /* 邮件范围：内容按角色固定，不可逐项勾选；这里只维护「关注哪些新人」与是否自动推送。
     新人固定本人；导师/主管默认全部新人，也可只勾自己带的几位。 */
  if (b.mailAuto != null) u.mailAuto = !!b.mailAuto;
  if (b.mailScopeMode != null) {
    const m = String(b.mailScopeMode);
    if (["auto", "custom"].indexOf(m) >= 0) u.mailScopeMode = u.role === "newbie" ? "self" : m;
  }
  if (b.mailScope != null) {
    if (u.role === "newbie") u.mailScope = [u.id];
    else if (b.mailScope === "all") u.mailScope = "all";
    else u.mailScope = (Array.isArray(b.mailScope) ? b.mailScope : []).map(String).filter(id => findUser(id));
  }
  /* 直属导师 / 直属主管：只影响「提醒邮件发给谁」，不改变任何业务数据 */
  if (b.mentorId != null) u.mentorId = String(b.mentorId).trim();
  if (b.leadId != null) u.leadId = String(b.leadId).trim();
  /* 转岗后保持订阅合法：新人只看自己；转为导师/主管时范围回到全部新人 */
  if (u.role === "newbie") u.mailScope = [u.id];
  if (u.role !== "newbie" && Array.isArray(u.mailScope) && u.mailScope.length === 1 && u.mailScope[0] === u.id) u.mailScope = "all";
  if (b.password != null && String(b.password).length) {
    const np = String(b.password);
    if (np.length < 4) return res.status(400).json({ ok: false, msg: "密码至少 4 位" });
    u.salt = newSalt(); u.pass = hashPass(np, u.salt); u.activated = true; u.invite = null; u.mustReset = true;
  }
  applyAutoScopes();
  USERS.changed = true; saveUsers();
  if (handover) {
    persistDoc();
    notifyHandover(handover, u.name);
  }
  res.json({ ok: true, handover, user: Object.assign(pubUser(u), { inviteUrl: u.invite ? inviteUrl(u) : "",
    track: u.track || "", mailScopeMode: u.mailScopeMode || "custom",
    mailScope: u.role === "newbie" ? [u.id] : (u.mailScope === "all" ? "all" : (Array.isArray(u.mailScope) ? u.mailScope.slice() : [])) }) });
});

/* 重新生成邀请链接（等于重置：本人再次设密码即可，无需管理员记口令） */
app.post("/api/user_invite", (req, res) => {
  const me = requireAdmin(req, res); if (!me) return;
  const u = findUser(String((req.body || {}).id || ""));
  if (!u) return res.status(404).json({ ok: false, msg: "账号不存在" });
  if (u.id === me.id) return res.status(400).json({ ok: false, msg: "不能对自己生成邀请链接，请直接用「改密码」" });
  u.invite = newInvite(); u.activated = false; u.pass = "";
  USERS.changed = true; saveUsers();
  res.json({ ok: true, user: Object.assign(pubUser(u), { inviteUrl: inviteUrl(u) }) });
});

app.post("/api/user_delete", (req, res) => {
  const me = requireAdmin(req, res); if (!me) return;
  const id = String(req.body && req.body.id || "");
  if (id === me.id) return res.status(400).json({ ok: false, msg: "不能删除当前登录账号" });
  const u = findUser(id);
  if (!u) return res.status(404).json({ ok: false, msg: "账号不存在" });
  if (u.role === "admin" && (USERS.users || []).filter(x => x.role === "admin").length <= 1)
    return res.status(400).json({ ok: false, msg: "至少保留一个超级管理员" });
  /* 删人不删业务：名下还有客户/未闭环任务/未关闭协助时直接拒绝，
     否则这些数据会变成谁提醒不到、谁也算不清的孤儿。 */
  const counts = userDataCounts(id);
  const target = handoverTargetOf(u, String((req.body && req.body.handoverTo) || ""));
  if (counts.total && !target) {
    return res.status(409).json({ ok: false, msg:
      `该账号名下还有 ${counts.owns} 个客户、${counts.openTasks} 个未闭环任务、${counts.openIssues} 条未关闭协助。\n` +
      "请选择一位接手的同事完成转交，再删除账号。" });
  }
  const handover = target ? handoverUserData(id, target.id) : null;
  const fromName = u.name;
  USERS.users = USERS.users.filter(x => x.id !== id);
  /* 删人后清理悬空关系，避免新人还挂在一个已不存在的导师/主管名下 */
  (USERS.users || []).forEach(n => {
    if (n.mentorId === id) n.mentorId = "";
    if (n.leadId === id) n.leadId = "";
  });
  applyAutoScopes();
  USERS.changed = true; saveUsers();
  if (handover) { persistDoc(); notifyHandover(handover, fromName); }
  res.json({ ok: true, handover });
});

/* ---------- 团队关系：一张表维护「新人 → 业务线 / 直属导师 / 直属主管」 ----------
   只写关系字段；导师/主管若是「自动跟随关系」，同步重算收件范围。
   「自定义」范围的账号完全不受影响，历史配置不会被覆盖。 */
app.post("/api/team_relations", (req, res) => {
  const me = requireAdmin(req, res); if (!me) return;
  const b = req.body || {};
  let n = 0;
  /* autoIds：把这些导师/主管切到「自动跟随关系」（可选） */
  (Array.isArray(b.autoIds) ? b.autoIds : []).map(String).forEach(id => {
    const u = findUser(id);
    if (u && u.role !== "newbie") { u.mailScopeMode = "auto"; n++; }
  });
  (Array.isArray(b.items) ? b.items : []).forEach(it => {
    const u = findUser(String((it && it.id) || ""));
    if (!u || u.role !== "newbie") return;
    if (it.track != null) { const t = validTrack(it.track); u.track = t === "all" ? "" : t; n++; }
    if (it.mentorId != null) {
      const m = findUser(String(it.mentorId || ""));
      u.mentorId = (m && m.role === "mentor" && m.active !== false) ? m.id : "";
      n++;
    }
    if (it.leadId != null) {
      const l = findUser(String(it.leadId || ""));
      u.leadId = (l && l.role === "lead" && l.active !== false) ? l.id : "";
      n++;
    }
  });
  applyAutoScopes();
  USERS.changed = true; saveUsers();
  res.json({ ok: true, changed: n });
});

/* 本人改密码（免口令用户无需原密码，直接补设一个密码以便换设备登录） */
app.post("/api/passwd", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  const b = req.body || {};
  if (!me.pwless && hashPass(String(b.oldPassword || ""), me.salt) !== me.pass) return res.status(401).json({ ok: false, msg: "原密码不正确" });
  const np = String(b.newPassword || "");
  if (np.length < 4) return res.status(400).json({ ok: false, msg: "新密码至少 4 位" });
  me.salt = newSalt(); me.pass = hashPass(np, me.salt); me.mustReset = false; me.pwless = false;
  USERS.changed = true; saveUsers();
  res.json({ ok: true, token: userToken(me) });
});

/* ---------- 邮件通知：状态 / 测试 / 立即发送日报（导师、主管、超管可用） ---------- */
function requireStaff(req, res) {
  const me = tokenFromReq(req);
  if (!me) { res.status(401).json({ ok: false, msg: "未登录或会话失效" }); return null; }
  if (["lead", "mentor", "admin"].indexOf(me.role) < 0) { res.status(403).json({ ok: false, msg: "仅导师 / 主管 / 超管可用" }); return null; }
  return me;
}

/* =====================================================================
   平台 AI 判断层（只读）
   · 读全量数据 → 编译快照 → 模型给判断 → 校验闸门 → 落盘
   · 不做任何写操作：不改任务、不改评价、不改风险灯、不发邮件
   · 没配模型 / 模型超时 / 输出不合格，都自动退化成规则版，页面不空白
   ===================================================================== */
const BRAIN_FILE = path.join(DATA_DIR, "brain_state.json");
const BRAIN_TTL_MS = +(process.env.BRAIN_TTL_MS || 6 * 3600000);
const brainSnap = require("./brain/snapshot");
const brainThink = require("./brain/think");
const brainVerify = require("./brain/verify");
const brainFallback = require("./brain/fallback");

let BRAIN = readJson(BRAIN_FILE, null);
let brainInFlight = null;
let brainLastAt = 0;

function brainBuildSnap(day, newbieIds) {
  const S = snapshot();
  return brainSnap.build({
    day, users: USERS.users || [], S, newbieIds: newbieIds || null,
    helpers: { userStats, riskOf, tasksOf, taskOpen, taskOverDays, waitDays, carNext, bjKey },
  });
}
/* ---------- AI 事实 diff：今天和昨天比，变了什么 ----------
   dayStats 只存每天最后一次算出的汇总，保留最近 40 天；用于「红灯 +2 / 待验收 -1」这种真实变化。 */
function recordDayStats(day, counts) {
  const s = USERS.dayStats = USERS.dayStats || {};
  const next = { red: counts.red || 0, yellow: counts.yellow || 0, total: counts.total || 0,
    review: counts.accept || 0, newToday: counts.newToday || 0, updatedAt: Date.now() };
  const cur = s[day];
  if (!cur || cur.red !== next.red || cur.yellow !== next.yellow || cur.total !== next.total ||
      cur.review !== next.review || cur.newToday !== next.newToday) {
    s[day] = next;
    const keys = Object.keys(s).sort();
    keys.slice(0, Math.max(0, keys.length - 40)).forEach(k => delete s[k]);
    USERS.changed = true; saveUsers();
  }
}
function dayStatsDelta(day, counts) {
  const s = USERS.dayStats || {};
  /* counts 缺省时用当天已记录的汇总兜底：AI 卡片的调用方没有 counts，
     直接读 undefined 会抛异常，而 Express 4 不会捕获 async 路由里的异常，
     整个实例会被拖成 502。当天还没有汇总时不做对比，避免显示出 -3 这种假变化。 */
  const cur = counts || s[day] || null;
  const prev = Object.keys(s).filter(k => k < day).sort().pop() || "";
  const p = prev ? s[prev] : null;
  const delta = {};
  const comparable = !!(p && cur);
  if (comparable) ["red", "yellow", "total", "review", "newToday"].forEach(k => { delta[k] = (cur[k] || 0) - (p[k] || 0); });
  return { prevDay: prev, delta, hasPrev: comparable };
}
/* ---------- AI 反馈闭环：导师标记「有用/没用」，重复没用的类型自动降权 ---------- */
function brainFeedbackStats(me) {
  const list = ((DOC && DOC.brainFeedback && DOC.brainFeedback.list) || [])
    .filter(x => !x.del && (!me || x.by === me.id));
  const cut = Date.now() - 14 * 864e5;
  const recent = list.filter(x => toMs(x.at) >= cut);
  const byType = {};
  recent.forEach(x => {
    const t = byType[x.type] = byType[x.type] || { useful: 0, useless: 0 };
    if (x.verdict === "useful") t.useful++; else t.useless++;
  });
  const demote = {};
  Object.keys(byType).forEach(t => {
    if (byType[t].useless >= 2 && byType[t].useless > byType[t].useful) demote[t] = byType[t].useless;
  });
  return { total: recent.length, byType, demote, last: recent.slice(-3).map(x => ({ type: x.type, verdict: x.verdict, at: x.at })) };
}
/* 模型版 / 规则版共用：给不同角色返回各自范围（超管=全量，导师/主管=名下新人） */
const BRAIN_SCOPED = {};
function decorateBrain(b, me, scopeIds) {
  if (!b) return null;
  const day = bjKey(Date.now());
  const since = dayStartMs(day) - 864e5;
  return Object.assign({}, b, {
    diff: factDiff(scopeIds === null ? null : scopeIds, since, Date.now()),
    statsDelta: dayStatsDelta(day),
    feedback: brainFeedbackStats(me),
  });
}
async function brainFor(me, force) {
  const day = bjKey(Date.now());
  if (!me || me.role === "admin") {
    let b = (force && !brainInFlight) ? await runBrain("manual:refresh") : BRAIN;
    if (!b || Date.now() - (b.asOf || 0) > BRAIN_TTL_MS) {
      if (!brainInFlight && Date.now() - brainLastAt > 60000) b = await runBrain("auto:view");
    }
    return decorateBrain(b || null, me, null);
  }
  const scope = autoScopeFor(me);
  const key = scope.slice().sort().join(",");
  const hit = BRAIN_SCOPED[me.id];
  if (!force && hit && hit.key === key && Date.now() - hit.t < BRAIN_TTL_MS) return decorateBrain(hit.data, me, scope);
  const snap = brainBuildSnap(day, scope);
  const data = brainFallback.build(snap);
  const out = Object.assign({ v: 1, asOf: Date.now(), day, source: "rules", model: "", trigger: "scoped",
    team: snap.team, refs: snap.refs, scoped: true, scopeCount: scope.length }, data);
  BRAIN_SCOPED[me.id] = { t: Date.now(), key, data: out };
  return decorateBrain(out, me, scope);
}

async function runBrain(trigger) {
  if (brainInFlight) return brainInFlight;
  brainLastAt = Date.now();
  const day = bjKey(Date.now());
  brainInFlight = (async () => {
    const snap = brainBuildSnap(day);
    let data = null, source = "rules", model = "";
    if (brainThink.enabled()) {
      try {
        const r = await brainThink.think(snap);
        const v = brainVerify.verify(r.raw, snap);
        if (v && v.data && v.data.focus.length) { data = v.data; source = "model"; model = r.model; }
        else console.log("[brain] 模型输出未通过校验，本轮改用规则版");
      } catch (e) { console.log("[brain] 模型不可用：" + e.message); }
    }
    if (!data) { data = brainFallback.build(snap); source = "rules"; }
    BRAIN = Object.assign({ v: 1, asOf: Date.now(), day, source, model, trigger, team: snap.team, refs: snap.refs }, data);
    try { writeJson(BRAIN_FILE, BRAIN); } catch (e) { console.log("[brain] 落盘失败：" + e.message); }
    return BRAIN;
  })().catch(e => { console.log("[brain] 运行失败：" + e.message); return BRAIN; })
    .finally(() => { brainInFlight = null; });
  return brainInFlight;
}

/* 后台兜底刷新：实例醒着时每 30 分钟看一次，过期才重算（免费实例休眠时靠访问触发） */
function startBrainTimer() {
  setInterval(() => {
    try {
      if (brainInFlight) return;
      if (Date.now() - ((BRAIN && BRAIN.asOf) || 0) < BRAIN_TTL_MS) return;
      const hasStaff = (USERS.users || []).some(u => ["lead", "mentor", "admin"].indexOf(u.role) >= 0 && u.active !== false);
      if (!hasStaff) return;
      runBrain("timer");
    } catch (e) {}
  }, 30 * 60000);
}

/* 待办扫描独立于 AI：AI 有 6 小时缓存会提前 return，自动升级不能跟着停。 */
function startAttentionTimer() {
  const tick = () => { runAttentionScan("timer").catch(e => console.error("[attention]", e.message)); };
  setInterval(tick, 30 * 60000);
  setTimeout(tick, 90 * 1000);
}

app.get("/api/brain_latest", async (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  const stale = !BRAIN || Date.now() - (BRAIN.asOf || 0) > BRAIN_TTL_MS;
  /* 超管看全量判断：绝不在请求里等模型。没有缓存就先返回「生成中」，
     后台算完前端再取；否则冷启动/模型慢时会把整个页面拖成 502。 */
  try {
    let brain = null;
    if (me.role === "admin") {
      if (stale && !brainInFlight && Date.now() - brainLastAt > 60000) runBrain("auto:view");
      brain = BRAIN ? decorateBrain(BRAIN, me, null) : null;
    } else {
      brain = await brainFor(me, false);
    }
    res.json({
      ok: true, brain, running: !!brainInFlight || (me.role === "admin" && !BRAIN), stale,
      enabled: brainThink.enabled(), model: brainThink.modelName(), ttl: BRAIN_TTL_MS,
      day: bjKey(Date.now()),
    });
  } catch (e) {
    /* 兜底：这条路由出任何异常都只返回 500，不能让整个实例挂掉 */
    console.error("[brain] latest", e && e.stack || e);
    if (!res.headersSent) res.status(500).json({ ok: false, msg: "AI 判断生成失败" });
  }
});

app.post("/api/brain_run", async (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  /* 手动重算也设上限：模型慢时先告诉前端「还在算」，由前端继续轮询 */
  const b = await Promise.race([
    brainFor(me, true),
    new Promise(r => setTimeout(() => r(null), 20000)),
  ]);
  res.json({ ok: true, brain: b || BRAIN || null, running: !!brainInFlight,
    enabled: brainThink.enabled(), model: brainThink.modelName() });
});

/* 导师/主管对 AI 判断的反馈：有用 / 没用。
   连续两次以上「没用」的待办类型会自动降低排序（不改业务数据，只影响提醒顺序）。 */
app.post("/api/brain_feedback", (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  const b = req.body || {};
  const type = String(b.type || "").slice(0, 40);
  if (!/^[a-z_]{2,40}$/.test(type)) return res.status(400).json({ ok: false, msg: "反馈类型不正确" });
  if (!DOC) DOC = emptyDoc();
  DOC.brainFeedback = DOC.brainFeedback || { t: 0, list: [] };
  DOC.brainFeedback.list.push({
    id: uid(), by: me.id, type, verdict: b.verdict === "useful" ? "useful" : "useless",
    note: String(b.note || "").slice(0, 200), day: bjKey(Date.now()), at: Date.now(), updatedAt: Date.now(),
  });
  DOC.brainFeedback.list = DOC.brainFeedback.list.slice(-300);
  DOC.brainFeedback.t = Date.now();
  persistDoc();
  res.json({ ok: true, stats: brainFeedbackStats(me) });
});

app.get("/api/mail_status", (req, res) => {
  if (!requireStaff(req, res)) return;
  const cfg = getMailCfg();
  const st = mailState();
  const today = bjKey(Date.now());
  const withWeekly = isWeeklyDay(today);
  const sentToday = (st.sentTo && st.sentTo[today]) || [];
  const targets = digestSubscribers(withWeekly).map(t => t.email);
  res.json({ ok: true, enabled: MAIL_ON, channel: MAIL_CHANNEL, smtpHost: SMTP_ON ? SMTP_HOST : "", smtpUser: SMTP_ON ? SMTP_USER : "",
    from: MAIL_FROM, replyTo: MAIL_REPLY_TO, to: MAIL_SAFE_TO ? [MAIL_SAFE_TO] : mailTo(), reportHour: cfg.reportHour,
    safeTo: MAIL_SAFE_TO, mode: "changes",
    lastSent: MS.lastSent || 0, lastReport: MS.lastReport || "", today,
    schedule: { hour: cfg.reportHour, weekday: WEEKLY_WEEKDAY, weekdayName: "周五", timezone: "北京时间" },
    todayState: {
      isWorkday: [0, 6].indexOf(bj(today).getUTCDay()) < 0,
      isWeeklyDay: withWeekly,
      done: st.lastDigest === today
        || (!withWeekly && (st.lastDaily === today || st.lastPersonal === today || st.lastRisk === today))
        || (withWeekly && (st.weeklyDay === today || st.lastWeekly === today)),
      sentTo: sentToday,
      pending: targets.filter(e => sentToday.map(x => x.toLowerCase()).indexOf(e.toLowerCase()) < 0),
      tries: (st.tries && st.tries[today]) || 0,
      lastFail: st.lastFail && st.lastFail.day === today ? st.lastFail : null,
    },
    log: recentMailLog(30), health: mailHealth() });
});
app.post("/api/mail_test", async (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  /* 测试只发给操作人自己，避免打扰其他导师/主管/新人；也支持显式传 to */
  const b = req.body || {};
  const ask = (Array.isArray(b.to) ? b.to : String(b.to || "").split(",")).map(x => String(x).trim()).filter(validEmail);
  const self = validEmail(me.email) ? me.email : "";
  /* 测试收件人保护开启时，默认就发给测试邮箱，避免因为操作人没填邮箱而无法验证 */
  const to = ask.length ? ask : (self ? [self] : (MAIL_SAFE_TO ? [MAIL_SAFE_TO] : []));
  if (!to.length) return res.status(400).json({ ok: false, msg: "你的账号还没填邮箱，无法给自己发测试邮件（也可以手动填一个收件邮箱）" });
  const r = await sendMail("【测试】Q4 工作台邮件通知链路已连通",
    `<p>这是一封测试邮件。</p><p>收到它说明邮件通道（QQ 邮箱 SMTP / Resend）、发件人、收件人都已配置正确。</p>
     <p style="color:#5C6772;font-size:13px">后续工作日 ${getMailCfg().reportHour}:00 给导师/主管一封「每位新人今日进展 + 未闭环 + 闭环时长」；夜间 21:00–08:00 不发事件邮件；周五附本周周报。</p>`,
    "测试邮件 · 手动触发", { to, kind: "test", trigger: "manual" });
  res.status(r.ok ? 200 : 400).json(r);
});
app.post("/api/mail_report", async (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  /* 可选 ?day=YYYY-MM-DD 补发指定某天；?to=邮箱 只发给该邮箱（验证用，不影响其他人）；
     ?force=1 忽略「今日已发」强制重发。默认发给全部自动订阅账号。 */
  const day = String(req.query.day || "");
  const theDay = /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : bjKey(Date.now());
  const bodyTo = (req.body && req.body.to) || "";
  const toList = (Array.isArray(bodyTo) ? bodyTo : String(bodyTo || "").split(",")).map(x => String(x).trim().toLowerCase()).filter(validEmail);
  /* ?self=1：只发给操作人自己，用于验证，不打扰其他人 */
  const selfOnly = String(req.query.self || "") === "1" && validEmail(me.email);
  const onlyTo = toList[0] || (selfOnly ? me.email : "");
  const force = String(req.query.force || "") === "1" || !!onlyTo;
  /* ?weekly=1：只补发本周周报（用于周五升级当天漏发、或单独补发） */
  const weeklyOnly = String(req.query.weekly || "") === "1";
  const r = await runScheduled(theDay, { force, onlyTo, trigger: onlyTo ? "manual-test" : "manual",
    onlyTypes: weeklyOnly ? ["weekly"] : null });
  res.status(r.ok ? 200 : 400).json(r);
});

/* ---------- 导师评价：日评价 / 周评价两条线 ----------
   · 日评价 → 下一封日报用；周评价 → 下一封周报用；
   · 每条独立留痕，可单独编辑 / 删除，不再用「覆盖 + 历史版本」那套；
   · 旧版单条 mentorNext 作为兼容兜底（没有对应类型的新评价时继续用它，
     不需要数据迁移，也不会把老数据丢掉）。 */
const NEXT_MAX = 600, NEXT_KEEP = 40;
function evalsOf(u) {
  if (Array.isArray(u.mentorEvals)) return u.mentorEvals;
  if (String(u.mentorNext || "").trim()) {
    return [{ id: "legacy", kind: "daily", text: u.mentorNext, by: u.mentorNextBy || "", at: u.mentorNextAt || 0, legacy: true }];
  }
  return [];
}
function latestEval(u, kind) {
  const list = evalsOf(u).filter(e => !kind || e.kind === kind);
  if (!list.length) return null;
  return list.slice().sort((a, b) => (b.at || 0) - (a.at || 0))[0];
}
function latestEvalText(u, kind) {
  const e = (kind && latestEval(u, kind)) || latestEval(u, "");
  return e ? String(e.text || "") : "";
}
/* 只认最近 N 天的评价：导师不更新时，旧评价不再天天挂在邮件里 */
function latestEvalRecent(u, kind, days) {
  const cut = Date.now() - (days || 7) * 86400000;
  const list = evalsOf(u)
    .filter(e => (!kind || e.kind === kind) && toMs(e.at) >= cut)
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  return list.length ? String(list[0].text || "") : "";
}
/* 没有新评价时的 AI 兜底：只引用 AI 判断里已有的结论，不另写一套规则 */
function aiEvalLines(u) {
  const f = ((BRAIN && BRAIN.focus) || []).filter(x => x.name === u.name)[0];
  if (!f) return [];
  return [String(f.verdict || "").trim()].concat((f.next || []).slice(0, 2)).filter(Boolean);
}
function evalPayload(u) {
  return evalsOf(u).slice().sort((a, b) => (b.at || 0) - (a.at || 0)).map(e => ({
    id: e.id || "", kind: e.kind === "weekly" ? "weekly" : "daily",
    text: e.text || "", by: e.by || "", at: e.at || 0, legacy: !!e.legacy,
  }));
}
app.get("/api/next_steps", (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  const scope = me.role === "admin" ? null : new Set(autoScopeFor(me));
  const map = {};
  (USERS.users || []).filter(u => u.role === "newbie").filter(u => !scope || scope.has(u.id)).forEach(u => { map[u.id] = { evals: evalPayload(u) }; });
  res.json({ ok: true, map });
});
app.post("/api/next_steps", (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  const b = req.body || {};
  const u = findUser(String(b.id || ""));
  if (!u || u.role !== "newbie") return res.status(404).json({ ok: false, msg: "新人账号不存在" });
  if (me.role !== "admin" && autoScopeFor(me).indexOf(u.id) < 0) {
    return res.status(403).json({ ok: false, msg: "只能评价自己名下的新人" });
  }
  const op = String(b.op || "add");
  const list = Array.isArray(u.mentorEvals) ? u.mentorEvals.slice() : [];
  const text = String(b.text || "").trim().slice(0, NEXT_MAX);
  if (op === "add") {
    if (!text) return res.status(400).json({ ok: false, msg: "评价内容不能为空" });
    list.push({ id: uid(), kind: b.kind === "weekly" ? "weekly" : "daily", text, by: me.id, at: Date.now() });
    u.mentorEvals = list.slice(-NEXT_KEEP);
  } else if (op === "update") {
    if (!text) return res.status(400).json({ ok: false, msg: "评价内容不能为空" });
    const eid = String(b.evalId || "");
    if (eid === "legacy") { u.mentorNext = text; u.mentorNextBy = me.id; u.mentorNextAt = Date.now(); }
    else {
      const e = list.find(x => x.id === eid);
      if (!e) return res.status(404).json({ ok: false, msg: "评价不存在" });
      e.text = text; e.by = me.id; e.at = Date.now();
      u.mentorEvals = list;
    }
  } else if (op === "del") {
    const eid = String(b.evalId || "");
    if (eid === "legacy") { u.mentorNext = ""; u.mentorNextBy = ""; u.mentorNextAt = 0; }
    else u.mentorEvals = list.filter(x => x.id !== eid);
  } else {
    return res.status(400).json({ ok: false, msg: "不支持的操作" });
  }
  USERS.changed = true; saveUsers();
  res.json({ ok: true, evals: evalPayload(u) });
});
/* 本人读取：新人也能在自己首页看到最新的导师评价（不必等邮件） */
app.get("/api/my_next_steps", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  const e = me.role === "newbie" ? latestEval(me, "") : null;
  if (!e) return res.json({ ok: true, text: "", byName: "", at: 0, kind: "" });
  const by = findUser(e.by);
  res.json({ ok: true, text: e.text, byName: by ? by.name : "", at: e.at || 0, kind: e.kind || "" });
});

/* ---------- 风险汇总：页面 / 日报 / AI 共用同一套口径 ----------
   以前「把控 → 里程碑与预警」是前端自己写死的 5 条规则，和日报、AI 判断用的
   riskOf() 是两套口径 —— 于是日报里写着「客户跟进逾期」，页面上却看不到。
   现在全部由这里输出，前端只负责展示，不再自己算一套。 */
function customerRisks(u, S, day) {
  const out = [];
  S.carriers.filter(c => c.who === u.id).forEach(c => {
    const acts = (c.actions || []).filter(v => !v.del);
    const open = acts.filter(taskOpen);
    const over = open.filter(v => taskOverDays(v, day) >= 1)
      .sort((a, b) => taskOverDays(b, day) - taskOverDays(a, day));
    const next = carNext(c);
    const goalAt = String(c.goalAt || "").slice(0, 10);
    const touch = Math.max(toMs(c.updatedAt), ...acts.map(v => toMs(v.updatedAt)));
    const idle = waitDays(touch || c.createdAt);
    const push = (lv, msg) => out.push({ car: c.name, lv, msg });
    if (!acts.length) push("yellow", "只有客户档案，还没有任务 / 项目");
    if (!next) push("yellow", "未设下次跟进日");
    if (!goalAt) push("yellow", "未设阶段目标完成日");
    if (over.length) push("red", `${over.length} 项任务超期，最长 ${taskOverDays(over[0], day)} 天：${String(over[0].text || "").slice(0, 30)}`);
    const noDue = open.filter(v => !String(v.due || "").trim());
    if (noDue.length) push("yellow", `${noDue.length} 项未闭环任务没有截止日`);
    const stale = open.filter(v => v.cfm !== 3 && waitDays(v.updatedAt) >= 7);
    if (stale.length && !over.length) push("yellow", `${stale.length} 项任务 7 天以上没更新`);
    if (idle >= 7 && acts.length) push("yellow", `客户 ${idle} 天没有新进展`);
  });
  return out;
}
app.get("/api/risk", (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  const S = snapshot();
  const day = bjKey(Date.now());
  const scope = me.role === "admin" ? null : new Set(autoScopeFor(me));
  const people = {};
  let red = 0, yellow = 0, green = 0;
  (USERS.users || []).filter(u => u.role === "newbie" && u.active).filter(u => !scope || scope.has(u.id)).forEach(u => {
    const s = userStats(u, [day], S);
    const r = riskOf(u, S, s, day);
    if (r.level === "red") red++; else if (r.level === "yellow") yellow++; else green++;
    people[u.id] = { name: u.name, level: r.level, red: r.red, yellow: r.yellow,
      customers: customerRisks(u, S, day), idleDays: r.idle };
  });
  res.json({ ok: true, day, team: { total: red + yellow + green, red, yellow, green }, people });
});

/* ---------- 节点状态机 ----------
   not_started → learning → quiz_done → applied → reviewed
   前四步由真实动作推导（打开节点 / 交卷 / 打卡），reviewed 由导师显式确认；
   nodeState 只存显式确认与历史，不复制打卡 / 小测数据，避免两套口径。 */
const NODE_STATE_TEXT = { not_started: "未开始", learning: "学习中", quiz_done: "待打卡", applied: "已通关", reviewed: "已复盘" };
function nodeRecOf(who, nodeId) {
  return (((DOC && DOC.nodeState && DOC.nodeState.list) || [])
    .filter(x => !x.del && x.who === who && x.nodeId === nodeId)[0]) || null;
}
function nodeDerived(who, nodeId) {
  const rec = nodeRecOf(who, nodeId);
  const cks = ((DOC && DOC.checkins && DOC.checkins.list) || []).filter(x => !x.del && x.who === who && x.nodeId === nodeId);
  const qzs = ((DOC && DOC.quiz && DOC.quiz.list) || []).filter(x => !x.del && x.who === who && x.nodeId === nodeId && x.status === "done" && (+x.total) > 0);
  const hasCheckin = cks.length > 0;
  /* 旧版把成绩直接写在打卡记录里（total>0），迁移前也必须算「已交卷」，
     否则老节点会被误判成学习中，还会多报“节点卡住”。 */
  const quizDone = qzs.length > 0 || cks.some(x => (+x.total) > 0);
  let state = "not_started";
  if (rec && rec.state === "learning") state = "learning";   // 打开过节点也算「学习中」
  if (hasCheckin) state = "learning";
  if (quizDone) state = "quiz_done";
  if (hasCheckin && quizDone) state = "applied";
  if (state === "applied" && rec && rec.state === "reviewed") state = "reviewed";
  const times = cks.map(x => toMs(x.createdAt))
    .concat(qzs.map(x => toMs(x.finishedAt || x.updatedAt || x.createdAt))).filter(Boolean);
  const startedAt = times.length ? Math.min(...times) : (rec ? toMs(rec.at) : 0);
  return { state, hasCheckin, quizDone, rec, startedAt };
}
function writeNodeState(who, nodeId, to, by, note) {
  const d = nodeDerived(who, nodeId);
  if (d.state === to) return d.state;
  if (!DOC) DOC = emptyDoc();
  DOC.nodeState = DOC.nodeState || { t: 0, list: [] };
  let rec = nodeRecOf(who, nodeId);
  const now = Date.now();
  if (!rec) {
    rec = { id: who + "|" + nodeId, who, nodeId, state: to, createdAt: now, history: [] };
    DOC.nodeState.list.push(rec);
  }
  rec.history = (rec.history || []).concat([{ from: d.state, to, by, at: now, note: String(note || "").slice(0, 200) }]).slice(-30);
  rec.state = to; rec.by = by; rec.at = now; rec.updatedAt = now;
  DOC.nodeState.t = now;
  return to;
}
/* 卡在同一节点太久：学了/考了却一直没通关，提醒本人和导师 */
function nodeStuckOf(who) {
  const ids = new Set();
  ((DOC && DOC.checkins && DOC.checkins.list) || []).forEach(x => { if (!x.del && x.who === who && x.nodeId) ids.add(x.nodeId); });
  ((DOC && DOC.quiz && DOC.quiz.list) || []).forEach(x => { if (!x.del && x.who === who && x.nodeId && x.status === "done") ids.add(x.nodeId); });
  let worst = null;
  ids.forEach(nid => {
    const d = nodeDerived(who, nid);
    if (d.state !== "learning" && d.state !== "quiz_done") return;
    const days = waitDays(d.startedAt || Date.now());
    if (days >= 7 && (!worst || days > worst.days)) {
      worst = { who, nodeId: nid, title: nodeTitle(nid), state: d.state, days, since: d.startedAt };
    }
  });
  return worst;
}
app.post("/api/node/state", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录" });
  const b = req.body || {};
  const nodeId = String(b.nodeId || "");
  const to = String(b.to || "");
  const who = me.role === "newbie" ? me.id : String(b.who || "");
  const u = findUser(who);
  if (!u || u.role !== "newbie") return res.status(400).json({ ok: false, msg: "新人账号不存在" });
  if (me.role !== "newbie" && !isStaffRole(me)) return res.status(403).json({ ok: false, msg: "没有权限" });
  if (!bankNode(nodeId)) return res.status(404).json({ ok: false, msg: "节点不存在" });
  if (["learning", "quiz_done", "applied", "reviewed"].indexOf(to) < 0) return res.status(400).json({ ok: false, msg: "不支持的状态" });
  if (!DOC) DOC = emptyDoc();
  const d = nodeDerived(who, nodeId);
  if (me.role === "newbie") {
    if (["learning", "quiz_done", "applied"].indexOf(to) < 0) return res.status(403).json({ ok: false, msg: "只能更新自己的学习状态" });
    if (to === "quiz_done" && !d.quizDone) return res.status(409).json({ ok: false, msg: "还没有交卷，不能标记待打卡" });
    if (to === "applied" && !(d.quizDone && d.hasCheckin)) return res.status(409).json({ ok: false, msg: "需要先交卷并完成打卡" });
    /* 打开节点只推进「未开始 → 学习中」，不允许把已交卷/已通关的节点降级 */
    if (to === "learning" && d.state !== "not_started" && d.state !== "learning") {
      return res.json({ ok: true, state: d.state, noop: true });
    }
  } else {
    if (["reviewed", "applied"].indexOf(to) < 0) return res.status(400).json({ ok: false, msg: "导师只能确认复盘或撤销复盘" });
    if (to === "reviewed" && d.state !== "applied") return res.status(409).json({ ok: false, msg: "还没通关（交卷 + 打卡），不能标记已复盘" });
    if (to === "applied" && d.state !== "reviewed") return res.json({ ok: true, state: d.state, noop: true });
  }
  writeNodeState(who, nodeId, to, me.id, b.note || "");
  persistDoc();
  const after = nodeDerived(who, nodeId);
  res.json({ ok: true, state: after.state, history: (nodeRecOf(who, nodeId) || {}).history || [] });
});

/* ---------- 统一待办引擎：首页 / 把控队列 / 自动升级 共用这一份结果 ----------
   规则在 engine/attention.js；这里只负责把 DOC 里的数据整理成引擎输入。
   新增规则必须加到引擎里，禁止在页面或邮件里再写一套判断。 */
function attentionPayload(me) {
  const S = snapshot();
  const now = Date.now(), day = bjKey(now);
  const users = (USERS.users || []).filter(u => u.active !== false);
  const newbies = users.filter(u => u.role === "newbie");
  const people = users.map(u => ({ id: u.id, name: u.name, role: u.role, mentorId: u.mentorId || "", leadId: u.leadId || "" }));

  const tasks = [];
  S.carriers.forEach(c => (c.actions || []).filter(v => !v.del).forEach(v => tasks.push({
    key: c.id + "." + v.id, actionId: v.id, carrierId: c.id, carrierName: c.name,
    ownerId: v.owner || c.who, text: v.text || "", kind: v.kind || "任务", due: v.due || "",
    st: v.st || 0, cfm: v.cfm || 0, by: v.by || "",
    state: v.state || "", holder: v.holder || "", delay: v.delay || null, hold: v.hold || null,
    createdAt: v.createdAt || 0, updatedAt: v.updatedAt || 0,
    logs: (v.log || []).filter(l => !l.del).map(l => ({ by: l.by, at: toMs(l.at) })),
  })));

  const customers = S.carriers.map(c => {
    const acts = (c.actions || []).filter(v => !v.del);
    const last = Math.max(toMs(c.updatedAt), ...acts.map(v => toMs(v.updatedAt)), toMs(c.createdAt));
    return { id: c.id, name: c.name, ownerId: c.who, nextAt: carNext(c), goalAt: c.goalAt || "",
      openCount: acts.filter(taskOpen).length, updatedAt: last, idleDays: waitDays(last) };
  });

  const issues = (S.issues || []).map(x => ({ id: x.id, who: x.who, text: x.text || "",
    status: x.status || 0, createdAt: toMs(x.createdAt), updatedAt: toMs(x.updatedAt),
    waitingSince: toMs(x.waitingSince), src: x.src || "" }));

  const learning = {}, retests = {};
  newbies.forEach(u => {
    const s = userStats(u, [day], S);
    const lastLearn = Math.max(0,
      ...S.checkins.filter(x => x.who === u.id).map(x => toMs(x.at || x.createdAt)),
      ...S.quiz.filter(x => x.who === u.id).map(x => toMs(x.updatedAt || x.createdAt)));
    const lastDrill = Math.max(0, ...S.drills.filter(x => x.who === u.id).map(x => toMs(x.createdAt)));
    learning[u.id] = { idleDays: lastLearn ? waitDays(lastLearn) : (s.joinsDays || 0),
      joinsDays: s.joinsDays || 0, drill14: s.drill14 || 0, quizAcc: s.quizAcc,
      drillIdleDays: lastDrill ? waitDays(lastDrill) : (s.joinsDays || 0) };
    const passes = retestPasses(u.id);
    retests[u.id] = Object.keys(wrongBook(u.id))
      .filter(k => approvedVariants(k).length && (passes[k] || 0) < 2).length;
  });

  /* 计划确认必须绑定「当时确认的那版内容」：导师后来又改了计划，就不能再算已确认。
     历史数据没有指纹（旧版本确认的）按已确认处理，不追溯打扰。 */
  const planConfirm = {};
  const rawConfirm = (DOC && DOC.plan && DOC.plan.confirm) || {};
  const rawHash = (DOC && DOC.plan && DOC.plan.confirmHash) || {};
  Object.keys(rawConfirm).forEach(id => {
    planConfirm[id] = !!rawConfirm[id] && (!rawHash[id] || rawHash[id] === planFp(DOC, id));
  });

  const fbStats = me ? brainFeedbackStats(me) : { demote: {} };
  /* 月度复盘待办：只针对上一个自然月，状态来自本人 m{m}.{id} 记录 */
  const rvT = reviewTargetMonth(now);
  const monthly = {};
  if (rvT) {
    const mm = (DOC && DOC.reviews && DOC.reviews.map) || {};
    /* 线上目前各只有一位导师/主管；没绑定团队关系时回落到唯一的人，避免待办丢失 */
    const firstMentor = (USERS.users || []).find(u => u.role === "mentor" && u.active !== false);
    const firstLead = (USERS.users || []).find(u => u.role === "lead" && u.active !== false);
    newbies.forEach(u => {
      const c = mm["m" + rvT.m + "." + u.id] || {};
      const p = reviewParts(c);
      if (p.done) return;
      const wait = Math.max(0, Math.floor((now - rvT.since) / 86400e3));
      monthly[u.id] = Object.assign({
        m: rvT.m, label: rvT.label, required: rvT.m !== 0,
        mentorId: u.mentorId || (firstMentor && firstMentor.id) || "",
        leadId: u.leadId || (firstLead && firstLead.id) || "",
        since: rvT.since, wait, late: reviewLate(now),
      }, p);
    });
  }
  const data = attentionEngine.build({ now, day, people, tasks, customers, issues,
    drills: S.drills.map(x => ({ who: x.who, at: toMs(x.createdAt), topic: x.topic || "" })),
    triggers: (((DOC && DOC.triggers && DOC.triggers.list) || [])).filter(x => !x.del && x.who)
      .map(x => ({ id: x.id, who: x.who, at: toMs(x.createdAt), reason: x.reason || "", action: x.action || "",
        due: x.due || "", status: x.status || "" })),
    planConfirm, retests, learning, demote: fbStats.demote || {}, monthly,
    nodeStuck: newbies.map(u => nodeStuckOf(u.id)).filter(Boolean) });
  /* 把升级阈值随数据下发：前端「还剩 X 小时升级」直接用这个值，不再和引擎各写一个 8。 */
  data.escH = attentionEngine.ESCALATE_H;
  if (me && me.role === "newbie") {
    data.items = data.items.filter(x => x.role === "newbie" && x.who === me.id);
    Object.assign(data, attentionEngine.summarize(data.items, day, now));
  }
  /* 多导师 / 多主管：只处理自己名下新人的事。
     未归属（没设 mentorId / leadId）的新人保持全员可见，避免新人刚建号时没人管；
     这类人会在账号页提示补团队关系。 */
  if (me && me.role !== "newbie" && me.role !== "admin") {
    const scope = new Set(autoScopeFor(me));
    const unassigned = new Set(people.filter(p => p.role === "newbie" && !p.mentorId && !p.leadId).map(p => p.id));
    data.items = data.items.filter(x =>
      scope.has(x.who) || scope.has(x.ownerId) || x.who === me.id ||
      unassigned.has(x.who) || unassigned.has(x.ownerId) || (!x.who && !x.ownerId));
    Object.assign(data, attentionEngine.summarize(data.items, day, now));
  }
  /* 月度复盘按「责任人」隔离：导师只看到自己的导师复盘待办，主管只看到自己的主管复盘待办，
     不再让主管看到导师的待办、也不让导师看到主管的待办。 */
  if (me && me.role !== "admin") {
    const items = data.items.filter(x => !/^monthly_review/.test(x.type) || x.who === me.id);
    if (items.length !== data.items.length) {
      data.items = items;
      Object.assign(data, attentionEngine.summarize(items, day, now));
    }
  }
  /* 导师/主管只看「需要他们动作」的事：验收、延期审批、求助、48 小时升级、计划提醒。
     新人自己该做的超期/停滞/打卡/错题，不进导师队列，避免把新人的活全推给导师。
     这些事超过 3 / 10 天后会由系统升级成协助，届时才出现在这里。 */
  if (me && me.role !== "newbie") {
    data.items = data.items.filter(x => x.role !== "newbie");
    /* 协助的第一责任人是直属导师：主管只在超过 8 小时没人接时才看到，
       避免同一条协助在导师和主管两边各挂一个待办（主管看到的还点不进去）。 */
    if (me.role === "lead") {
      data.items = data.items.filter(x => x.type !== "issue_wait" || (x.waitHours || 0) >= attentionEngine.ESCALATE_H);
    }
    Object.assign(data, attentionEngine.summarize(data.items, day, now));
  }
  /* 今日已处理：闭环任务 + 关闭的协助，用于页面「新增 / 已处理」对比 */
  data.counts.resolvedToday = S.carriers.reduce((n, c) => n + (c.actions || [])
    .filter(v => !v.del && (v.st || 0) === 2 && bjKey(v.cfmAt) === day).length, 0)
    + (S.issues || []).filter(x => ((Number(x.status)||0) === ISSUE_ST.CLOSED) && bjKey(x.updatedAt) === day).length;
  /* 今日红灯 / 待验收与上一天的差值：AI 卡片用来回答「今天到底变了什么」。
     只在超管视角记录全局口径，避免导师的个人范围覆盖团队历史。 */
  if (!me || me.role === "admin") {
    recordDayStats(day, data.counts);
    data.statsDelta = dayStatsDelta(day, data.counts);
  } else if (me.role !== "newbie") {
    data.statsDelta = { prevDay: "", delta: {}, hasPrev: false };
  }
  return data;
}
/* 短缓存：把控页一次会并发拉待办 / 认可 / AI / 风险，免费实例 CPU 很弱，
   同一用户 4 秒内的重复计算直接复用，避免把实例打满导致 502。 */
const ATT_HTTP_CACHE = new Map();
app.get("/api/attention", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  const key = me.id + "|" + ((DOC && DOC.t) || 0) + "|" + bjKey(Date.now());
  const hit = ATT_HTTP_CACHE.get(key);
  if (hit && Date.now() - hit.at < 4000) return res.json(hit.data);
  try {
    const data = Object.assign({ ok: true }, attentionPayload(me));
    ATT_HTTP_CACHE.set(key, { at: Date.now(), data });
    if (ATT_HTTP_CACHE.size > 120) ATT_HTTP_CACHE.clear();
    res.json(data);
  }
  catch (e) { console.error("[attention]", e.message); res.status(500).json({ ok: false, msg: "待办生成失败" }); }
});

/* 手动重算：立即执行一次扫描（自动升级/回收/加练状态），不用等定时器 */
app.post("/api/attention/scan", async (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  if (!["admin", "lead", "mentor"].includes(me.role)) return res.status(403).json({ ok: false, msg: "没有权限" });
  try {
    const r = await runAttentionScan("manual");
    res.json({ ok: true, created: r.created, reopened: r.reopened, escalated: r.escalated });
  } catch (e) { console.error("[scan]", e.message); res.status(500).json({ ok: false, msg: "重算失败" }); }
});

/* 导师看到「培养计划待确认」时的唯一有效动作：提醒新人本人确认。
   以前这个卡片对导师是死按钮，点了没反应，也没有说明为什么不能代确认。 */
app.post("/api/plan/remind", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  if (!["admin", "lead", "mentor"].includes(me.role)) return res.status(403).json({ ok: false, msg: "只有导师/主管可以提醒" });
  const who = String((req.body && req.body.who) || "");
  const u = findUser(who);
  if (!u || u.role !== "newbie") return res.status(400).json({ ok: false, msg: "新人不存在" });
  if (!DOC) DOC = emptyDoc();
  DOC.plan = DOC.plan || { t: 0, confirm: {}, remind: {} };
  DOC.plan.remind = DOC.plan.remind || {};
  DOC.plan.remind[who] = Date.now();
  DOC.plan.t = Date.now();
  persistDoc();
  let mailed = false;
  try {
    if (MAIL_ON && u.email) {
      mailed = sendMail("【培养计划待确认】请花 2 分钟确认你的 Q4 培养目标",
        `<p><b>${h(u.name)}</b>，你的培养计划还差最后一步：</p>
         <p>打开工作台首页 →「培养计划」→ 点「确认计划」。确认后导师才能按计划给你排节点和考核。</p>`,
        "如果目标有异议，先在计划页留言，再让导师调整。", { to: [u.email], kind: "plan", trigger: "mentor" });
    }
  } catch (e) { console.error("[mail] plan", e.message); }
  res.json({ ok: true, mailed });
});

/* ---------- 认可引擎：把新人真实做过的事讲出来（不是打分，不排名） ----------
   规则在 engine/recognition.js；这里只做数据整理与角色过滤。
   DOC.t 变化才重算，日报/周报多次调用不会重复计算。 */
let REC_CACHE = { t: -1, day: "", data: null };
function weekStartOf(day) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function recognitionAll() {
  const day = bjKey(Date.now());
  const t = DOC ? (DOC.t || 0) : 0;
  if (REC_CACHE.data && REC_CACHE.t === t && REC_CACHE.day === day) return REC_CACHE.data;
  const S = snapshot();
  const newbies = (USERS.users || []).filter(u => u.role === "newbie" && u.active !== false);
  const tasks = [];
  S.carriers.forEach(c => (c.actions || []).filter(v => !v.del).forEach(v => tasks.push({
    ownerId: v.owner || c.who, carrierName: c.name, text: v.text || "",
    st: v.st || 0, cfmAt: toMs(v.cfmAt), updatedAt: toMs(v.updatedAt), createdAt: toMs(v.createdAt),
    logs: (v.log || []).filter(l => !l.del).map(l => ({ by: l.by, at: toMs(l.at) })),
  })));
  const data = recognitionEngine.build({
    now: Date.now(), day, weekStart: weekStartOf(day),
    people: newbies.map(u => ({ id: u.id, name: u.name })),
    checkins: S.checkins.map(x => ({ who: x.who, at: toMs(x.at || x.createdAt), nodeId: x.nodeId, module: x.module })),
    quiz: S.quiz.map(x => ({ who: x.who, at: toMs(x.updatedAt || x.finishedAt || x.createdAt),
      correct: x.correct || 0, total: x.total || 0, nodeId: x.nodeId })),
    tasks,
    issues: S.issues.map(x => ({ id: x.id, who: x.who, text: x.text || "", createdAt: toMs(x.createdAt),
      updatedAt: toMs(x.updatedAt), status: x.status || 0, src: x.src || "",
      waitingSince: toMs(x.waitingSince || 0),
      replies: (x.replies || []).map(r => ({ by: r.by, at: toMs(r.at) })) })),
    drills: S.drills.map(x => ({ who: x.who, at: toMs(x.createdAt), score: x.score || "", topic: x.topic || "" })),
    deposits: S.deposits.map(x => ({ who: x.who, at: toMs(x.createdAt), title: x.title || "" })),
    retests: ((DOC && DOC.retests && DOC.retests.list) || []).filter(x => !x.del)
      .map(x => ({ who: x.who, at: toMs(x.at), items: x.items || [] })),
    planConfirm: (DOC && DOC.plan && DOC.plan.confirm) || {},
  });
  REC_CACHE = { t, day, data };
  return data;
}
function recognitionPayload(me) {
  const data = recognitionAll();
  if (me && me.role === "newbie") {
    const mine = data.byWho[me.id] || null;
    return { at: data.at, day: data.day, weekStart: data.weekStart,
      byWho: mine ? { [me.id]: mine } : {}, team: mine && mine.highlights.length ? [{ id: me.id, name: mine.name, top: mine.highlights[0].text, count: mine.highlights.length }] : [] };
  }
  /* 导师 / 主管只看到自己名下新人的认可，避免“表扬了别人组的人” */
  if (me && me.role !== "admin") {
    const scope = new Set(autoScopeFor(me));
    const byWho = {};
    Object.keys(data.byWho || {}).forEach(id => { if (scope.has(id)) byWho[id] = data.byWho[id]; });
    return Object.assign({}, data, { byWho, team: (data.team || []).filter(x => scope.has(x.id)) });
  }
  return data;
}
const REC_HTTP_CACHE = new Map();
app.get("/api/recognition", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  const key = me.id + "|" + ((DOC && DOC.t) || 0) + "|" + bjKey(Date.now());
  const hit = REC_HTTP_CACHE.get(key);
  if (hit && Date.now() - hit.at < 10000) return res.json(hit.data);
  try {
    const data = Object.assign({ ok: true }, recognitionPayload(me));
    REC_HTTP_CACHE.set(key, { at: Date.now(), data });
    if (REC_HTTP_CACHE.size > 120) REC_HTTP_CACHE.clear();
    res.json(data);
  }
  catch (e) { console.error("[recognition]", e.message); res.status(500).json({ ok: false, msg: "认可数据生成失败" }); }
});

/* 自动升级：超期 3 天 / 停滞 10 天 → 自动开一条「协助」，导师 48 小时不处理再升级主管。
   幂等：同一条任务只开一条，键存在就跳过；定时器每次扫描都不会重复刷屏。 */
/* 自动升级按「先导师、后主管」逐级发，不再一次抄送所有人。
   同一批任务用内容指纹做 key：即使实例重启导致「已升级」标记丢失，
   12 小时内也不会把同样的邮件再发一遍。 */
function notifyAutoEscalation(items, stage) {
  if (!MAIL_ON || !items.length) return;
  /* 夜间不发事件邮件：等第二天 08:00 后的日报统一说明，不再凌晨打扰。 */
  if (inQuietHours()) { console.log("[mail] 夜间静默，跳过升级邮件 " + items.length + " 条"); return; }
  const toLead = stage === "lead";
  const groups = new Map();
  const adminTo = mailAdmin();
  items.forEach(x => {
    const u = findUser(x.ownerId);
    const mentor = u && u.mentorId ? findUser(u.mentorId) : null;
    const lead = u && u.leadId ? findUser(u.leadId) : null;
    const target = toLead ? (lead || mentor) : (mentor || lead);
    const email = target && validEmail(target.email) ? target.email : adminTo;
    if (!validEmail(email)) return;
    const g = groups.get(email) || { name: target ? target.name : "管理员", items: [] };
    g.items.push(x);
    groups.set(email, g);
  });
  groups.forEach((g, email) => {
    const rows = g.items.map(x => `<tr>
      <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE;white-space:nowrap">${h(nameOf(x.ownerId))}</td>
      <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE">${h(x.proj || "")}<div style="color:#7C8896;font-size:12px">${h(x.text)}</div></td></tr>`).join("");
    const title = toLead
      ? `【升级主管】${g.items.length} 个任务已等 48 小时`
      : `【超期提醒】${g.items.length} 个任务需要导师跟进`;
    const intro = toLead
      ? "<p>以下任务转入协助后 48 小时仍未处理，已升级给你，请安排处理或给出挂起结论。</p>"
      : "<p>以下任务已超期或长期没有进展，系统已转入「协助」，请先由导师处理；48 小时未处理才会升级主管。</p>";
    const key = "esc|" + stage + "|" + email + "|" + g.items.map(x => (x.ownerId || "") + ":" + String(x.text || "").slice(0, 40)).sort().join("|");
    sendMail(title,
      `${intro}<table style="border-collapse:collapse;width:100%;font-size:13px">
       <tr style="background:#EDF4FA;text-align:left"><th style="padding:7px 9px">责任人</th><th style="padding:7px 9px">任务</th></tr>${rows}</table>`,
      "由系统按规则逐级提醒，只发给当前该处理的人。", { to: [email], kind: "auto_escalate", trigger: "attention", key });
  });
}
async function runAttentionScan(trigger) {
  if (!DOC) return { created: 0, escalated: 0 };
  const reconciled = reconcileDoc(DOC);
  const data = attentionPayload(null);
  DOC.issues = DOC.issues || { t: 0, list: [] };
  DOC.issues.list = DOC.issues.list || [];
  const created = [], reopened = [];
  data.items.filter(it => (it.type === "overdue" && it.wait >= 3) || (it.type === "stale" && it.wait >= 10))
    .forEach(it => {
      const key = "auto:" + it.ref.carrierId + "." + it.ref.actionId;
      const old = DOC.issues.list.find(x => x.key === key && !x.del);
      if (old && issueOpen(old)) return;
      if (old) {
        /* 人工已经处理过（闭环/挂起）的协助不再被系统自动重开，尊重人的判断。 */
        if (old.closedBy && old.closedBy !== "system") return;
        /* 任务再次超期/停更：重新开启原协助，保留历史对话，不另起一条。
           同一件事最多每 24 小时重开一次、累计 5 次，避免每次扫描都刷一条。 */
        const gap = 24 * 3600e3, last = toMs(old.reopenedAt || old.updatedAt || old.createdAt);
        if (Date.now() - last < gap || (old.reopened || 0) >= 5) return;
        old.status = 0; old.waitingSince = Date.now();
        old.closedBy = ""; old.releasedBy = ""; old.resolve = "";
        /* 重开只改状态，不再追加「任务再次触发升级」系统消息：
           那条消息没有信息量，一天一条也会把客户档案挤掉；需要知道时看状态标签即可。
           升级计时从 waitingSince 重新算 48 小时，不会重开即升级（凌晨 3 点那封就是这样来的）。 */
        old.reopened = (old.reopened || 0) + 1; old.reopenedAt = Date.now(); old.escalatedAt = 0; old.updatedAt = Date.now();
        reopened.push(old); return;
      }
      const x = { id: uid(), key, who: it.ownerId, by: "system", type: "issue", src: "auto",
        autoKind: it.type,
        proj: String(it.detail || "").split(" · ")[0] || "", text: "【系统升级】" + it.title, status: 0, replies: [],
        fromAction: it.ref.actionId || "", fromCarrier: it.ref.carrierId || "",
        createdAt: Date.now(), updatedAt: Date.now() };
      DOC.issues.list.push(x); created.push(x);
    });
  const escalated = [];
  /* 夜间不升级：不在凌晨打标记，等 08:00 后的下一次扫描再升级并发一封邮件，
     避免睡一觉起来发现 3 点被系统提醒过。 */
  const quietNow = inQuietHours();
  DOC.issues.list.filter(x => !x.del && x.src === "auto" && issueOpen(x)
    && !x.escalatedAt && Date.now() - toMs(x.waitingSince || x.createdAt) >= 48 * 3600e3)
    .forEach(x => { if (quietNow) return; x.escalatedAt = Date.now(); escalated.push(x); });
  /* 新人提交的问题：球在导师这边（status=0）超过 48 小时没处理，同样升级主管。
     球在新人那边（status=1）不升级，避免催错人。 */
  DOC.issues.list.filter(x => !x.del && x.src !== "auto" && ((Number(x.status)||0) === ISSUE_ST.WAIT_STAFF)
    && !x.escalatedAt && Date.now() - toMs(x.waitingSince || x.updatedAt || x.createdAt) >= 48 * 3600e3)
    .forEach(x => { if (quietNow) return; x.escalatedAt = Date.now(); escalated.push(x); });
  if (created.length || reopened.length || escalated.length || reconciled) { DOC.issues.t = Date.now(); persistDoc(); }
  if (created.length) notifyAutoEscalation(
    created.map(x => ({ ownerId: x.who, proj: x.proj, text: x.text })), "mentor");
  if (reopened.length) console.log(`[attention] 重新开启 ${reopened.length} 条（${trigger || "scan"}）`);
  if (escalated.length) {
    console.log(`[attention] 已升级主管 ${escalated.length} 条（${trigger || "scan"}）`);
    notifyAutoEscalation(
      escalated.map(x => ({ ownerId: x.who, proj: x.proj || "已等 48 小时未处理", text: x.text })), "lead");
  }
  return { created: created.length, reopened: reopened.length, escalated: escalated.length };
}

/* 导师派任务 → 新人站内提示（引擎 new_task）+ 邮件（这里）。同一人一次保存合并成一封。 */
function notifyAssignedTasks(list) {
  if (!MAIL_ON || !list.length) return;
  const byWho = {};
  list.forEach(a => { (byWho[a.ownerId] = byWho[a.ownerId] || []).push(a); });
  Object.keys(byWho).forEach(who => {
    const u = findUser(who); if (!u) return;
    const mentor = findUser(u.mentorId) || null;
    const to = [u.email, mentor && mentor.email].filter(Boolean);
    const rows = byWho[who].slice(0, 8).map(a => `<tr>
      <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE">${h(a.carrierName)}</td>
      <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE">${h(a.text)}</td>
      <td style="padding:7px 9px;border-bottom:1px solid #E3E8EE;white-space:nowrap">${h(a.due || "未设")}</td></tr>`).join("");
    sendMail(`【新任务】${byWho[who].length} 项任务已派给你`,
      `<p><b>${h(u.name)}</b>，导师刚给你派了任务，建议今天先看一眼截止时间。</p>
       <table style="border-collapse:collapse;width:100%;font-size:13px">
       <tr style="background:#EDF4FA;text-align:left"><th style="padding:7px 9px">客户 / 项目</th><th style="padding:7px 9px">任务</th><th style="padding:7px 9px">截止</th></tr>${rows}</table>`,
      "打开工作台「规划」页即可看到并开始处理。", { to: to.length ? to : undefined, kind: "task_assign", trigger: "assign" });
  });
}


/* ---------- 邮件基础配置 / 订阅查询（配置入口统一在「账号管理」） ---------- */
function mailCfgPayload() {
  const cfg = getMailCfg();
  const users = (USERS.users || []).map(u => ({ id: u.id, name: u.name, username: u.username,
    role: u.role, roleName: ROLE_NAME[u.role], email: u.email || "", active: !!u.active,
    mentorId: u.mentorId || "", leadId: u.leadId || "",
    /* 内容按角色固定，前端只做展示，不再参与保存 */
    mailTypes: defaultMailTypes(u.role),
    mailScope: u.role === "newbie" ? [u.id] : (u.mailScope === "all" ? "all" : (Array.isArray(u.mailScope) ? u.mailScope.slice() : "all")),
    mailAuto: u.mailAuto !== false }));
  return {
    ok: true, enabled: MAIL_ON, channel: MAIL_CHANNEL,
    types: MAIL_TYPES.map(x => ({ key: x[0], name: x[1] })),
    cfg, users,
    newbies: users.filter(u => u.role === "newbie" && u.active),
    staff: users.filter(u => u.role !== "newbie" && u.active),
    today: bjKey(Date.now()), lastSent: MS.lastSent || 0, state: mailState(),
  };
}
app.get("/api/mail_cfg", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json(mailCfgPayload());
});
app.post("/api/mail_cfg", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const cfg = saveMailCfg(req.body || {});
  res.json({ ok: true, cfg });
});
/* 预览：返回渲染好的邮件 HTML，供后台直接看内容（不发送） */
app.get("/api/mail_preview", (req, res) => {
  const me = requireStaff(req, res); if (!me) return;
  const type = String(req.query.type || "daily");
  const day0 = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? String(req.query.day) : bjKey(Date.now());
  /* 自动邮件预览：只发变化 + 待办，用来核对「今天会不会发、发出去长什么样」 */
  if (String(req.query.mode || "") === "auto") {
    const email = String(req.query.email || me.email || "").toLowerCase();
    const targets = digestSubscribers(isWeeklyDay(day0));
    let target = targets.filter(t => String(t.email).toLowerCase() === email)[0];
    if (!target) target = { email: email || "preview@local", role: me.role, ids: me.role === "newbie" ? [me.id] : null,
      types: new Set(roleDigestTypes(me.role).filter(t => isWeeklyDay(day0) || t !== "weekly")) };
    const parts = buildDigestParts(day0, target, "auto");
    if (!parts.length) return res.json({ ok: true, empty: true, day: day0, subject: "无变化，不发", html: mailShell("无变化，不发", "<p>上次邮件之后没有新变化，也没有需要处理的待办。按规则今天不会发送。</p>", "自动邮件预览") });
    const subject = digestSubject(day0, parts);
    return res.json({ ok: true, day: day0, subject, types: parts.map(p => p.key), labels: parts.map(p => p.label),
      html: mailShell(subject, renderDigest(parts), "自动邮件预览（不会真的发送）") });
  }
  if (!MAIL_TYPE_NAME[type]) return res.status(400).json({ ok: false, msg: "未知的邮件类型" });
  const day = day0;
  const ids = String(req.query.ids || "").split(",").map(x => x.trim()).filter(Boolean);
  /* 按某位新人的视角预览（新人日报/周报），便于导师对照检查 */
  const asU = req.query.id ? findUser(String(req.query.id)) : null;
  if (req.query.as === "newbie" && asU && asU.role === "newbie") {
    if (type === "weekly") {
      const r = buildNewbieWeekly(asU, day);
      const subject = `【周报】${r.range.start}～${r.range.end} ${asU.name}`;
      return res.json({ ok: true, day, subject, html: mailShell(subject, r.html, "新人周报预览") });
    }
    const inner = buildNewbieDaily(asU, day);
    const subject = `【今日小结】${day} ${asU.name}`;
    return res.json({ ok: true, day, subject, html: mailShell(subject, inner, "新人日报预览") });
  }
  const r = reportOf(type, day, ids);
  if (!r) return res.json({ ok: true, empty: true, day, subject: "无内容", html: mailShell("无内容", "<p>当前没有符合条件的内容（例如今日无风险项）。</p>", "预览") });
  res.json({ ok: true, day, subject: r.subject, html: mailShell(r.subject, r.html, r.note) });
});
/* 手动发送：指定类型 / 日期 / 新人范围 / 收件人（收件人留空则按邮件中心规则或兜底收件人） */
app.post("/api/mail_send", async (req, res) => {
  if (!requireStaff(req, res)) return;
  const b = req.body || {};
  const type = String(b.type || "daily");
  if (!MAIL_TYPE_NAME[type]) return res.status(400).json({ ok: false, msg: "未知的邮件类型" });
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || "")) ? String(b.day) : bjKey(Date.now());
  const ids = Array.isArray(b.ids) ? b.ids.map(String).filter(Boolean) : [];
  let to = (Array.isArray(b.to) ? b.to : String(b.to || "").split(",")).map(x => String(x).trim().toLowerCase()).filter(validEmail);
  /* 没手填收件人时：限定了新人范围，就只取「订阅了这些新人」的规则邮箱，避免把 A 的数据发给只关注 B 的人 */
  if (!to.length) to = ids.length ? [...new Set(ids.flatMap(id => ruleEmails(type, id)))] : ruleEmails(type);
  if (!to.length) to = mailTo();
  if (!to.length) return res.status(400).json({ ok: false, msg: "没有收件人：请填写邮箱，或在邮件中心配置规则" });
  const r = reportOf(type, day, ids);
  if (!r) return res.json({ ok: true, skipped: true, msg: "当前没有符合条件的内容，未发送", to: [] });
  const x = await sendMail(r.subject, r.html, r.note + " · 邮件中心手动发送。", { to, kind: type, trigger: "manual" });
  res.status(x.ok ? 200 : 400).json(Object.assign({ to, subject: r.subject, day, type }, x));
});
/* 账号管理里「手动发送」：按该账号已保存的订阅内容，把指定日期的邮件发到其邮箱。
   · 自动订阅控制的是定时推送；手动发送始终可用，不受 mailAuto 影响。
   · 多项勾选同样合并为 1 封，不再按类型分别发多封。 */
app.post("/api/mail_send_user", async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  const u = findUser(String(b.userId || ""));
  if (!u) return res.status(404).json({ ok: false, msg: "账号不存在" });
  if (!validEmail(u.email)) return res.status(400).json({ ok: false, msg: "该账号还没有填写有效邮箱" });
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || "")) ? String(b.day) : bjKey(Date.now());
  /* 内容按角色固定，不接受前端指定类型 */
  const digestTypes = roleDigestTypes(u.role);
  if (!digestTypes.length) return res.status(400).json({ ok: false, msg: "该角色没有可手动发送的周期内容" });
  const ids = u.role === "newbie" ? [u.id] : (u.mailScope === "all" ? null : (u.mailScope || []));
  const parts = buildDigestParts(day, { email: u.email, role: u.role, types: new Set(digestTypes), ids });
  if (!parts.length) return res.json({ ok: true, skipped: true, msg: "当日无符合条件的内容，未发送", to: [] });
  const subject = digestSubject(day, parts);
  const x = await sendMail(subject, renderDigest(parts),
    `手动发送 · 已按该角色固定内容合并为 1 封 · ${day}。`, { to: [u.email], kind: "digest", trigger: "manual-user" });
  res.status(x.ok ? 200 : 400).json(Object.assign({ to: [u.email], subject, day,
    types: parts.map(p => p.key), labels: parts.map(p => p.label), merged: true }, x));
});
/* GitHub Actions 定时任务用它拉取日报内容（备用；主链路是下面的 daily_ping 让服务端自己触发） */
app.get("/api/report_payload", (req, res) => {
  const t = String(req.query.token || "");
  if (!RELAY_TOKEN || t !== RELAY_TOKEN) return res.status(403).json({ ok: false, msg: "口令不正确" });
  try { res.json({ ok: true, mail: reportPayload() }); }
  catch (e) { res.status(500).json({ ok: false, msg: e.message }); }
});
/* 定时唤醒入口：GitHub Actions 在工作日 17:50–19:30 之间多次访问，唤醒免费实例并触发发送。
   特点：
     · 幂等：同一天已发过直接返回 skipped，可安全地被多次调用；
     · 自愈：部分收件人失败时，下一次 ping 会只补发失败的；
     · 可手动：?day=YYYY-MM-DD 补发历史 / ?to=邮箱 只发给自己验证 / ?force=1 强制重发。 */
app.get("/api/daily_ping", async (req, res) => {
  const key = bjKey(Date.now());
  if (!MAIL_ON) return res.json({ ok: false, msg: "邮件通道未配置", skipped: "未配置" });
  const cfg = getMailCfg();
  const d = bj(Date.now());
  const wd = d.getUTCDay(), hour = d.getUTCHours();
  const qDay = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || "")) ? String(req.query.day) : "";
  const theDay = qDay || key;
  const toOverride = String(req.query.to || "").trim().toLowerCase();
  const force = String(req.query.force || "") === "1";
  const weeklyOnly = String(req.query.weekly || "") === "1";
  /* 验证用：?as=newbie&id=<新人>&to=<邮箱> 把该新人的日报/周报单独发到指定邮箱，不影响任何人 */
  const asNewbie = String(req.query.as || "") === "newbie" ? findUser(String(req.query.id || "")) : null;
  if (asNewbie && asNewbie.role === "newbie" && validEmail(toOverride)) {
    const parts = [];
    if (weeklyOnly) {
      const r = buildNewbieWeekly(asNewbie, key);
      parts.push({ key: "weekly", label: `周报 ${r.range.start}～${r.range.end}`, short: "周报", html: r.html });
    } else {
      parts.push({ key: "personal", label: `今日小结 · ${asNewbie.name}`, short: "今日小结", html: buildNewbieDaily(asNewbie, key) });
    }
    const subject = digestSubject(key, parts);
    const x = await sendMail(subject, renderDigest(parts), "验证邮件 · 仅发给指定邮箱", { to: [toOverride], kind: "test", trigger: "verify" });
    return res.json({ ok: !!x.ok, msg: x.msg || "", to: [toOverride], day: key, channel: x.channel || "", subject });
  }
  if (!toOverride && !qDay && !force) {
    if (wd === 0 || wd === 6) return res.json({ ok: true, skipped: "周末" });
    if (hour < cfg.reportHour) return res.json({ ok: true, skipped: "未到 " + cfg.reportHour + ":00", hour, now: bjTime(Date.now()) });
  }
  const r = await runScheduled(theDay, { trigger: "ping", force, onlyTo: validEmail(toOverride) ? toOverride : "",
    onlyTypes: weeklyOnly ? ["weekly"] : null });
  if (!toOverride) { MS.lastReport = theDay; saveMS(); }
  res.json({ ok: !!r.ok, msg: r.msg || "", skipped: r.skipped || "", to: r.to || [],
    failed: r.failed || 0, withWeekly: !!r.withWeekly, day: theDay, channel: r.channel || "", result: r });
});

/* ---------- 企业微信扫码登录（可选） ---------- */
app.get("/api/wecom_login", (req, res) => {
  if (!WECOM_ON) return res.status(501).send("企业微信登录未配置");
  const base = PUBLIC_URL || (req.protocol + "://" + req.get("host"));
  const redirect = encodeURIComponent(base + "/api/wecom_callback");
  const state = req.query.to ? "to=" + encodeURIComponent(String(req.query.to)) : "";
  const url = `https://login.work.weixin.qq.com/wwlogin/sso/login?login_type=CorpApp&appid=${WECOM_CORPID}` +
    `&agentid=${WECOM_AGENTID}&redirect_uri=${redirect}&state=${state}`;
  res.redirect(url);
});
app.get("/api/wecom_callback", async (req, res) => {
  const base = PUBLIC_URL || (req.protocol + "://" + req.get("host"));
  try {
    if (!WECOM_ON) throw new Error("未配置企业微信");
    const userid = await wecomUseridByCode(String(req.query.code || ""));
    const u = findByWecom(userid);
    if (!u || !u.active) return res.redirect(base + "/?wxmsg=" + encodeURIComponent("企业微信（账号：" + userid + "）尚未开通，请联系超级管理员在「账号管理」里绑定"));
    return res.redirect(base + "/?token=" + encodeURIComponent(userToken(u)));
  } catch (e) {
    return res.redirect(base + "/?wxmsg=" + encodeURIComponent("企业微信登录失败：" + e.message));
  }
});

// SSE：实时变更通知
app.get("/api/events", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).end();
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders && res.flushHeaders();
  res.write("retry: 4000\n\n");
  res.write(`data: ${JSON.stringify({ ts: Date.now(), hello: true })}\n\n`);
  sseClients.add(res);
  const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 25000);
  req.on("close", () => { clearInterval(ping); sseClients.delete(res); });
});

/* ---------- 题库修订层 ----------
   题面 / 选项 / 答案的修订不改原 public/bank.js，而是加载时叠加一份 bank.fix.json。
   这样：① 原文件保持 IMA 生成物的原样，方便追溯；② 修订有版本、有出处；
        ③ 前端拿到的是修订后的题库，新作答按新答案判分；
        ④ 历史作答不改记录，由前端按「旧答案或新答案命中都算对」重算（只升不降）。 */
const BANK_FIX_FILE = path.join(__dirname, "bank.fix.json");
const BANK_SRC_FILE = path.join(__dirname, "public", "bank.js");
let BANK_FIX = { version: 0, fixes: [] };
try {
  const raw = fs.readFileSync(BANK_FIX_FILE, "utf8");
  const o = JSON.parse(raw);
  if (o && Array.isArray(o.fixes)) BANK_FIX = o;
} catch (e) { if (e.code !== "ENOENT") console.error("[bank.fix]", e.message); }

function patchedBankSource() {
  let src = "";
  try { src = fs.readFileSync(BANK_SRC_FILE, "utf8"); } catch (e) { return ""; }
  const sandbox = { window: {} };
  try { require("vm").runInNewContext(src, sandbox, { timeout: 3000 }); } catch (e) { return ""; }
  const bank = sandbox.window && sandbox.window.BANK;
  if (!bank) return "";
  BANK_DATA = bank;
  const byId = {};
  (bank.levels || []).forEach(L => (L.nodes || []).forEach(n => { byId[n.id] = n; }));
  (BANK_FIX.fixes || []).forEach(f => {
    const n = byId[f.nodeId];
    if (!n) return;
    if (Array.isArray(f.pt)) n.pt = f.pt;
    if (typeof f.qi === "number" && Array.isArray(n.qz) && n.qz[f.qi]) {
      const q = n.qz[f.qi];
      if (f.q) q.q = f.q;
      if (Array.isArray(f.o)) q.o = f.o;
      if (typeof f.a === "number") q.a = f.a;
      if (f.w) q.w = f.w;
      /* oa = 修订前的答案下标，前端据此保证历史作答「只升不降」 */
      if (typeof f.oldA === "number") q.oa = f.oldA;
      /* nz = 原题本身错误（如选项里没有正确答案）：历史作答一律判对 */
      if (f.neutralize) q.nz = 1;
    }
  });
  /* 下发给浏览器的题库必须去掉「答案下标 a」和「解析 w」，判卷只走 /api/quiz/answer。
     oa / nz 不是当前答案（oa 是修订前的旧答案），保留它们用于历史成绩重算。 */
  const client = JSON.parse(JSON.stringify(bank));
  (client.levels || []).forEach(L => (L.nodes || []).forEach(n => (n.qz || []).forEach(q => {
    delete q.a; delete q.w;
  })));
  return "window.BANK = " + JSON.stringify(client) + ";\n";
}
let BANK_DATA = null;
const BANK_PATCHED = patchedBankSource();
/* 始终用服务端脱敏版本覆盖 /bank.js：脱敏失败时返回空题库（宁可小测不可用，也不泄露答案） */
app.get("/bank.js", (req, res) => {
  if (!BANK_PATCHED) console.error("[bank] 脱敏失败：拒绝下发展开含答案的题库");
  res.type("application/javascript").send(BANK_PATCHED || "window.BANK={meta:{},levels:[]};\n");
});

/* ---------- 错题复练（变式题） ----------
   原则：
   · 只读历史作答，绝不改写 DOC.quiz，复练成绩单独记在 DOC.retests；
   · 变式题默认 pending，导师/主管审核通过后才进复练卷；
   · 组卷接口只下发题干和选项，答案留在服务端判，避免再次泄露答案。 */
const VARIANT_FILE = path.join(__dirname, "bank.variants.json");
let VARIANTS = [];
try {
  const o = JSON.parse(fs.readFileSync(VARIANT_FILE, "utf8"));
  if (o && Array.isArray(o.variants)) VARIANTS = o.variants;
} catch (e) { if (e.code !== "ENOENT") console.error("[variants]", e.message); }

function bankNode(id) {
  if (!BANK_DATA) return null;
  for (const L of BANK_DATA.levels || []) for (const n of L.nodes || []) if (n.id === id) return n;
  return null;
}
function effVariant(id) {
  const v = VARIANTS.filter(x => x.id === id)[0];
  if (!v) return null;
  const st = (DOC && DOC.varState && DOC.varState[id]) || {};
  return Object.assign({}, v, st);
}
function approvedVariants(key) {
  return VARIANTS.filter(v => v.key === key).map(v => effVariant(v.id)).filter(v => v && v.status === "approved");
}
function wrongBook(who) {
  const out = {};
  const list = (DOC && DOC.quiz && DOC.quiz.list) || [];
  list.filter(x => !x.del && x.who === who && x.status === "done").forEach(a => {
    const nd = bankNode(a.nodeId);
    if (!nd || !Array.isArray(a.answers)) return;
    nd.qz.forEach((q, i) => {
      const v = a.answers[i];
      if (v == null || v < 0) return;
      if (q.nz || v === q.a || (q.oa != null && v === q.oa)) return;
      const k = a.nodeId + "." + i;
      const o = out[k] || (out[k] = { key: k, nodeId: a.nodeId, qi: i, wrong: 0, last: 0 });
      o.wrong++; o.last = Math.max(o.last, a.finishedAt || a.updatedAt || 0);
    });
  });
  return out;
}
function retestPasses(who) {
  const out = {};
  ((DOC && DOC.retests && DOC.retests.list) || []).forEach(r => {
    if (r.who !== who) return;
    (r.items || []).forEach(it => { if (it.ok) out[it.key] = (out[it.key] || 0) + 1; });
  });
  return out;
}
function persistDoc() {
  ensureDir(); writeJson(STATE_FILE, DOC);
  broadcast(); docWriter.kick();
}
const isStaffRole = me => !!me && ["admin", "lead", "mentor"].includes(me.role);
/* 非导师/主管：只保留「自己」的作答明细（选项 / 对错 / 正确答案 / 解析），
   他人的作答记录只留成绩与状态，避免从 /api/state、/api/save 回包里反推出正确答案。
   导师/主管看答案走 /api/quiz/key，不影响任何现有功能。 */
function docForClient(me, doc) {
  if (!doc || isStaffRole(me)) return doc;
  const out = Object.assign({}, doc);
  const q = doc.quiz;
  if (q && Array.isArray(q.list)) {
    const list = q.list.map(x => {
      if (!x || x.who === me.id) return x;
      const g = gradeQuizRec(x);
      const y = Object.assign({}, x);
      delete y.ansA; delete y.ansW; delete y.ansOk; delete y.answers; delete y.wrong;
      /* 服务端已按修订层重算过成绩：补回 correct/total，保证他人看到的分数与报告口径一致 */
      y.correct = g.correct; y.total = g.total;
      return y;
    });
    out.quiz = Object.assign({}, q, { list });
  }
  /* 反馈只给自己看：新人之间不互相暴露吐槽内容；AI 反馈属于导师内部数据 */
  if (doc.feedback && Array.isArray(doc.feedback.list)) {
    out.feedback = { t: doc.feedback.t || 0, list: doc.feedback.list.filter(x => x && x.who === me.id) };
  }
  /* 赋能计划只给本人看：新人不需要拿到其他人的培训安排与评估 */
  if (doc.enable && Array.isArray(doc.enable.list)) {
    out.enable = { t: doc.enable.t || 0, list: doc.enable.list.filter(x => x && x.who === me.id) };
  }
  /* 月度复盘只下发本人：不暴露别人的自评、导师复评、主管终评 */
  if (doc.reviews && doc.reviews.map && typeof doc.reviews.map === "object") {
    const own = {};
    Object.keys(doc.reviews.map).forEach(k => {
      if (k.slice(-(me.id.length + 1)) === "." + me.id) own[k] = doc.reviews.map[k];
    });
    out.reviews = { t: doc.reviews.t || 0, map: own };
  }
  delete out.brainFeedback;
  return out;
}

app.get("/api/variants", (req, res) => {
  const me = tokenFromReq(req);
  if (!isStaffRole(me)) return res.status(403).json({ ok: false, msg: "仅导师/主管可操作" });
  res.json({ ok: true, list: VARIANTS.map(v => effVariant(v.id)) });
});
app.post("/api/variants/review", (req, res) => {
  const me = tokenFromReq(req);
  if (!isStaffRole(me)) return res.status(403).json({ ok: false, msg: "仅导师/主管可操作" });
  const b = req.body || {}, id = String(b.id || ""), action = String(b.action || "");
  if (!VARIANTS.some(v => v.id === id)) return res.status(404).json({ ok: false, msg: "变式题不存在" });
  if (!["approve", "reject", "reset"].includes(action)) return res.status(400).json({ ok: false, msg: "不支持的操作" });
  if (!DOC) DOC = emptyDoc();               // 全新部署尚无业务数据时，第一次审核也要能落库
  DOC.varState = DOC.varState || {};
  /* 撤销审核也写一条 pending 记录（不删键）：
     否则客户端里那份旧的 approved 会在下次保存合并时把「撤销」覆盖回来 */
  DOC.varState[id] = { status: action === "approve" ? "approved" : action === "reject" ? "rejected" : "pending", by: me.id, at: Date.now() };
  persistDoc();
  res.json({ ok: true, list: VARIANTS.map(v => effVariant(v.id)) });
});
app.get("/api/retest", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录" });
  let who = String((req.query && req.query.who) || "");
  if (!who) who = me.id;
  else if (who !== me.id && !isStaffRole(me)) return res.status(403).json({ ok: false, msg: "无权查看" });
  const book = wrongBook(who), passes = retestPasses(who);
  const items = [];
  Object.values(book).sort((a, b) => b.wrong - a.wrong || b.last - a.last).forEach(o => {
    if ((passes[o.key] || 0) >= 2) return;
    const vs = approvedVariants(o.key);
    if (!vs.length) return;
    const v = vs[0], nd = bankNode(o.nodeId);
    items.push({ key: o.key, vid: v.id, nodeId: o.nodeId, nodeTitle: nd ? nd.t : "", qi: o.qi,
      q: v.q, o: v.o, wrong: o.wrong });
  });
  res.json({ ok: true, who, wrongKinds: Object.keys(book).length,
    passedKinds: Object.keys(passes).filter(k => passes[k] >= 2).length,
    pendingVariants: VARIANTS.filter(v => effVariant(v.id).status === "pending").length,
    total: items.length, items: items.slice(0, 5) });
});
app.post("/api/retest/submit", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录" });
  const b = req.body || {};
  let who = me.id;
  if (b.who && String(b.who) !== me.id) {
    if (!isStaffRole(me)) return res.status(403).json({ ok: false, msg: "无权操作" });
    who = String(b.who);
  }
  const answers = Array.isArray(b.answers) ? b.answers : [];
  if (!answers.length) return res.status(400).json({ ok: false, msg: "没有作答" });
  const detail = []; let correct = 0;
  answers.forEach(x => {
    const v = effVariant(String(x.vid || ""));
    if (!v || v.status !== "approved") return;
    const ok = Number(x.oi) === v.a;
    if (ok) correct++;
    detail.push({ key: v.key, vid: v.id, oi: Number(x.oi), ok, a: v.a, w: v.w });
  });
  if (!detail.length) return res.status(400).json({ ok: false, msg: "复练题状态异常" });
  DOC.retests = DOC.retests || { t: 0, list: [] };
  DOC.retests.list.push({ id: uid(), who, at: Date.now(), items: detail, total: detail.length, correct });
  DOC.retests.t = Date.now();
  persistDoc();
  res.json({ ok: true, result: { correct, total: detail.length }, detail });
});

/* 新人 / 导师对平台的反馈：不弹窗打断，一键提交，导师与主管在数据里可见。 */
app.post("/api/feedback", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录或会话失效" });
  const b = req.body || {};
  const score = String(b.score || "").slice(0, 20);
  const text = String(b.text || "").trim().slice(0, 1000);
  if (!score && !text) return res.status(400).json({ ok: false, msg: "写一句或选一个再提交" });
  if (!DOC) DOC = emptyDoc();
  DOC.feedback = DOC.feedback || { t: 0, list: [] };
  DOC.feedback.list.push({ id: uid(), who: me.id, role: me.role, score, text, at: Date.now(), updatedAt: Date.now() });
  DOC.feedback.t = Date.now();
  persistDoc();
  res.json({ ok: true });
});
app.get("/api/feedback", (req, res) => {
  if (!requireStaff(req, res)) return;
  const list = ((DOC && DOC.feedback && DOC.feedback.list) || []).filter(x => !x.del)
    .slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 50)
    .map(x => ({ id: x.id, who: x.who, name: nameOf(x.who), role: x.role, score: x.score, text: x.text, at: x.at }));
  res.json({ ok: true, list });
});

/* ---------- 小测：服务端判卷 + 服务端落记录 ----------
   题库 /bank.js 不下发答案（a / w 已剔除），新人每选一题调用这里取判定与解析。
   关键：判卷与记录都在服务端完成，同一题只认第一次作答 —— 只调接口刷答案拿不到别的题的答案。
   历史作答仍按 answers / correct / wrong 保留；新作答额外记录 ansA / ansOk / ansW，便于复查。 */
function quizAttFor(x) {
  return { id: x.id, status: x.status, updatedAt: x.updatedAt,
    answers: (x.answers || []).slice(), ansA: (x.ansA || []).slice(), ansOk: (x.ansOk || []).slice(),
    ansW: (x.ansW || []).slice(), wrong: (x.wrong || []).slice(), correct: x.correct, total: x.total };
}
app.post("/api/quiz/answer", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录" });
  const b = req.body || {};
  const nid = String(b.nodeId || "");
  const nd = bankNode(nid);
  if (!nd || !Array.isArray(nd.qz) || !nd.qz.length) return res.status(404).json({ ok: false, msg: "节点不存在" });
  const n = nd.qz.length, qi = Number(b.qi), oi = Number(b.oi), q = nd.qz[qi];
  if (!q || !(qi >= 0) || !(oi >= 0 && oi < (q.o || []).length)) return res.status(400).json({ ok: false, msg: "题目或选项无效" });

  if (!DOC) DOC = emptyDoc();
  DOC.quiz = DOC.quiz || { t: 0, list: [] };
  DOC.quiz.list = DOC.quiz.list || [];
  const attId = String(b.attId || "");
  let x = attId ? (DOC.quiz.list.find(y => y.id === attId && y.who === me.id && !y.del) || null)
                : (DOC.quiz.list.find(y => y.who === me.id && y.nodeId === nid && y.status === "doing" && !y.del) || null);
  const meta = b.meta || {};
  if (!x) {
    const now = Date.now();
    x = { id: attId || uid(), who: me.id, nodeId: nid, level: meta.level || "", module: meta.module || "", line: meta.line || "",
      answers: nd.qz.map(() => -1), status: "doing", startedAt: now, createdAt: now, updatedAt: now };
    DOC.quiz.list.push(x);
  }
  if (x.status !== "doing") return res.status(409).json({ ok: false, msg: "本次已交卷" });
  x.answers = Array.isArray(x.answers) ? x.answers : [];
  while (x.answers.length < n) x.answers.push(-1);
  /* 同一题重复提交：不覆盖第一次作答，直接回已记录的结果 */
  if (x.answers[qi] >= 0) {
    return res.json({ ok: true, hit: !!(x.ansOk && x.ansOk[qi]), a: (x.ansA || [])[qi], w: (x.ansW || [])[qi] || "", rec: quizAttFor(x) });
  }
  const hit = oi === q.a, now = Date.now();
  x.answers[qi] = oi;
  x.ansA = Array.isArray(x.ansA) ? x.ansA : [];
  x.ansOk = Array.isArray(x.ansOk) ? x.ansOk : [];
  x.ansW = Array.isArray(x.ansW) ? x.ansW : [];
  x.ansA[qi] = q.a; x.ansOk[qi] = hit; x.ansW[qi] = q.w || "";
  x.answerAt = Array.isArray(x.answerAt) ? x.answerAt : [];
  x.answerAt[qi] = now;
  x.updatedAt = now;
  if (x.answers.every(v => v >= 0)) {
    x.status = "done";
    x.correct = x.ansOk.filter(Boolean).length;
    x.total = n;
    x.wrong = nd.qz.map((qq, i) => (x.ansOk[i] ? null : qq.q)).filter(Boolean);
    x.finishedAt = now;
  }
  DOC.quiz.t = now;
  persistDoc();
  res.json({ ok: true, hit, a: q.a, w: q.w || "", rec: quizAttFor(x) });
});
/* 正确答案只在「本人已交卷」或导师/主管复查时下发，避免未答先看答案 */
app.get("/api/quiz/key", (req, res) => {
  const me = tokenFromReq(req);
  if (!me) return res.status(401).json({ ok: false, msg: "未登录" });
  const nid = String((req.query && req.query.nodeId) || "");
  const nd = bankNode(nid);
  if (!nd || !Array.isArray(nd.qz)) return res.status(404).json({ ok: false, msg: "节点不存在" });
  const done = (((DOC && DOC.quiz && DOC.quiz.list) || [])).some(x => !x.del && x.nodeId === nid && x.status === "done" && x.who === me.id);
  if (!isStaffRole(me) && !done) return res.status(403).json({ ok: false, msg: "交卷后可查看答案" });
  res.json({ ok: true, a: nd.qz.map(q => q.a), w: nd.qz.map(q => q.w || "") });
});

app.use(express.static(path.join(__dirname, "public")));
/* 未匹配的 /api/* 一律 404（不进入 SPA 兜底），避免已下线的接口被静态页"顶包" */
app.use("/api", (req, res) => res.status(404).json({ ok: false, msg: "接口不存在" }));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

/* ---------- 启动 ---------- */
(async () => {
  ensureDir();
  // 数据恢复优先级：Supabase（云库，最可靠）→ GitHub → 本地文件 → 默认账号
  let usersLoaded = false;
  if (SB_ON) usersLoaded = await sbPullUsers();
  if (!usersLoaded) await ghPullUsers();
  ensureUsers();                // 本地文件兜底；都没有则建默认账号
  if (MAIL_SEED_DIRTY) { MAIL_SEED_DIRTY = false; saveUsers(); console.log("[邮件] 已按初始名单配置邮件订阅（李雯锋/彭灿/詹祥雨/童伟桀）"); }
  loadBank();                   // 产品地图档位/截止日（日报进度判定用）
  rotateLegacyWeakPasswords();  // 历史弱默认密码 → 随机密码（防冒用）
  if (SB_ON) { await sbPullDoc(); if (!DOC) console.log("[boot] Supabase 中尚无业务数据，等待前端首次写入"); }
  else if (GH_ON) await ghPull();
  else if (!DOC) console.log("[boot] 尚无数据，等待前端首次写入");
  app.listen(PORT, () => {
    console.log(`Q4 工作台在线版已启动： http://localhost:${PORT}`);
    console.log(`持久化： ${SB_ON ? "Supabase 云库（" + SB_URL + " · 表 " + SB_TABLE + "）" : GH_ON ? "GitHub " + GH_REPO : "本地 " + STATE_FILE}`);
    console.log(`企业微信扫码登录： ${WECOM_ON ? "已启用（" + WECOM_CORPID + "）" : "未配置（可留空）"}`);
    console.log(`邮件通知： ${MAIL_ON ? "已启用 · " + (MAIL_CHANNEL === "github-actions" ? "GitHub Actions + QQ 邮箱（按人分邮）" : MAIL_CHANNEL === "smtp" ? "QQ/SMTP " + SMTP_HOST : MAIL_CHANNEL === "brevo" ? "Brevo HTTP API" : "Resend") + " · 收件人 " + mailTo().join(",") + " · 工作日 " + REPORT_HOUR + ":00 日报 / 周五 " + REPORT_HOUR + ":00 周报" : "未配置（GH_DISPATCH_TOKEN / SMTP_USER+SMTP_PASS / BREVO_API_KEY / RESEND_API_KEY；登录/问题提醒会记录但不发信）"}`);
    if (MAIL_SAFE_TO) console.log(`邮件测试保护： 已开启 · 所有邮件只发往 ${MAIL_SAFE_TO}（主题带 [测试]）`);
    startDailyReportTimer();
    startBrainTimer();
    startAttentionTimer();
    console.log(`AI 判断层： ${brainThink.enabled() ? "已启用 · " + brainThink.modelName() : "未配置模型（使用规则版，页面照常可用）"}`);
    console.log("[账号] 超级管理员初始账号： admin / admin123（请首次登录后立即改密）；其余账号密码见上方日志或由管理员在「账号管理」里设置");
    console.log(`[账号] 当前 ${(USERS.users || []).length} 个账号：` + (USERS.users || []).map(u => `${u.username}(${ROLE_NAME[u.role]}${u.activated ? "" : "·待激活"})`).join(" · "));
  });
})();
