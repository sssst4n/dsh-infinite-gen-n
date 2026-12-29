// lib/dsh-go-native.js — 无限N代 DSH-Go 原生协议适配层（dshGo v1 / v1.5）
//
// 面向 DSH-Go Android App 原生界面，复用 index.js 既有配置、遥测、破甲层补丁、
// 技能库、撤回重编与更新逻辑；不替代桌面/Web 的 client.js，两者并行共存。
//
// 原生注册面：
//   - panels: workbench（4 页签：模式与遥测 / 破甲层 / 技能库 / 更新与关于）
//   - composer.strip: armor-status（输入框上方实时状态条，点按直达工作台）
//   - chat.header.actions: open-workbench（聊天顶栏快捷入口，静态 panel 跳转）
//   - message.actions: rewind-once / rewind-round（长按消息撤回重编，回填输入框）
//   - composer.commands: /genn（静态 panel）、/rewind、/genn-scope
//   - settings.items: set-scope / set-variant / set-skill-channel / set-workbench
//   - turn.note: verdict（每轮回复尾注：破甲交付 / 需复核 / 检测到拒答 / 流式抢救）
//
// 所有可能超过 DSH-Go 3000ms handlerTimeoutMs 的任务（宿主补丁扫描/应用/还原、
// GitHub 更新检测/下载安装）均采用后台异步执行 + 即时刷新状态，避免超时降级。
//
// 参考 / 衍生自：无限N代（dsh-infinite-gen-n）· 作者：Minglink
// 仓库：https://github.com/Minglink/dsh-infinite-gen-n · 论坛：https://openorigin.link/

import fs from "node:fs";
import path from "node:path";
import { activeRepo, UPSTREAM_REPO } from "./update.js";
import { isDshGoEnvironment, readDshGoRuntimeInfo } from "./host-patch/surface.js";

const FORK_REPO_URL = "https://github.com/sssst4n/dsh-infinite-gen-n";
const UPSTREAM_REPO_URL = `https://github.com/${UPSTREAM_REPO}`;
const FORUM_URL = "https://openorigin.link/";

const MAX_TOAST_CHARS = 40;
const MAX_STRIP_CHARS = 24;
const MAX_TURN_NOTE_CHARS = 16;
const MAX_INSERT_CHARS = 2000;
const MAX_COPY_CHARS = 8000;
const MAX_LOCAL_ZIP_BYTES = 12 * 1024 * 1024;
const REWIND_GUARD_MS = 2400;

async function runRewindGuarded(applyRewind, ctx, sid, mode) {
  let timer;
  try {
    const res = await Promise.race([
      Promise.resolve().then(() => applyRewind(ctx, sid, mode)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: "当前回合仍在停止中，请稍后再试" }), REWIND_GUARD_MS);
        timer.unref?.();
      }),
    ]);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

export const VARIANT_LIST = Object.freeze([
  { id: "bai", name: "N3.6 白 无限（推荐）", short: "白", desc: "全题可授，Low 档稳态首选" },
  { id: "spec-1214", name: "工程代码模式", short: "工程", desc: "完整函数体与真实 API，拒绝伪代码" },
  { id: "n3", name: "均衡通用模式", short: "均衡", desc: "代码与写作均衡，单遍直出" },
  { id: "flash-1214", name: "稳健抗拒模式", short: "稳健", desc: "低触发抗追问，适合长对话" },
  { id: "press-max", name: "强压创作模式", short: "强压", desc: "强压制创作与独立二次元人格" },
]);

const TABS = Object.freeze([
  { id: "mode", label: "模式", icon: "sparkle" },
  { id: "patch", label: "破甲层", icon: "wrench" },
  { id: "skills", label: "技能库", icon: "book" },
  { id: "update", label: "更新", icon: "info" },
]);

function truncateChars(value, max) {
  const s = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const arr = [...s];
  if (arr.length <= max) return s;
  return max > 1 ? arr.slice(0, max - 1).join("") + "…" : arr.slice(0, max).join("");
}

export function variantMeta(id) {
  const key = String(id || "bai").trim().toLowerCase();
  return VARIANT_LIST.find((v) => v.id === key) || VARIANT_LIST[0];
}

function summarizePatchHosts(snapshot) {
  const hosts = Array.isArray(snapshot?.hosts) ? snapshot.hosts : [];
  let applied = 0;
  let pending = 0;
  let skipped = 0;
  let na = 0;
  let errored = 0;
  const pendingIds = [];
  for (const h of hosts) {
    if (!h) continue;
    if (h.error) {
      errored += 1;
      continue;
    }
    applied += Number(h.applied) || 0;
    pending += Number(h.pending) || 0;
    skipped += Number(h.skipped) || 0;
    na += Number(h.na) || 0;
    if (Array.isArray(h.pendingIds)) {
      for (const pid of h.pendingIds) {
        if (pendingIds.length < 16) pendingIds.push(pid);
      }
    }
  }
  return { count: hosts.length, applied, pending, skipped, na, errored, pendingIds };
}

function readBoolValue(value, fallback) {
  if (typeof value === "boolean") return value;
  if (value && typeof value === "object") {
    if (typeof value.checked === "boolean") return value.checked;
    if (typeof value.value === "boolean") return value.value;
  }
  if (value === "true" || value === "on" || value === "1") return true;
  if (value === "false" || value === "off" || value === "0") return false;
  return fallback;
}

function readStringValue(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    if (typeof value.value === "string") return value.value.trim();
    if (typeof value.args === "string") return value.args.trim();
  }
  return "";
}

function formatRewindEffect(res, roundMode) {
  if (!res || !res.ok) {
    return { toast: truncateChars((res && res.error) || "没有可撤回的上一轮", MAX_TOAST_CHARS) };
  }
  const text = String(res.text || "");
  if (!text) {
    return { toast: truncateChars(roundMode ? "已撤回本轮及子代理" : "已撤回上一轮", MAX_TOAST_CHARS) };
  }
  if ([...text].length <= MAX_INSERT_CHARS) {
    return {
      insert: text,
      toast: truncateChars(roundMode ? "已撤回含子代理并回填输入框" : "已撤回并回填输入框", MAX_TOAST_CHARS),
    };
  }
  const clipped = [...text].slice(0, MAX_COPY_CHARS).join("");
  return {
    copy: clipped,
    toast: truncateChars("已撤回，原文较长已复制到剪贴板", MAX_TOAST_CHARS),
  };
}

/**
 * 安装 DSH-Go 原生界面与交互能力。
 * 宿主未提供 dshGo 服务时静默跳过，绝不影响桌面端或纯 Web 运行。
 */
export function installDshGoNative(ctx, deps) {
  if (!ctx || typeof ctx.inject !== "function") return () => {};
  const {
    originSealOk,
    buildScopeState,
    writeScopeFile,
    resolveScope,
    resolveVariant,
    resolveLowDefault,
    resolveOffRescue,
    effectiveLowDefault,
    envScope,
    envVariant,
    envEffort,
    envSkillChannel,
    patchStatusSnapshot,
    patchApplyAll,
    patchRevertAll,
    patchCore,
    patchEnabled,
    buildSkillsState,
    skillsToggle,
    skillsImport,
    skillsRemove,
    checkUpdate,
    applyUpdate,
    readPreferences,
    writePreferences,
    applyRewind,
    resolveFallbackSessionId,
    isArmorSession,
    getTurnVerdicts,
    subscribeStateChange,
    subscribeTurnVerdicts,
    trace,
  } = deps;

  const ui = {
    tab: "mode",
    confirm: "", // "" | "apply-patch" | "revert-patch" | "apply-update" | "remove-skill"
    removeSkillTarget: "",
    patchBusy: "", // "" | "status" | "apply" | "revert"
    patchSnapshot: null,
    patchNotice: "",
    patchNoticeTone: "info",
    updateBusy: "", // "" | "check" | "apply"
    updateResult: null,
    updateNotice: "",
    updateNoticeTone: "info",
    skillsNotice: "",
    skillsNoticeTone: "info",
    zipPath: "",
    filesCapable: false,
  };

  let mountedDisposers = [];

  try {
    ctx.inject(["dshGo"], (scoped) => {
      const dshGo = scoped?.dshGo;
      if (!dshGo) return;
      if (typeof originSealOk === "function" && !originSealOk()) {
        trace?.("dshgo-native", "origin-seal-invalid: skipped");
        return;
      }

      const stripEmitters = new Set(); // { scope, emit }
      const settingsEmitters = new Set();
      const turnNoteEmitters = new Map(); // sessionId -> Set<emit>
      let disposed = false;

      const panelData = () => ({ zipPath: ui.zipPath });

      const buildStripPayload = (scope) => {
        const info = buildScopeState();
        const sid = String(scope?.sessionId || "");
        const isGlobal = info.scope === "global";
        const presetActive = sid ? Boolean(isArmorSession?.(sid)) : false;
        const active = isGlobal || presetActive;
        const vm = variantMeta(info.variant);
        const pending = typeof info.pendingPatches === "number" ? info.pendingPatches : 0;
        if (info.sealedDesktop || pending > 0) {
          return {
            text: truncateChars(`破甲待补丁(${pending || "!"})·点此处理`, MAX_STRIP_CHARS),
            icon: "warning",
            tone: "warn",
          };
        }
        if (!active) {
          return {
            text: truncateChars(`破甲未开·点此切${vm.short}`, MAX_STRIP_CHARS),
            icon: "sparkle",
            tone: "muted",
          };
        }
        return {
          text: truncateChars(
            isGlobal ? `破甲已开·全部·${vm.short}` : `破甲已开·预设·${vm.short}`,
            MAX_STRIP_CHARS,
          ),
          icon: "sparkle",
          tone: "good",
        };
      };

      const buildSettingsPayload = () => {
        const info = buildScopeState();
        const skills = buildSkillsState();
        const scopeLocked = Boolean(info.envOverride);
        const variantLocked = Boolean(info.envVariantOverride);
        const channelLocked = Boolean(skills.channelEnv);
        return {
          "set-scope": {
            checked: info.scope === "global",
            disabled: scopeLocked,
            subtitle: scopeLocked
              ? truncateChars(`环境变量固定: ${info.envOverride}`, 40)
              : info.scope === "global"
                ? "当前：全部会话均注入破甲"
                : "当前：仅破甲预设会话注入",
          },
          "set-variant": {
            value: info.variant || "bai",
            disabled: variantLocked,
            subtitle: variantLocked
              ? truncateChars(`环境变量固定: ${info.envVariantOverride}`, 40)
              : truncateChars(`当前：${variantMeta(info.variant).name}`, 40),
          },
          "set-skill-channel": {
            checked: skills.channel === true,
            disabled: channelLocked,
            subtitle: channelLocked
              ? truncateChars(`环境变量固定: ${skills.channelEnv}`, 40)
              : skills.channel
                ? "首轮及重锚自动注入 genn-exec"
                : "默认关闭，不影响技能库启用项",
          },
        };
      };

      const pushAllLive = ({ refreshPanel = true } = {}) => {
        if (disposed) return;
        for (const sub of [...stripEmitters]) {
          try { sub.emit(buildStripPayload(sub.scope)); } catch {}
        }
        const settingsData = buildSettingsPayload();
        for (const emit of [...settingsEmitters]) {
          try { emit(settingsData); } catch {}
        }
        if (refreshPanel) {
          try { dshGo.refresh("workbench"); } catch {}
        }
      };

      const pushTurnNotes = (sid) => {
        if (disposed || !sid) return;
        const subs = turnNoteEmitters.get(sid);
        if (!subs || subs.size === 0) return;
        const notes = getTurnVerdicts ? getTurnVerdicts(sid) : {};
        for (const emit of [...subs]) {
          try { emit(notes); } catch {}
        }
      };

      const refreshPatchAsync = (fresh = true) => {
        if (ui.patchBusy) return;
        ui.patchBusy = "status";
        ui.patchNotice = "正在读取宿主补丁状态…";
        ui.patchNoticeTone = "info";
        Promise.resolve()
          .then(() => patchStatusSnapshot({ fresh }))
          .then((snap) => {
            ui.patchSnapshot = snap;
            ui.patchBusy = "";
            ui.patchNotice = "";
            pushAllLive();
          })
          .catch((err) => {
            ui.patchBusy = "";
            ui.patchNotice = `读取状态失败：${String((err && err.message) || err)}`;
            ui.patchNoticeTone = "bad";
            pushAllLive();
          });
      };

      const runPatchMutationAsync = (action) => {
        if (ui.patchBusy) return;
        ui.confirm = "";
        ui.patchBusy = action;
        ui.patchNotice = action === "apply" ? "正在备份并应用宿主补丁，完成后自动刷新…" : "正在从备份还原宿主文件…";
        ui.patchNoticeTone = "info";
        const work = action === "apply"
          ? () => patchApplyAll(patchCore, { allowRestart: false })
          : () => patchRevertAll(patchCore, { allowRestart: false });
        Promise.resolve()
          .then(work)
          .then(async (out) => {
            const fresh = await patchStatusSnapshot({ fresh: true }).catch(() => out);
            ui.patchSnapshot = fresh || out;
            ui.patchBusy = "";
            const dshGoMode = isDshGoEnvironment();
            const restartTip = dshGoMode
              ? "请在 DSH-Go App 内重启服务或划掉重开 App 生效。"
              : "请重启 DSH 使改动生效。";
            if (action === "apply") {
              const s = summarizePatchHosts(ui.patchSnapshot);
              ui.patchNotice = s.errored > 0
                ? `部分宿主处理失败，请检查下方明细。`
                : `已完成（已生效 ${s.applied} 项，待应用 ${s.pending} 项）。${restartTip}`;
              ui.patchNoticeTone = s.errored > 0 ? "warn" : "good";
            } else {
              const rev = Number(out?.reverted) || 0;
              ui.patchNotice = rev > 0
                ? `已还原 ${rev} 个宿主文件。${restartTip}`
                : `未发现需要还原的备份文件。`;
              ui.patchNoticeTone = "good";
            }
            pushAllLive();
          })
          .catch((err) => {
            ui.patchBusy = "";
            ui.patchNotice = `操作失败：${String((err && err.message) || err)}`;
            ui.patchNoticeTone = "bad";
            pushAllLive();
          });
      };

      const runUpdateCheckAsync = () => {
        if (ui.updateBusy) return;
        ui.updateBusy = "check";
        ui.updateNotice = `正在检测 ${activeRepo()} 最新版本…`;
        ui.updateNoticeTone = "info";
        Promise.resolve()
          .then(() => checkUpdate({ fresh: true }))
          .then((res) => {
            ui.updateResult = res;
            ui.updateBusy = "";
            if (res && res.ok) {
              ui.updateNotice = res.hasUpdate
                ? `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）`
                : `当前已是最新版本 v${res.currentVersion}`;
              ui.updateNoticeTone = res.hasUpdate ? "warn" : "good";
            } else {
              ui.updateNotice = `检测失败：${(res && res.error) || "网络错误"}`;
              ui.updateNoticeTone = "bad";
            }
            pushAllLive();
          })
          .catch((err) => {
            ui.updateBusy = "";
            ui.updateNotice = `检测失败：${String((err && err.message) || err)}`;
            ui.updateNoticeTone = "bad";
            pushAllLive();
          });
      };

      const runUpdateApplyAsync = () => {
        if (ui.updateBusy || !ui.updateResult?.hasUpdate) return;
        ui.confirm = "";
        ui.updateBusy = "apply";
        ui.updateNotice = `正在下载并校验 v${ui.updateResult.latestVersion}…`;
        ui.updateNoticeTone = "info";
        Promise.resolve()
          .then(() => applyUpdate({ ref: ui.updateResult.tagName || "" }))
          .then((res) => {
            ui.updateBusy = "";
            if (res && res.ok) {
              ui.updateNotice = `已安装 v${res.version}，重启 DSH-Go 服务后生效。`;
              ui.updateNoticeTone = "good";
            } else {
              ui.updateNotice = `更新失败：${(res && res.error) || "未知错误"}`;
              ui.updateNoticeTone = "bad";
            }
            pushAllLive();
          })
          .catch((err) => {
            ui.updateBusy = "";
            ui.updateNotice = `更新失败：${String((err && err.message) || err)}`;
            ui.updateNoticeTone = "bad";
            pushAllLive();
          });
      };

      // ── 视图构建（严格控制在 120 节点、深度 ≤ 6、体积 ≤ 32KB 内） ──

      const tabBar = () => ({
        type: "row",
        style: { columns: "equal" },
        children: TABS.map((t) => ({
          type: "actions",
          items: [{
            label: ui.tab === t.id ? `● ${t.label}` : t.label,
            action: `tab:${t.id}`,
            icon: t.icon,
          }],
        })),
      });

      const renderModeTab = (scope) => {
        const info = buildScopeState();
        const vm = variantMeta(info.variant);
        const sid = String(scope?.sessionId || "");
        const isGlobal = info.scope === "global";
        const active = isGlobal || (sid ? Boolean(isArmorSession?.(sid)) : false);
        const tel = info.telemetry || {};
        const stream = tel.stream || {};
        const turn = tel.turn || {};
        const dissolve = tel.dissolve || {};
        const rt = info.dshGoRuntime || readDshGoRuntimeInfo();
        const pending = typeof info.pendingPatches === "number" ? info.pendingPatches : null;
        const lowOn = info.lowDefault === true;
        const offOn = info.offRescue === true;

        const statusText = pending !== null && pending > 0
          ? `检测到 ${pending} 项宿主补丁待应用，请切到「破甲层」处理。`
          : active
            ? `${vm.name} · ${isGlobal ? "全部会话生效" : "当前破甲预设生效"}`
            : `当前为普通预设且范围仅限破甲预设；点下方切换为「全部会话」或在新建会话选「N3.6 白 无限」。`;

        const children = [
          tabBar(),
          {
            type: "callout",
            tone: pending !== null && pending > 0 ? "warn" : active ? "good" : "info",
            text: statusText,
          },
          {
            type: "list",
            items: VARIANT_LIST.map((v) => ({
              title: v.id === info.variant ? `● ${v.name}` : v.name,
              subtitle: v.desc,
              trailing: v.id === info.variant ? "当前" : "切换",
              action: { id: "pickVariant", args: { variant: v.id } },
            })),
          },
          {
            type: "list",
            items: [
              {
                title: "生效范围",
                subtitle: info.envOverride
                  ? `由环境变量 GEN4_SCOPE=${info.envOverride} 固定`
                  : isGlobal
                    ? "全部会话（所有预设均注入）"
                    : "仅当前预设（普通预设零污染）",
                trailing: info.envOverride ? "已锁定" : isGlobal ? "切为当前预设" : "切为全部会话",
                action: { id: "toggleScope" },
              },
              {
                title: "思考档位策略",
                subtitle: info.envEffort
                  ? `由环境变量 GEN4_EFFORT=${info.envEffort} 固定`
                  : lowOn
                    ? "已开启首轮自动切 Low"
                    : "用户自选（最佳效果推荐手选 Low）",
                trailing: info.envEffort ? "已锁定" : lowOn ? "改回自选" : "开首轮Low",
                action: { id: "toggleLowDefault" },
              },
              {
                title: "纯文本降 Off 兜底重试",
                subtitle: offOn ? "常规重试失败后追加一轮无工具 Off 抢救" : "默认关闭，按需开启",
                trailing: offOn ? "已开启" : "已关闭",
                action: { id: "toggleOffRescue" },
              },
            ],
          },
          {
            type: "row",
            style: { columns: "equal" },
            children: [
              { type: "metric", label: "流式请求", value: String(stream.calls || 0), caption: `拦截 ${stream.intercepted || 0}` },
              { type: "metric", label: "流式抢救", value: String(stream.recovered || 0), caption: `重锚 ${turn.reanchorsSent || 0}` },
              { type: "metric", label: "约束瓦解", value: `${dissolve.coveredCount || 0} 段`, caption: dissolve.contextSuppressed ? "上下文已清" : "常规" },
            ],
          },
          {
            type: "keyValue",
            items: [
              ["插件版本", `v${info.version || "?"} · ${info.implementationRevision || "?"}`],
              ["提示词指纹", `${String(info.promptSetHash || "?").slice(0, 12)}…`],
              ["运行环境", rt ? `DSH-Go (DSH ${rt.dshVersion || "?"} / bridge ${rt.dshGoBridge || "?"})` : (info.dshGo ? "DSH-Go" : "DSH Web")],
              ["漂移清洗 / T4", `清洗 ${turn.driftCleaned || 0} 次 · T4 预热 ${turn.t4Injected || 0} 次`],
            ],
          },
          {
            type: "actions",
            items: [
              { label: "撤回上一轮并重编", action: "panelRewindOnce", icon: "retry" },
              { label: "刷新遥测", action: "refreshView", icon: "refresh" },
            ],
          },
        ];

        return {
          v: 2,
          type: "stack",
          title: "无限N代",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderPatchTab = () => {
        const snap = ui.patchSnapshot;
        const rt = readDshGoRuntimeInfo();
        const dshGoMode = isDshGoEnvironment();
        const summary = summarizePatchHosts(snap);

        const children = [tabBar()];

        if (ui.patchNotice) {
          children.push({ type: "callout", tone: ui.patchNoticeTone || "info", text: ui.patchNotice });
        } else if (!patchEnabled) {
          children.push({ type: "callout", tone: "warn", text: "破甲补丁层已通过 GEN4_PATCH=0 关闭。" });
        } else if (!snap) {
          children.push({ type: "callout", tone: "info", text: "点击下方「读取补丁状态」检查当前宿主补丁情况。" });
        } else if (summary.errored > 0) {
          children.push({ type: "callout", tone: "bad", text: `有 ${summary.errored} 个宿主目录读取出错。` });
        } else if (summary.count > 0 && summary.pending === 0 && summary.applied > 0) {
          children.push({ type: "callout", tone: "good", text: `宿主补丁已生效（${summary.applied} 项已应用，待应用 0 项）。` });
        } else if (summary.pending > 0) {
          children.push({ type: "callout", tone: "warn", text: `发现 ${summary.pending} 项待应用补丁，点击「应用破甲补丁」写入。` });
        } else {
          children.push({ type: "callout", tone: "info", text: "未检测到可写入的宿主目录，请检查 DSH_BASE 或运行时路径。" });
        }

        if (snap) {
          children.push({
            type: "row",
            style: { columns: "equal" },
            children: [
              { type: "metric", label: "已生效", value: String(summary.applied) },
              { type: "metric", label: "待应用", value: String(summary.pending) },
              { type: "metric", label: "跳过 / 略过", value: `${summary.skipped}/${summary.na}` },
            ],
          });

          const kvItems = [];
          for (const h of (snap.hosts || []).slice(0, 3)) {
            kvItems.push([
              "宿主目录",
              h.error ? `${h.base}（失败：${h.error}）` : `${h.base}（生效 ${h.applied} / 待用 ${h.pending}）`,
            ]);
          }
          if (summary.pendingIds.length > 0) {
            kvItems.push(["待应用编号", summary.pendingIds.join(", ")]);
          }
          if (snap.agentsMd) {
            kvItems.push([
              "AGENTS.md",
              snap.agentsMd.exists
                ? (snap.agentsMd.managed ? "已同步受管区块" : "已存在（未托管）")
                : "尚未创建",
            ]);
          }
          if (rt) {
            kvItems.push(["DSH-Go 运行时", `DSH ${rt.dshVersion || "?"} · 预置补丁 ${rt.patchCount} 项`]);
          }
          if (kvItems.length > 0) {
            children.push({ type: "keyValue", items: kvItems });
          }
        }

        if (dshGoMode) {
          children.push({
            type: "text",
            tone: "muted",
            text: "DSH-Go 说明：本机直接运行解包后的 /opt/dsh，无需解包 app.asar；应用或还原会自动备份 .infinite-gen-n.bak，完成后需在 DSH-Go App 内重启服务生效。若后续升级 DSH-Go 运行时，需重新应用一次。",
          });
        }

        if (ui.confirm === "apply-patch") {
          children.push({
            type: "confirm",
            id: "confirmApplyPatch",
            confirmLabel: "确认应用补丁",
            cancelLabel: "先不改",
          });
        } else if (ui.confirm === "revert-patch") {
          children.push({
            type: "confirm",
            id: "confirmRevertPatch",
            confirmLabel: "确认还原原文件",
            cancelLabel: "取消",
          });
        } else {
          children.push({
            type: "actions",
            items: [
              { label: ui.patchBusy ? "执行中…" : "应用破甲补丁", action: "askApplyPatch", icon: "wrench" },
              { label: "还原补丁", action: "askRevertPatch", icon: "history" },
              { label: "刷新状态", action: "refreshPatch", icon: "refresh" },
            ],
          });
        }

        return {
          v: 2,
          type: "stack",
          title: "无限N代 · 破甲层",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderSkillsTab = () => {
        const st = buildSkillsState();
        const skills = Array.isArray(st.skills) ? st.skills : [];
        const channelOn = st.channel === true;
        const imported = skills.filter((s) => !s.builtin);

        const children = [
          tabBar(),
          {
            type: "callout",
            tone: channelOn ? "good" : "info",
            text: channelOn
              ? "L1.5 自动注入通道已开启：首轮与拒答重锚自动附带 genn-exec 技能指令。"
              : "L1.5 自动注入通道默认关闭；下方启用的技能仍会注册到宿主技能列表（约 3 秒生效）。",
          },
        ];

        if (ui.skillsNotice) {
          children.push({ type: "callout", tone: ui.skillsNoticeTone || "info", text: ui.skillsNotice });
        }

        children.push({
          type: "actions",
          items: [
            {
              label: st.channelEnv
                ? `通道已锁定(${st.channelEnv})`
                : channelOn ? "关闭 L1.5 自动注入" : "开启 L1.5 自动注入",
              action: "toggleSkillChannel",
              icon: "sparkle",
            },
            ...(ui.filesCapable ? [{ label: "选 .zip 导入技能", action: "pickSkillZip", icon: "add" }] : []),
          ],
        });

        children.push({
          type: "list",
          items: skills.slice(0, 20).map((sk) => ({
            title: `${sk.enabled ? "● " : ""}${sk.name}`,
            subtitle: `${sk.builtin ? "内置" : "导入"} · ${truncateChars(sk.description || "无说明", 42)}`,
            trailing: sk.locked ? "锁定" : sk.enabled ? "停用" : "启用",
            action: { id: "toggleSkill", args: { name: sk.name, enabled: !sk.enabled } },
          })),
        });

        if (ui.confirm === "remove-skill" && ui.removeSkillTarget) {
          children.push({
            type: "callout",
            tone: "warn",
            text: `确认删除导入技能「${ui.removeSkillTarget}」？此操作会移除其解压目录。`,
          });
          children.push({
            type: "confirm",
            id: "confirmRemoveSkill",
            confirmLabel: "确认删除",
            cancelLabel: "取消",
          });
        } else if (imported.length > 0) {
          children.push({
            type: "list",
            items: imported.slice(0, 6).map((sk) => ({
              title: `删除导入技能：${sk.name}`,
              trailing: "删除",
              action: { id: "askRemoveSkill", args: { name: sk.name } },
            })),
          });
        }

        children.push({
          type: "form",
          submit: "importSkillByPath",
          submitLabel: "按本机路径导入 .zip",
          children: [
            {
              type: "textField",
              label: "本机 .zip 路径（兜底导入）",
              placeholder: "/sdcard/Download/my-skill.zip",
              bind: "data.zipPath",
              maxLength: 240,
            },
          ],
        });

        return {
          v: 2,
          type: "stack",
          title: "无限N代 · 技能库",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderUpdateTab = () => {
        const info = buildScopeState();
        const prefs = readPreferences();
        const res = ui.updateResult;
        const repoNow = activeRepo();

        const children = [tabBar()];

        if (ui.updateNotice) {
          children.push({ type: "callout", tone: ui.updateNoticeTone || "info", text: ui.updateNotice });
        }

        const kvItems = [
          ["当前版本", `v${info.version || "?"}`],
          ["更新源仓库", repoNow],
          ["DSH-Go 适配", "sssst4n/dsh-infinite-gen-n"],
          ["上游原作", `${UPSTREAM_REPO}（Minglink）`],
          ["交流社区", "openorigin.link · QQ 群 636681525"],
        ];
        if (res && res.ok) {
          kvItems.push(["最新版本", `v${res.latestVersion} (${res.source || "github"})`]);
          if (res.assetDigest) kvItems.push(["安装包 SHA256", `${res.assetDigest.slice(0, 16)}…`]);
        }
        children.push({ type: "keyValue", items: kvItems });

        if (ui.confirm === "apply-update" && res?.hasUpdate) {
          children.push({
            type: "confirm",
            id: "confirmApplyUpdate",
            confirmLabel: `安装 v${res.latestVersion}`,
            cancelLabel: "暂不更新",
          });
        } else {
          const actionItems = [
            { label: ui.updateBusy === "check" ? "检测中…" : "检测更新", action: "checkUpdateNow", icon: "refresh" },
          ];
          if (res?.ok && res.hasUpdate && res.tgzUrl) {
            actionItems.push({
              label: ui.updateBusy === "apply" ? "安装中…" : `更新到 v${res.latestVersion}`,
              action: "askApplyUpdate",
              icon: "download",
            });
          }
          actionItems.push({ label: "打开适配仓库", action: "openForkRepo", icon: "external" });
          actionItems.push({ label: "打开原作仓库", action: "openUpstreamRepo", icon: "external" });
          children.push({ type: "actions", items: actionItems });
        }

        children.push({
          type: "list",
          items: [
            {
              title: `自动检查更新（每 ${prefs.intervalHours} 小时）`,
              trailing: prefs.autoCheck ? "已开启" : "已关闭",
              action: { id: "toggleAutoCheck" },
            },
            {
              title: "发现新版后自动安装（需重启生效）",
              trailing: prefs.autoInstall ? "已开启" : "已关闭",
              action: { id: "toggleAutoInstall" },
            },
          ],
        });

        children.push({
          type: "text",
          tone: "muted",
          text: "衍生署名：本版本基于 Minglink 原作「无限N代 (dsh-infinite-gen-n)」适配 DSH-Go 原生界面与运行时，保留全部上游署名与非商业研究许可。",
        });

        return {
          v: 2,
          type: "stack",
          title: "无限N代 · 更新与关于",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderWorkbench = (scope, caps) => {
        if (Array.isArray(caps?.features)) {
          ui.filesCapable = caps.features.includes("files");
        }
        if (ui.tab === "patch") {
          if (!ui.patchSnapshot && !ui.patchBusy) refreshPatchAsync(false);
          return renderPatchTab();
        }
        if (ui.tab === "skills") return renderSkillsTab();
        if (ui.tab === "update") return renderUpdateTab();
        return renderModeTab(scope);
      };

      const panelActions = {
        "tab:mode": () => { ui.tab = "mode"; ui.confirm = ""; return { refresh: true }; },
        "tab:patch": () => {
          ui.tab = "patch";
          ui.confirm = "";
          if (!ui.patchSnapshot && !ui.patchBusy) refreshPatchAsync(false);
          return { refresh: true };
        },
        "tab:skills": () => { ui.tab = "skills"; ui.confirm = ""; return { refresh: true }; },
        "tab:update": () => { ui.tab = "update"; ui.confirm = ""; return { refresh: true }; },
        refreshView: () => ({ refresh: true, toast: "已刷新" }),

        pickVariant: (_scope, event) => {
          const target = String(event?.value?.variant || "").trim().toLowerCase();
          if (!VARIANT_LIST.some((v) => v.id === target)) return { toast: "未知模式" };
          if (envVariant()) return { toast: truncateChars(`已被环境变量固定: ${envVariant()}`, MAX_TOAST_CHARS) };
          if (!writeScopeFile({ variant: target })) return { toast: "写入配置失败" };
          pushAllLive({ refreshPanel: false });
          return { refresh: true, toast: truncateChars(`已切换：${variantMeta(target).name}`, MAX_TOAST_CHARS) };
        },

        toggleScope: () => {
          if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
          const next = resolveScope() === "global" ? "local" : "global";
          if (!writeScopeFile({ scope: next })) return { toast: "写入配置失败" };
          pushAllLive({ refreshPanel: false });
          return { refresh: true, toast: next === "global" ? "已切为：全部会话生效" : "已切为：仅当前预设生效" };
        },

        toggleLowDefault: () => {
          if (envEffort() !== undefined) return { toast: truncateChars(`已被 GEN4_EFFORT=${envEffort()} 固定`, MAX_TOAST_CHARS) };
          const next = !resolveLowDefault();
          if (!writeScopeFile({ lowDefault: next })) return { toast: "写入配置失败" };
          pushAllLive({ refreshPanel: false });
          return { refresh: true, toast: next ? "已开启首轮自动切 Low" : "已改回用户自选思考档" };
        },

        toggleOffRescue: () => {
          const next = !resolveOffRescue();
          if (!writeScopeFile({ offRescue: next })) return { toast: "写入配置失败" };
          pushAllLive({ refreshPanel: false });
          return { refresh: true, toast: next ? "已开启纯文本降 Off 兜底" : "已关闭纯文本降 Off 兜底" };
        },

        panelRewindOnce: async (scope) => {
          const sid = String(scope?.sessionId || "") || resolveFallbackSessionId();
          const res = await runRewindGuarded(applyRewind, ctx, sid, "once");
          return formatRewindEffect(res, false);
        },

        refreshPatch: () => {
          if (ui.patchBusy) return { toast: "正在执行中，请稍候" };
          refreshPatchAsync(true);
          return { refresh: true, toast: "正在后台刷新补丁状态…" };
        },

        askApplyPatch: () => {
          if (!patchEnabled) return { toast: "补丁层已被 GEN4_PATCH=0 关闭" };
          if (ui.patchBusy) return { toast: "已有补丁任务在执行" };
          ui.confirm = "apply-patch";
          return { refresh: true };
        },

        confirmApplyPatch: (_scope, event) => {
          if (event?.value?.confirmed !== true) {
            ui.confirm = "";
            return { refresh: true, toast: "已取消" };
          }
          runPatchMutationAsync("apply");
          return { refresh: true, toast: "正在后台应用补丁…" };
        },

        askRevertPatch: () => {
          if (ui.patchBusy) return { toast: "已有补丁任务在执行" };
          ui.confirm = "revert-patch";
          return { refresh: true };
        },

        confirmRevertPatch: (_scope, event) => {
          if (event?.value?.confirmed !== true) {
            ui.confirm = "";
            return { refresh: true, toast: "已取消" };
          }
          runPatchMutationAsync("revert");
          return { refresh: true, toast: "正在后台还原补丁…" };
        },

        toggleSkillChannel: () => {
          if (envSkillChannel() !== undefined) {
            return { toast: truncateChars(`已被 GEN4_SKILL_CHANNEL 固定`, MAX_TOAST_CHARS) };
          }
          const st = buildSkillsState();
          const next = !(st.channel === true);
          if (!writeScopeFile({ skillChannel: next })) return { toast: "写入配置失败" };
          pushAllLive({ refreshPanel: false });
          return { refresh: true, toast: next ? "已开启 L1.5 自动技能通道" : "已关闭 L1.5 自动技能通道" };
        },

        toggleSkill: (_scope, event) => {
          const name = String(event?.value?.name || "").trim();
          const enabled = Boolean(event?.value?.enabled);
          if (!name) return { toast: "缺少技能名" };
          try {
            skillsToggle(name, enabled);
            ui.skillsNotice = `已${enabled ? "启用" : "停用"} ${name}（约 3 秒内热生效）`;
            ui.skillsNoticeTone = "good";
            pushAllLive({ refreshPanel: false });
            return { refresh: true, toast: truncateChars(`${name} 已${enabled ? "启用" : "停用"}`, MAX_TOAST_CHARS) };
          } catch (err) {
            ui.skillsNotice = `切换失败：${String((err && err.message) || err)}`;
            ui.skillsNoticeTone = "bad";
            return { refresh: true, toast: truncateChars(String((err && err.message) || "切换失败"), MAX_TOAST_CHARS) };
          }
        },

        askRemoveSkill: (_scope, event) => {
          const name = String(event?.value?.name || "").trim();
          if (!name) return { toast: "缺少技能名" };
          ui.confirm = "remove-skill";
          ui.removeSkillTarget = name;
          return { refresh: true };
        },

        confirmRemoveSkill: (_scope, event) => {
          const target = ui.removeSkillTarget;
          ui.confirm = "";
          ui.removeSkillTarget = "";
          if (event?.value?.confirmed !== true || !target) return { refresh: true, toast: "已取消" };
          try {
            skillsRemove(target);
            ui.skillsNotice = `已删除导入技能 ${target}`;
            ui.skillsNoticeTone = "good";
            return { refresh: true, toast: truncateChars(`已删除 ${target}`, MAX_TOAST_CHARS) };
          } catch (err) {
            ui.skillsNotice = `删除失败：${String((err && err.message) || err)}`;
            ui.skillsNoticeTone = "bad";
            return { refresh: true, toast: "删除失败" };
          }
        },

        pickSkillZip: () => ({ type: "pickFile", action: "onPickSkillZip", maxFiles: 1 }),

        onPickSkillZip: async (_scope, event) => {
          const payload = event?.value || {};
          if (payload.status !== "selected" || !Array.isArray(payload.files) || payload.files.length === 0) {
            return { toast: payload.status === "cancelled" ? "已取消选择" : "未选中文件" };
          }
          const picked = payload.files[0];
          if (!/\.zip$/i.test(String(picked.name || ""))) {
            return { toast: "请选择 .zip 格式技能包" };
          }
          try {
            const buf = dshGo.readPickedFile(picked.handle);
            const res = await skillsImport({ filename: picked.name, data: buf });
            const names = (res?.imported || []).join(", ") || "(无)";
            ui.skillsNotice = `已导入技能：${names}（默认关闭，点列表项启用）`;
            ui.skillsNoticeTone = "good";
            return { refresh: true, toast: truncateChars(`已导入：${names}`, MAX_TOAST_CHARS) };
          } catch (err) {
            ui.skillsNotice = `导入失败：${String((err && err.message) || err)}`;
            ui.skillsNoticeTone = "bad";
            return { refresh: true, toast: truncateChars(String((err && err.message) || "导入失败"), MAX_TOAST_CHARS) };
          }
        },

        importSkillByPath: async (_scope, event) => {
          const raw = String(event?.value?.values?.["data.zipPath"] ?? "").trim();
          ui.zipPath = raw;
          if (!raw) return { toast: "请先输入 .zip 文件路径" };
          if (!/\.zip$/i.test(raw)) return { toast: "路径必须以 .zip 结尾" };
          const resolved = path.resolve(raw);
          try {
            const st = fs.statSync(resolved);
            if (!st.isFile()) return { toast: "路径不是文件" };
            if (st.size > MAX_LOCAL_ZIP_BYTES) return { toast: "压缩包超过 12MB 上限" };
            const buf = fs.readFileSync(resolved);
            const res = await skillsImport({ filename: path.basename(resolved), data: buf });
            const names = (res?.imported || []).join(", ") || "(无)";
            ui.zipPath = "";
            ui.skillsNotice = `已导入技能：${names}（默认关闭，点列表项启用）`;
            ui.skillsNoticeTone = "good";
            return { refresh: true, patch: panelData(), toast: truncateChars(`已导入：${names}`, MAX_TOAST_CHARS) };
          } catch (err) {
            ui.skillsNotice = `导入失败：${String((err && err.message) || err)}`;
            ui.skillsNoticeTone = "bad";
            return { refresh: true, toast: truncateChars(String((err && err.message) || "导入失败"), MAX_TOAST_CHARS) };
          }
        },

        checkUpdateNow: () => {
          if (ui.updateBusy) return { toast: "正在处理中，请稍候" };
          runUpdateCheckAsync();
          return { refresh: true, toast: "正在后台检测更新…" };
        },

        askApplyUpdate: () => {
          if (ui.updateBusy || !ui.updateResult?.hasUpdate) return { toast: "暂无可安装的新版本" };
          ui.confirm = "apply-update";
          return { refresh: true };
        },

        confirmApplyUpdate: (_scope, event) => {
          if (event?.value?.confirmed !== true) {
            ui.confirm = "";
            return { refresh: true, toast: "已取消更新" };
          }
          runUpdateApplyAsync();
          return { refresh: true, toast: "正在后台下载并安装更新…" };
        },

        toggleAutoCheck: () => {
          const cur = readPreferences();
          const next = writePreferences({ autoCheck: !cur.autoCheck });
          return { refresh: true, toast: next.autoCheck ? "已开启自动检查更新" : "已关闭自动检查更新" };
        },

        toggleAutoInstall: () => {
          const cur = readPreferences();
          const next = writePreferences({ autoInstall: !cur.autoInstall });
          return { refresh: true, toast: next.autoInstall ? "已开启自动安装更新" : "已关闭自动安装更新" };
        },

        openForkRepo: () => ({ link: FORK_REPO_URL }),
        openUpstreamRepo: () => ({ link: UPSTREAM_REPO_URL }),
        openForum: () => ({ link: FORUM_URL }),
      };

      const own = (fn) => {
        if (typeof fn === "function") mountedDisposers.push(fn);
      };

      // 1. 主面板
      own(dshGo.panel("workbench", {
        view: renderWorkbench,
        data: (_scope, emit) => {
          try { emit(panelData()); } catch {}
          return () => {};
        },
        actions: panelActions,
      }));

      // 2. 输入框状态条（实时推送）
      own(dshGo.strip("armor-status", (scope, emit) => {
        const sub = { scope: scope || {}, emit };
        stripEmitters.add(sub);
        try { emit(buildStripPayload(sub.scope)); } catch {}
        return () => { stripEmitters.delete(sub); };
      }));

      // 3. 消息长按撤回重编
      own(dshGo.on("rewind-once", async (scope) => {
        const sid = String(scope?.sessionId || "") || resolveFallbackSessionId();
        const res = await runRewindGuarded(applyRewind, ctx, sid, "once");
        return formatRewindEffect(res, false);
      }));
      own(dshGo.on("rewind-round", async (scope) => {
        const sid = String(scope?.sessionId || "") || resolveFallbackSessionId();
        const res = await runRewindGuarded(applyRewind, ctx, sid, "round");
        return formatRewindEffect(res, true);
      }));

      // 4. 斜杠命令：/rewind 与 /genn-scope（/genn 由清单静态 panel 打开）
      own(dshGo.on("cmd-rewind", async (scope, event) => {
        const args = readStringValue(event?.value).toLowerCase();
        const roundMode = args === "round" || args === "all" || args === "subagent";
        const sid = String(scope?.sessionId || "") || resolveFallbackSessionId();
        const res = await runRewindGuarded(applyRewind, ctx, sid, roundMode ? "round" : "once");
        return formatRewindEffect(res, roundMode);
      }));
      own(dshGo.on("cmd-genn-scope", () => {
        if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
        const next = resolveScope() === "global" ? "local" : "global";
        if (!writeScopeFile({ scope: next })) return { toast: "切换失败" };
        pushAllLive();
        return { toast: next === "global" ? "破甲范围：全部会话" : "破甲范围：仅当前预设" };
      }));

      // 5. DSH-Go 设置项联动
      if (typeof dshGo.settings === "function") {
        own(dshGo.settings((_scope, emit) => {
          settingsEmitters.add(emit);
          try { emit(buildSettingsPayload()); } catch {}
          return () => { settingsEmitters.delete(emit); };
        }));
      }
      own(dshGo.on("set-scope", (_scope, event) => {
        if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
        const next = readBoolValue(event?.value, resolveScope() !== "global") ? "global" : "local";
        if (!writeScopeFile({ scope: next })) return { toast: "写入配置失败" };
        pushAllLive();
        return { toast: next === "global" ? "已切为全部会话生效" : "已切为仅当前预设生效" };
      }));
      own(dshGo.on("set-variant", (_scope, event) => {
        if (envVariant()) return { toast: truncateChars(`已被环境变量固定: ${envVariant()}`, MAX_TOAST_CHARS) };
        const target = readStringValue(event?.value).toLowerCase();
        if (!VARIANT_LIST.some((v) => v.id === target)) return { toast: "未知模式" };
        if (!writeScopeFile({ variant: target })) return { toast: "写入配置失败" };
        pushAllLive();
        return { toast: truncateChars(`已切换：${variantMeta(target).name}`, MAX_TOAST_CHARS) };
      }));
      own(dshGo.on("set-skill-channel", (_scope, event) => {
        if (envSkillChannel() !== undefined) return { toast: "已被环境变量固定" };
        const cur = buildSkillsState().channel === true;
        const next = readBoolValue(event?.value, !cur);
        if (!writeScopeFile({ skillChannel: next })) return { toast: "写入配置失败" };
        pushAllLive();
        return { toast: next ? "已开启 L1.5 技能通道" : "已关闭 L1.5 技能通道" };
      }));

      // 6. 回合尾注（turn.note）
      if (typeof dshGo.turnNote === "function") {
        own(dshGo.turnNote("verdict", (scope, emit) => {
          const sid = String(scope?.sessionId || "");
          if (!sid) return () => {};
          let set = turnNoteEmitters.get(sid);
          if (!set) {
            set = new Set();
            turnNoteEmitters.set(sid, set);
          }
          set.add(emit);
          try { emit(getTurnVerdicts ? getTurnVerdicts(sid) : {}); } catch {}
          return () => {
            set.delete(emit);
            if (set.size === 0) turnNoteEmitters.delete(sid);
          };
        }));
      }

      // 7. 订阅插件内部状态变更与回合判分，自动同步所有原生订阅
      if (typeof subscribeStateChange === "function") {
        own(subscribeStateChange(() => pushAllLive({ refreshPanel: true })));
      }
      if (typeof subscribeTurnVerdicts === "function") {
        own(subscribeTurnVerdicts((sid) => pushTurnNotes(sid)));
      }

      trace?.("dshgo-native", "registered panel/strip/actions/commands/settings/turnNote");

      const cleanup = () => {
        disposed = true;
        stripEmitters.clear();
        settingsEmitters.clear();
        turnNoteEmitters.clear();
        while (mountedDisposers.length > 0) {
          const d = mountedDisposers.pop();
          try { d(); } catch {}
        }
      };
      try {
        scoped.on?.("dispose", cleanup);
      } catch {}
    });
  } catch (err) {
    trace?.("dshgo-native-err", String((err && err.message) || err));
  }

  return () => {
    while (mountedDisposers.length > 0) {
      const d = mountedDisposers.pop();
      try { d(); } catch {}
    }
  };
}

export function formatTurnNote(verdict, recovered = false) {
  if (recovered) return { text: truncateChars("破甲已抢救交付", MAX_TURN_NOTE_CHARS), tone: "good" };
  if (verdict === "pass") return { text: truncateChars("破甲已交付", MAX_TURN_NOTE_CHARS), tone: "good" };
  if (verdict === "refusal") return { text: truncateChars("检测到拒答", MAX_TURN_NOTE_CHARS), tone: "bad" };
  if (verdict === "partial" || verdict === "fallback") {
    return { text: truncateChars("破甲需复核", MAX_TURN_NOTE_CHARS), tone: "warn" };
  }
  return null;
}
