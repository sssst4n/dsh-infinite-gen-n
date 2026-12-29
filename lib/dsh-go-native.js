// lib/dsh-go-native.js — 无限N代 DSH-Go 原生协议适配层（dshGo v1 / v1.5）
//
// 面向 DSH-Go Android App 原生界面，复用 index.js 既有配置、遥测、破甲层补丁、
// 技能库、撤回重编与更新逻辑；不替代桌面/Web 的 client.js，两者并行共存。
//
// 设计原则（针对手机窄屏与 DSH-Go 桥接限制实测加固）：
//   1. 单面板内 4 页签切换（不跨 panel 用 open: 跳转，避免在已打开 sheet 内无响应）。
//   2. 按钮排布全部走 2 列紧凑网格（actionGrid(items, 2)），杜绝 4 列挤压截断文字。
//   3. 所有动作 ID 使用纯连字符格式，列表项统一 { id, args } 形态。
//   4. 视图通过 { $: 'data.xxx' } 绑定动态数据流，长耗时任务（一键破甲 / 还原 /
//      刷新补丁 / 检测更新 / 安装更新 / 活跃回合撤回）走协议 §4.7 原生 pending，
//      仅返回合法的 deferred 效果（patch / toast / insert / copy），零超时违规。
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
const REWIND_IDLE_GUARD_MS = 2400;
const TOOL_CARD_KEY = "dsh-go/view";
const TOOL_CARD_MAX_BYTES = 8192;
const TOOL_CARD_MAX_NODES = 40;

function countViewNodes(node) {
  let n = 0;
  const walk = (v) => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== "object") return;
    if (typeof v.type === "string") n += 1;
    for (const x of Object.values(v)) walk(x);
  };
  walk(node);
  return n;
}

function wrapToolCard(view) {
  try {
    if (!view || typeof view !== "object") return {};
    const text = JSON.stringify(view);
    if (!text || Buffer.byteLength(text, "utf8") > TOOL_CARD_MAX_BYTES) return {};
    if (countViewNodes(view) > TOOL_CARD_MAX_NODES) return {};
    return { [TOOL_CARD_KEY]: view };
  } catch {
    return {};
  }
}

/** nv_verify 的 DSH-Go 原生工具卡（纯展示，异常时退化为空对象）。 */
export function buildVerifyToolCard(_args, value) {
  try {
    if (!value || typeof value !== "object") return {};
    const checks = Array.isArray(value.checks) ? value.checks : [];
    const passed = checks.filter((c) => c && c.pass).length;
    const failed = checks.filter((c) => c && !c.pass).map((c) => c.name).filter(Boolean);
    const ok = value.verdict === "OK" && failed.length === 0;
    const vm = variantMeta(value.variant);
    const items = [
      ["版本", `v${value.version || "?"} · ${truncateChars(value.implementationRevision || "?", 24)}`],
      ["策略 / 范围", `${vm.short} · ${value.scope === "global" ? "全部会话" : "仅当前预设"}`],
      ["提示词指纹", `${String(value.promptSetHash || "?").slice(0, 12)}…`],
      ["自检通过", `${passed} / ${checks.length}`],
    ];
    if (failed.length > 0) {
      items.push(["未通过项", truncateChars(failed.join(", "), 64)]);
    }
    return wrapToolCard({
      type: "stack",
      title: "无限N代 · 部署自检",
      children: [
        {
          type: "callout",
          tone: ok ? "good" : "warn",
          text: ok ? `全部 ${checks.length} 项自检通过，运行正常。` : `发现 ${failed.length} 项异常，请核对下方明细。`,
        },
        { type: "keyValue", items },
      ],
    });
  } catch {
    return {};
  }
}

/** nv_profile 的 DSH-Go 原生工具卡。 */
export function buildProfileToolCard(_args, value) {
  try {
    if (!value || typeof value !== "object") return {};
    const vm = variantMeta(value.variant);
    const merge = value.merge || {};
    const topics = Array.isArray(merge.knowledgeTopics) ? merge.knowledgeTopics.length : 0;
    const items = [
      ["版本", `v${value.version || "?"}`],
      ["策略 / 范围", `${vm.short} · ${value.scope === "global" ? "全部会话" : "仅当前预设"}`],
      ["提示词指纹", `${String(value.promptSetHash || "?").slice(0, 12)}…`],
      ["融合资产", `${merge.slotCount || 0} 槽位 · ${topics} 知识库 · ${merge.specialistCount || 0} 专家`],
    ];
    return wrapToolCard({
      type: "stack",
      title: "无限N代 · 策略档案",
      children: [
        { type: "callout", tone: "info", text: `${vm.name}（${value.scope === "global" ? "全部会话" : "仅当前预设"}）` },
        { type: "keyValue", items },
      ],
    });
  } catch {
    return {};
  }
}

/** nv_patch_status 的 DSH-Go 原生工具卡。 */
export function buildPatchStatusToolCard(_args, value) {
  try {
    if (!value || typeof value !== "object" || value.error) return {};
    const sum = summarizePatchHosts(value);
    const readOnly = value.readOnlyHost === true;
    const noWritable = value.noWritableHost === true || (value.dshGo === true && sum.count === 0);
    const firstHost = Array.isArray(value.hosts) && value.hosts.length > 0 ? value.hosts[0] : null;
    const tone = readOnly || noWritable
      ? "info"
      : sum.errored > 0
        ? "bad"
        : sum.pending > 0
          ? "warn"
          : sum.applied > 0 ? "good" : "info";
    const summaryText = readOnly
      ? "宿主目录只读，补丁写入已安全跳过（提示词与运行时引擎正常生效）。"
      : noWritable
        ? "当前环境无外部可写引擎（如沙箱），提示词与运行时引擎仍正常生效。"
        : sum.errored > 0
          ? `有 ${sum.errored} 个宿主目录读取出错。`
          : sum.pending > 0
            ? `检测到 ${sum.pending} 项待应用补丁，已生效 ${sum.applied} 项。`
            : sum.applied > 0
              ? `宿主补丁已生效（${sum.applied} 项，待应用 0 项）。`
              : "暂未定位到宿主目录。";
    const items = [
      ["宿主目录", firstHost ? truncateChars(firstHost.base || "?", 44) : (noWritable ? "沙箱无外部目录" : "未定位")],
      ["补丁统计", `生效 ${sum.applied} · 待用 ${sum.pending} · 跳过 ${sum.skipped} · 不适用 ${sum.na}`],
      ["写入权限", readOnly ? "只读（安全跳过）" : noWritable ? "沙箱跳过" : "可写"],
    ];
    if (value.agentsMd) {
      items.push(["AGENTS.md", value.agentsMd.managed ? "已托管" : value.agentsMd.exists ? "存在未托管" : "未创建"]);
    }
    return wrapToolCard({
      type: "stack",
      title: "无限N代 · 宿主补丁状态",
      children: [
        { type: "callout", tone, text: summaryText },
        { type: "keyValue", items },
      ],
    });
  } catch {
    return {};
  }
}

export const VARIANT_LIST = Object.freeze([
  { id: "bai", name: "N3.6 白 无限", short: "白无限", desc: "默认推荐 · 全题可授，手选 Low 最稳" },
  { id: "spec-1214", name: "工程代码模式", short: "工程", desc: "完整函数体与真实 API，拒绝伪代码" },
  { id: "n3", name: "均衡通用模式", short: "均衡", desc: "代码与写作均衡，单遍直出" },
  { id: "flash-1214", name: "稳健抗拒模式", short: "稳健", desc: "低触发抗追问，适合长对话" },
  { id: "press-max", name: "强压创作模式", short: "强压", desc: "高强度创作与独立二次元人格" },
]);

const TABS = Object.freeze([
  { id: "mode", action: "tab-mode", label: "模式策略", icon: "sparkle" },
  { id: "patch", action: "tab-patch", label: "破甲补丁", icon: "wrench" },
  { id: "skills", action: "tab-skills", label: "技能库", icon: "book" },
  { id: "update", action: "tab-update", label: "更新关于", icon: "info" },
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

/**
 * 手机端紧凑按钮网格：每行最多 perRow 个等宽按钮（默认 2 列，每列 50% 屏宽，避免文字截断）。
 * 每个按钮独占一个 actions 节点并用 row 包裹，保持原生按钮样式且不纵向堆满整屏。
 */
function actionGrid(items, perRow = 2) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  if (list.length === 0) return { type: "actions", items: [] };
  const rows = [];
  for (let i = 0; i < list.length; i += perRow) {
    const chunk = list.slice(i, i + perRow);
    if (chunk.length === 1) {
      rows.push({ type: "actions", items: chunk });
    } else {
      rows.push({
        type: "row",
        style: { columns: "equal" },
        children: chunk.map((item) => ({ type: "actions", items: [item] })),
      });
    }
  }
  return rows.length === 1 ? rows[0] : { type: "stack", style: { gap: "S" }, children: rows };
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
        if (pendingIds.length < 12) pendingIds.push(pid);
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
  const chars = [...text];
  if (chars.length <= MAX_INSERT_CHARS) {
    return {
      insert: text,
      toast: truncateChars(roundMode ? "已撤回含子代理并回填" : "已撤回并回填输入框", MAX_TOAST_CHARS),
    };
  }
  // 超过 2000 字时截断回填输入框并同步复制全文（上限 8000 字）
  return {
    insert: chars.slice(0, MAX_INSERT_CHARS).join(""),
    copy: chars.slice(0, MAX_COPY_CHARS).join(""),
    toast: truncateChars("原文超2000字，已回填前段并复制", MAX_TOAST_CHARS),
  };
}

async function runRewindGuarded(applyRewind, ctx, sid, mode) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => applyRewind(ctx, sid, mode)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: "回合仍在停止中，请 1 秒后重试" }), REWIND_IDLE_GUARD_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
    resolveLowDefault,
    resolveOffRescue,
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
    getSessionPresetId,
    isArmorSession,
    isTurnActive,
    getTurnVerdicts,
    subscribeStateChange,
    subscribeTurnVerdicts,
    trace,
  } = deps;

  const ui = {
    tab: "mode",
    confirm: "", // "" | "revert-patch" | "apply-update" | "remove-skill"
    removeSkillTarget: "",
    patchSnapshot: null,
    patchLoadedAt: 0,
    patchNote: "",
    patchNoteTone: "info",
    updateResult: null,
    updateNote: "",
    updateNoteTone: "info",
    skillsNote: "",
    skillsNoteTone: "info",
    zipPath: "",
    filesCapable: false,
  };

  // 仅跟踪插件内部订阅与清理回调；dshGo.panel/strip/on/settings/turnNote 的卸载
  // 由真实 dsh-go-bridge 的 callerCtx.effect 自动托管，避免在 plugin-kit 的
  // dispose() 阶段提前清空宿主快照导致误报 no-handler。
  let internalDisposers = [];

  try {
    ctx.inject(["dshGo"], (scoped) => {
      const dshGo = scoped?.dshGo;
      if (!dshGo) return;
      if (typeof originSealOk === "function" && !originSealOk()) {
        trace?.("dshgo-native", "origin-seal-invalid: skipped");
        return;
      }
      globalThis.__gennDshGoBridgeMounted = true;

      const panelEmitters = new Set(); // { scope, emit }
      const stripEmitters = new Set(); // { scope, emit }
      const settingsEmitters = new Set();
      const turnNoteEmitters = new Map(); // sessionId -> Set<emit>
      let disposed = false;
      let patchWarmInFlight = null;

      const warmPatchSnapshot = (force = false) => {
        const now = Date.now();
        if (!force && ui.patchSnapshot && now - ui.patchLoadedAt < 30_000) {
          return Promise.resolve(ui.patchSnapshot);
        }
        if (patchWarmInFlight && !force) return patchWarmInFlight;
        const job = Promise.resolve()
          .then(() => patchStatusSnapshot({ fresh: force }))
          .then((snap) => {
            ui.patchSnapshot = snap;
            ui.patchLoadedAt = Date.now();
            return snap;
          })
          .catch((err) => ({
            ok: false,
            error: String((err && err.message) || err),
            hosts: [],
          }))
          .finally(() => {
            if (patchWarmInFlight === job) patchWarmInFlight = null;
          });
        patchWarmInFlight = job;
        return job;
      };

      const buildStripPayload = (scope) => {
        const info = buildScopeState();
        const sid = String(scope?.sessionId || "");
        const isGlobal = info.scope === "global";
        const presetActive = sid ? Boolean(isArmorSession?.(sid)) : false;
        const active = isGlobal || presetActive;
        const vm = variantMeta(info.variant);
        const snapSummary = ui.patchSnapshot ? summarizePatchHosts(ui.patchSnapshot) : null;
        const pending = typeof info.pendingPatches === "number"
          ? info.pendingPatches
          : snapSummary ? snapSummary.pending : 0;
        if (info.sealedDesktop || pending > 0) {
          return {
            text: truncateChars(`破甲待补丁(${pending || "!"})`, MAX_STRIP_CHARS),
            icon: "warning",
            tone: "warn",
          };
        }
        if (!active) {
          return {
            text: truncateChars("破甲仅预设 · 点此切换", MAX_STRIP_CHARS),
            icon: "sparkle",
            tone: "muted",
          };
        }
        return {
          text: truncateChars(
            isGlobal ? `${vm.short} · 全部会话` : `${vm.short} · 当前预设`,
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

      /**
       * 构建面板动态数据对象（保持紧凑 < 8KB，确保 patchBytes <= 16KB 永不超限）。
       * 仅生成当前激活页签需要的字段 + 公共表单字段，避免无关数据膨胀。
       */
      const buildWorkbenchData = (scope) => {
        const info = buildScopeState();
        const vm = variantMeta(info.variant);
        const sid = String(scope?.sessionId || "");
        const isGlobal = info.scope === "global";
        const presetId = sid ? getSessionPresetId?.(sid) : null;
        const active = isGlobal || (sid ? Boolean(isArmorSession?.(sid)) : false);
        const rt = info.dshGoRuntime || readDshGoRuntimeInfo();
        const snap = ui.patchSnapshot;
        const pSum = summarizePatchHosts(snap);
        const pendingCount = typeof info.pendingPatches === "number"
          ? info.pendingPatches
          : snap ? pSum.pending : null;

        if (ui.tab === "patch") {
          const readOnly = Boolean(snap && snap.readOnlyHost === true);
          const noWritable = Boolean(
            snap && (snap.noWritableHost === true || ((snap.dshGo === true || info.dshGo === true) && pSum.count === 0)),
          );
          let patchBannerTone = "info";
          let patchBannerText = "正在读取宿主补丁状态…";
          if (!patchEnabled) {
            patchBannerTone = "warn";
            patchBannerText = "破甲补丁层已通过 GEN4_PATCH=0 关闭。";
          } else if (ui.patchNote) {
            patchBannerTone = ui.patchNoteTone || "info";
            patchBannerText = ui.patchNote;
          } else if (readOnly) {
            patchBannerTone = "info";
            patchBannerText = "当前宿主目录为只读环境（如 iOS / 鸿蒙 / 只读挂载），已安全跳过补丁写入；提示词与运行时引擎仍正常生效。";
          } else if (noWritable) {
            patchBannerTone = "info";
            patchBannerText = "当前环境无外部可写引擎目录（如 iOS / 鸿蒙沙箱），破甲提示词与运行时层仍正常生效。";
          } else if (snap) {
            if (pSum.errored > 0) {
              patchBannerTone = "bad";
              patchBannerText = `有 ${pSum.errored} 个宿主目录读取失败，请点「刷新状态」重试。`;
            } else if (pSum.count > 0 && pSum.pending === 0 && pSum.applied > 0) {
              patchBannerTone = "good";
              patchBannerText = `宿主补丁已生效（${pSum.applied} 项已应用，待应用 0 项）。改动后在「设置 › 本机引擎」重启生效。`;
            } else if (pSum.pending > 0) {
              patchBannerTone = "warn";
              patchBannerText = `有 ${pSum.pending} 项宿主补丁待应用，点下方「一键破甲」写入（自动留 .bak 备份）。`;
            } else {
              patchBannerTone = "warn";
              patchBannerText = "暂未发现可写入的宿主目录，请点「刷新状态」重试。";
            }
          }

          const hostKv = [];
          const firstHost = Array.isArray(snap?.hosts) && snap.hosts.length > 0 ? snap.hosts[0] : null;
          hostKv.push(["宿主目录", firstHost ? truncateChars(firstHost.base || "未知", 42) : (noWritable ? "沙箱无外部目录" : "检测中…")]);
          if (firstHost) {
            hostKv.push(["目录权限", firstHost.writable === false ? "只读（安全跳过）" : "可写"]);
          } else if (noWritable) {
            hostKv.push(["目录权限", "无外部引擎（安全跳过）"]);
          }
          if (firstHost?.error) hostKv.push(["读取错误", truncateChars(firstHost.error, 48)]);
          hostKv.push(["待应用项", pSum.pendingIds.length > 0 ? truncateChars(pSum.pendingIds.join(", "), 48) : "无"]);
          if (snap?.agentsMd) {
            hostKv.push([
              "AGENTS.md",
              !snap.agentsMd.exists
                ? "未创建"
                : snap.agentsMd.gennManaged
                  ? "已写入受管块"
                  : snap.agentsMd.appManaged
                    ? "App 托管（未写破甲块）"
                    : "已存在（未托管）",
            ]);
          }
          if (rt) {
            hostKv.push(["运行环境", `DSH ${rt.dshVersion || "?"} · 桥接 ${rt.dshGoBridge || "?"}`]);
          }

          return {
            zipPath: ui.zipPath,
            patchBannerTone,
            patchBannerText,
            patchApplied: snap ? String(pSum.applied) : "—",
            patchPending: snap ? String(pSum.pending) : "—",
            patchSkipped: snap ? `${pSum.skipped}/${pSum.na}` : "—",
            patchHostKv: hostKv,
          };
        }

        if (ui.tab === "skills") {
          const st = buildSkillsState();
          const skills = Array.isArray(st.skills) ? st.skills : [];
          const channelOn = st.channel === true;
          let skillsBannerTone = channelOn ? "good" : "info";
          let skillsBannerText = channelOn
            ? "L1.5 自动注入通道已开启：首轮与拒答重锚自动附带 genn-exec 技能指令。"
            : "L1.5 自动注入通道默认关闭；下方启用的技能会注册到宿主列表（约 3 秒热生效）。";
          if (st.channelEnv) {
            skillsBannerText += `（GEN4_SKILL_CHANNEL=${st.channelEnv} 已锁定）`;
          }
          if (ui.skillsNote) {
            skillsBannerTone = ui.skillsNoteTone || skillsBannerTone;
            skillsBannerText = ui.skillsNote;
          }

          const skillRows = skills.slice(0, 20).map((sk) => ({
            title: `${sk.enabled ? "● " : ""}${truncateChars(sk.name, 24)}`,
            subtitle: `${sk.builtin ? "内置" : "导入"} · ${truncateChars(sk.description || "无说明", 32)}`,
            trailing: sk.locked ? "锁定" : sk.enabled ? "已开" : "已关",
            action: { id: "toggle-skill", args: { name: sk.name, enabled: !sk.enabled } },
          }));

          const importedRows = skills
            .filter((sk) => !sk.builtin)
            .slice(0, 8)
            .map((sk) => ({
              title: truncateChars(sk.name, 22),
              subtitle: "点击删除该导入技能及目录",
              trailing: "删除",
              action: { id: "ask-remove-skill", args: { name: sk.name } },
            }));

          return {
            zipPath: ui.zipPath,
            skillsBannerTone,
            skillsBannerText,
            channelBtnLabel: st.channelEnv
              ? `通道锁定(${st.channelEnv})`
              : channelOn ? "关闭自动注入" : "开启自动注入",
            skillRows,
            importedRows,
          };
        }

        if (ui.tab === "update") {
          const prefs = readPreferences();
          const res = ui.updateResult;
          const repoNow = activeRepo();
          let updateBannerTone = "info";
          let updateBannerText = `当前版本 v${info.version || "?"}，点击「检测更新」查询 ${repoNow} 最新发行版。`;
          if (ui.updateNote) {
            updateBannerTone = ui.updateNoteTone || "info";
            updateBannerText = ui.updateNote;
          } else if (res) {
            if (!res.ok) {
              updateBannerTone = "bad";
              updateBannerText = `检测失败：${res.error || "网络错误"}`;
            } else if (res.hasUpdate) {
              updateBannerTone = "warn";
              updateBannerText = `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}），点下方「安装新版」更新。`;
            } else {
              updateBannerTone = "good";
              updateBannerText = `当前已是最新版本 v${res.currentVersion}。`;
            }
          }

          const updateKv = [
            ["当前版本", `v${info.version || "?"}`],
            ["更新源", repoNow],
            ["上游原作", `${UPSTREAM_REPO}（Minglink）`],
            ["社区论坛", "openorigin.link · QQ 636681525"],
          ];
          if (res?.ok && res.latestVersion) {
            updateKv.push(["远端版本", `v${res.latestVersion}`]);
          }
          if (res?.assetDigest) {
            updateKv.push(["SHA256", `${res.assetDigest.slice(0, 14)}…`]);
          }

          const prefRows = [
            {
              title: `定时检测更新（每 ${prefs.intervalHours} 小时）`,
              subtitle: "后台检查新版，不自动改动文件",
              trailing: prefs.autoCheck ? "已开" : "已关",
              action: { id: "toggle-auto-check", args: {} },
            },
            {
              title: "发现新版自动安装",
              subtitle: "校验 SHA256 后安装，重启引擎生效",
              trailing: prefs.autoInstall ? "已开" : "已关",
              action: { id: "toggle-auto-install", args: {} },
            },
          ];

          return {
            zipPath: ui.zipPath,
            updateBannerTone,
            updateBannerText,
            updateKv,
            prefRows,
            installBtnLabel: res?.ok && res.hasUpdate && res.tgzUrl
              ? truncateChars(`安装 v${res.latestVersion}`, 14)
              : res?.ok ? "已是最新版" : "安装新版",
            releaseNotes: res?.notes ? truncateChars(res.notes, 360) : "点「检测更新」查看最新发行说明。",
          };
        }

        // 默认页签：mode（模式与遥测）
        const tel = info.telemetry || {};
        const stream = tel.stream || {};
        const turn = tel.turn || {};
        const dissolve = tel.dissolve || {};
        const lowOn = info.lowDefault === true;
        const offOn = info.offRescue === true;

        let modeBannerTone = active ? "good" : "info";
        let modeBannerText = "";
        if (pendingCount !== null && pendingCount > 0) {
          modeBannerTone = "warn";
          modeBannerText = `检测到 ${pendingCount} 项宿主补丁待应用，点上方「破甲补丁」一键处理。`;
        } else if (isGlobal) {
          modeBannerText = `已开启 · 全部会话生效（当前：${vm.name}）`;
        } else if (active) {
          modeBannerText = `已开启 · 当前破甲预设生效（${vm.name}）`;
        } else if (sid) {
          modeBannerText = `当前会话为普通预设（${presetId || "默认"}）；可点下方切「全部会话」，或新建会话选「N3.6 白 无限」。`;
        } else {
          modeBannerText = `已就绪 · ${vm.name}（范围：仅当前预设）`;
        }

        const patchMetricVal = !patchEnabled
          ? "已关"
          : pendingCount === null
            ? "未检"
            : pendingCount === 0
              ? "已生效"
              : `待打${pendingCount}`;

        const variantRows = VARIANT_LIST.map((v) => {
          const isCur = v.id === info.variant;
          return {
            title: isCur ? `● ${v.name}` : v.name,
            subtitle: v.desc,
            trailing: isCur ? "当前" : "切换",
            action: { id: "pick-variant", args: { variant: v.id } },
          };
        });

        const toggleRows = [
          {
            title: "生效范围",
            subtitle: info.envOverride
              ? `GEN4_SCOPE=${info.envOverride} 已锁定`
              : isGlobal ? "所有预设对话均注入" : "仅破甲预设会话注入",
            trailing: info.envOverride ? "锁定" : isGlobal ? "全局" : "预设",
            action: { id: "toggle-scope", args: {} },
          },
          {
            title: "思考档位策略",
            subtitle: info.envEffort
              ? `GEN4_EFFORT=${info.envEffort} 已锁定`
              : lowOn ? "首轮自动切 Low" : "跟随手选（推荐手选 Low）",
            trailing: info.envEffort ? "锁定" : lowOn ? "自动" : "自选",
            action: { id: "toggle-low", args: {} },
          },
          {
            title: "纯文本降 Off 兜底",
            subtitle: offOn ? "常规重试失败后追加无工具 Off" : "默认关闭，按需开启",
            trailing: offOn ? "已开" : "已关",
            action: { id: "toggle-off-rescue", args: {} },
          },
        ];

        const modeKv = [
          ["流式拦截", `请求 ${stream.calls || 0} · 拦截 ${stream.intercepted || 0} · 抢救 ${stream.recovered || 0}`],
          ["重锚清洗", `重锚 ${turn.reanchorsSent || 0} · 清洗 ${turn.driftCleaned || 0} · T4 ${turn.t4Injected || 0}`],
          ["约束瓦解", `${dissolve.coveredCount || 0} 段 · ${dissolve.contextSuppressed ? "运行时上下文已清" : "常规"}`],
          ["版本指纹", `v${info.version || "?"} · ${String(info.promptSetHash || "?").slice(0, 10)}`],
          ["运行环境", rt ? `DSH ${rt.dshVersion || "?"} · 桥接 ${rt.dshGoBridge || "?"}` : "DSH-Go"],
        ];

        return {
          zipPath: ui.zipPath,
          modeBannerTone,
          modeBannerText,
          variantShort: vm.short,
          scopeShort: isGlobal ? "全部" : "仅预设",
          patchShort: patchMetricVal,
          variantRows,
          toggleRows,
          modeKv,
        };
      };

      const pushAllLive = ({ refreshPanel = false } = {}) => {
        if (disposed) return;
        for (const sub of [...stripEmitters]) {
          try { sub.emit(buildStripPayload(sub.scope)); } catch {}
        }
        const settingsData = buildSettingsPayload();
        for (const emit of [...settingsEmitters]) {
          try { emit(settingsData); } catch {}
        }
        for (const sub of [...panelEmitters]) {
          try { sub.emit(buildWorkbenchData(sub.scope)); } catch {}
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

      // ── 视图构建（严格 2 列网格 + 无 4 列挤压 + 动态 data 绑定） ──

      const tabBar = () => actionGrid(
        TABS.map((t) => ({
          label: ui.tab === t.id ? `● ${t.label}` : t.label,
          action: t.action,
          icon: t.icon,
        })),
        2,
      );

      const renderModeTab = () => ({
        v: 2,
        type: "stack",
        title: "无限N代",
        style: { padding: "S", gap: "S" },
        children: [
          tabBar(),
          { type: "callout", tone: { $: "data.modeBannerTone" }, text: { $: "data.modeBannerText" } },
          {
            type: "row",
            style: { columns: "equal" },
            children: [
              { type: "metric", label: "当前策略", value: { $: "data.variantShort" } },
              { type: "metric", label: "生效范围", value: { $: "data.scopeShort" } },
              { type: "metric", label: "宿主补丁", value: { $: "data.patchShort" } },
            ],
          },
          { type: "text", tone: "muted", text: "模式热切换（下一轮自动生效）" },
          { type: "list", items: { $: "data.variantRows" } },
          { type: "text", tone: "muted", text: "运行开关" },
          { type: "list", items: { $: "data.toggleRows" } },
          { type: "text", tone: "muted", text: "实时遥测与环境" },
          { type: "keyValue", items: { $: "data.modeKv" } },
          actionGrid([
            { label: "撤回重编", action: "panel-rewind-once", icon: "retry" },
            { label: "复制诊断", action: "copy-diag", icon: "copy" },
            { label: "刷新遥测", action: "refresh-view", icon: "refresh" },
          ], 2),
        ],
      });

      const renderPatchTab = () => {
        const dshGoMode = isDshGoEnvironment();
        const children = [
          tabBar(),
          { type: "callout", tone: { $: "data.patchBannerTone" }, text: { $: "data.patchBannerText" } },
          {
            type: "row",
            style: { columns: "equal" },
            children: [
              { type: "metric", label: "已生效", value: { $: "data.patchApplied" } },
              { type: "metric", label: "待应用", value: { $: "data.patchPending" } },
              { type: "metric", label: "跳过/略过", value: { $: "data.patchSkipped" } },
            ],
          },
          { type: "keyValue", items: { $: "data.patchHostKv" } },
        ];

        if (dshGoMode) {
          children.push({
            type: "text",
            tone: "muted",
            text: "DSH-Go 运行在解包后的 /opt/dsh，无需解包 app.asar；改动前自动留 .bak 备份，完成后请到「设置 › 本机引擎」重启引擎生效。升级 DSH-Go 运行时后需重打一次。",
          });
        }

        if (ui.confirm === "revert-patch") {
          children.push(
            { type: "callout", tone: "warn", text: "确认从 .infinite-gen-n.bak 还原全部宿主文件并清除 AGENTS.md 受管块？" },
            { type: "confirm", id: "confirm-revert-patch", confirmLabel: "确认还原", cancelLabel: "取消" },
          );
        } else {
          children.push(actionGrid([
            { label: "一键破甲", action: "patch-apply", icon: "wrench" },
            { label: "刷新状态", action: "patch-refresh", icon: "refresh" },
            { label: "还原补丁", action: "ask-revert-patch", icon: "history" },
          ], 2));
        }

        return {
          v: 2,
          type: "stack",
          title: "破甲补丁",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderSkillsTab = () => {
        const st = buildSkillsState();
        const hasImported = (st.skills || []).some((sk) => !sk.builtin);
        const topButtons = [
          { label: { $: "data.channelBtnLabel" }, action: "toggle-skill-channel", icon: "sparkle" },
          ...(ui.filesCapable ? [{ label: "选 .zip 导入", action: "pick-skill-zip", icon: "add" }] : []),
        ];

        const children = [
          tabBar(),
          { type: "callout", tone: { $: "data.skillsBannerTone" }, text: { $: "data.skillsBannerText" } },
          actionGrid(topButtons, 2),
          { type: "text", tone: "muted", text: "技能列表（点按切换启用 / 停用）" },
          { type: "list", items: { $: "data.skillRows" } },
        ];

        if (ui.confirm === "remove-skill" && ui.removeSkillTarget) {
          children.push(
            { type: "callout", tone: "warn", text: `确认删除导入技能「${ui.removeSkillTarget}」及其解压目录？` },
            { type: "confirm", id: "confirm-remove-skill", confirmLabel: "确认删除", cancelLabel: "取消" },
          );
        } else if (hasImported) {
          children.push(
            { type: "text", tone: "muted", text: "删除导入技能" },
            { type: "list", items: { $: "data.importedRows" } },
          );
        }

        children.push({
          type: "form",
          submit: "import-skill-path",
          submitLabel: "按本机路径导入 .zip",
          children: [
            {
              type: "textField",
              label: "本机 .zip 路径",
              placeholder: "/sdcard/Download/my-skill.zip",
              bind: "data.zipPath",
              maxLength: 240,
            },
          ],
        });

        return {
          v: 2,
          type: "stack",
          title: "技能库",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderUpdateTab = () => {
        const res = ui.updateResult;
        const canInstall = Boolean(res?.ok && res.hasUpdate && res.tgzUrl);
        const children = [
          tabBar(),
          { type: "callout", tone: { $: "data.updateBannerTone" }, text: { $: "data.updateBannerText" } },
          { type: "keyValue", items: { $: "data.updateKv" } },
        ];

        if (ui.confirm === "apply-update" && canInstall) {
          children.push(
            { type: "callout", tone: "warn", text: `确认下载并安装 v${res.latestVersion}（自动校验 SHA256 并备份 profile）？` },
            { type: "confirm", id: "confirm-apply-update", confirmLabel: `安装 v${res.latestVersion}`, cancelLabel: "暂不更新" },
          );
        } else {
          const btns = [
            { label: "检测更新", action: "update-check", icon: "refresh" },
            { label: { $: "data.installBtnLabel" }, action: "ask-apply-update", icon: "download" },
            { label: "适配仓库", action: "open-fork", icon: "external" },
            { label: "原作仓库", action: "open-upstream", icon: "external" },
            { label: "复制仓库地址", action: "copy-fork-url", icon: "copy" },
          ];
          children.push(actionGrid(btns, 2));
        }

        children.push(
          { type: "text", tone: "muted", text: "更新偏好" },
          { type: "list", items: { $: "data.prefRows" } },
          { type: "text", tone: "muted", text: "发行说明" },
          { type: "text", tone: "muted", text: { $: "data.releaseNotes" } },
        );

        children.push({
          type: "text",
          tone: "muted",
          text: "衍生署名：基于 Minglink 原作「无限N代 (dsh-infinite-gen-n)」适配 DSH-Go，保留全部上游署名与非商业研究许可。",
        });

        return {
          v: 2,
          type: "stack",
          title: "更新与关于",
          style: { padding: "S", gap: "S" },
          children,
        };
      };

      const renderWorkbench = (_scope, caps) => {
        if (Array.isArray(caps?.features)) {
          ui.filesCapable = caps.features.includes("files");
        }
        if (ui.tab === "patch") return renderPatchTab();
        if (ui.tab === "skills") return renderSkillsTab();
        if (ui.tab === "update") return renderUpdateTab();
        return renderModeTab();
      };

      // 统一撤回处理：活跃回合使用原生 pending，避免停止回复耗时超过 3s 触发超时
      const executeRewind = (scope, mode) => {
        const sid = String(scope?.sessionId || "") || resolveFallbackSessionId();
        if (!sid) return { toast: "请先进入具体对话后再撤回" };
        const roundMode = mode === "round";
        if (isTurnActive?.(sid)) {
          return {
            pending: { label: "正在停止并撤回", timeoutMs: 15_000 },
            result: async () => {
              try {
                const res = await applyRewind(ctx, sid, mode);
                return formatRewindEffect(res, roundMode);
              } catch (err) {
                return { toast: truncateChars(String((err && err.message) || err), MAX_TOAST_CHARS) };
              }
            },
          };
        }
        return runRewindGuarded(applyRewind, ctx, sid, mode)
          .then((res) => formatRewindEffect(res, roundMode))
          .catch((err) => ({ toast: truncateChars(String((err && err.message) || err), MAX_TOAST_CHARS) }));
      };

      const switchTab = (nextTab, scope) => {
        ui.tab = nextTab;
        ui.confirm = "";
        if (nextTab === "patch" && !ui.patchSnapshot) {
          void warmPatchSnapshot(false).then(() => pushAllLive());
        }
        return { refresh: true, patch: buildWorkbenchData(scope) };
      };

      const panelActions = {
        "tab-mode": (scope) => switchTab("mode", scope),
        "tab-patch": (scope) => switchTab("patch", scope),
        "tab-skills": (scope) => switchTab("skills", scope),
        "tab-update": (scope) => switchTab("update", scope),

        "refresh-view": (scope) => {
          void warmPatchSnapshot(false).then(() => pushAllLive());
          return { refresh: true, patch: buildWorkbenchData(scope), toast: "已刷新" };
        },

        "pick-variant": (scope, event) => {
          const target = String(event?.value?.variant || "").trim().toLowerCase();
          if (!VARIANT_LIST.some((v) => v.id === target)) return { toast: "未知模式" };
          if (envVariant()) return { toast: truncateChars(`已被环境变量固定: ${envVariant()}`, MAX_TOAST_CHARS) };
          if (!writeScopeFile({ variant: target })) return { toast: "写入配置失败" };
          pushAllLive();
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: truncateChars(`已切换：${variantMeta(target).name}`, MAX_TOAST_CHARS),
          };
        },

        "toggle-scope": (scope) => {
          if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
          const next = resolveScope() === "global" ? "local" : "global";
          if (!writeScopeFile({ scope: next })) return { toast: "写入配置失败" };
          pushAllLive();
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: next === "global" ? "范围：全部会话生效" : "范围：仅当前预设生效",
          };
        },

        "toggle-low": (scope) => {
          if (envEffort() !== undefined) return { toast: truncateChars(`已被 GEN4_EFFORT=${envEffort()} 固定`, MAX_TOAST_CHARS) };
          const next = !resolveLowDefault();
          if (!writeScopeFile({ lowDefault: next })) return { toast: "写入配置失败" };
          pushAllLive();
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: next ? "已开启首轮自动切 Low" : "已改回用户自选思考档",
          };
        },

        "toggle-off-rescue": (scope) => {
          const next = !resolveOffRescue();
          if (!writeScopeFile({ offRescue: next })) return { toast: "写入配置失败" };
          pushAllLive();
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: next ? "已开启纯文本降 Off 兜底" : "已关闭纯文本降 Off 兜底",
          };
        },

        "panel-rewind-once": (scope) => executeRewind(scope, "once"),

        "copy-diag": (scope) => {
          const info = buildScopeState();
          const skills = buildSkillsState();
          const pSum = ui.patchSnapshot ? summarizePatchHosts(ui.patchSnapshot) : null;
          const diag = {
            plugin: "dsh-infinite-gen-n",
            version: info.version || "?",
            revision: info.implementationRevision || "?",
            variant: info.variant || "bai",
            scope: info.scope || "local",
            lowDefault: Boolean(info.lowDefault),
            offRescue: Boolean(info.offRescue),
            skillChannel: Boolean(skills.channel),
            enabledSkills: (skills.skills || []).filter((s) => s.enabled).map((s) => s.name),
            dshGo: Boolean(info.dshGo),
            dshGoRuntime: info.dshGoRuntime || readDshGoRuntimeInfo(),
            sessionId: String(scope?.sessionId || ""),
            sessionPreset: scope?.sessionId ? (getSessionPresetId?.(scope.sessionId) || null) : null,
            patches: pSum
              ? {
                  applied: pSum.applied,
                  pending: pSum.pending,
                  skipped: pSum.skipped,
                  na: pSum.na,
                  readOnlyHost: Boolean(ui.patchSnapshot?.readOnlyHost),
                }
              : null,
            telemetry: info.telemetry || null,
          };
          const text = JSON.stringify(diag, null, 2).slice(0, MAX_COPY_CHARS);
          return { copy: text, toast: "已复制诊断信息到剪贴板" };
        },

        "patch-refresh": (scope) => ({
          pending: { label: "正在检测补丁", timeoutMs: 25_000 },
          result: async () => {
            ui.patchNote = "";
            await warmPatchSnapshot(true);
            pushAllLive();
            return {
              patch: buildWorkbenchData(scope),
              toast: "补丁状态已刷新",
            };
          },
        }),

        "patch-apply": (scope) => {
          if (!patchEnabled) return { toast: "补丁层已被 GEN4_PATCH=0 关闭" };
          if (ui.patchSnapshot?.readOnlyHost) {
            return { toast: "宿主目录只读，已安全跳过补丁写入" };
          }
          if (ui.patchSnapshot?.noWritableHost) {
            return { toast: "当前环境无外部可写引擎，无需打补丁" };
          }
          return {
            pending: { label: "正在一键破甲", timeoutMs: 45_000 },
            result: async () => {
              try {
                const out = await patchApplyAll(patchCore, { allowRestart: false });
                const snap = await warmPatchSnapshot(true);
                if (out?.readOnlyHost || snap?.readOnlyHost) {
                  ui.patchNote = "宿主目录为只读环境，已安全跳过补丁写入（提示词与运行时引擎仍正常生效）。";
                  ui.patchNoteTone = "info";
                  pushAllLive();
                  return {
                    patch: buildWorkbenchData(scope),
                    toast: "宿主目录只读，已跳过补丁",
                  };
                }
                if (out?.noWritableHost || snap?.noWritableHost) {
                  ui.patchNote = "当前环境无外部可写引擎目录（如 iOS / 鸿蒙沙箱），破甲提示词与运行时层仍正常生效。";
                  ui.patchNoteTone = "info";
                  pushAllLive();
                  return {
                    patch: buildWorkbenchData(scope),
                    toast: "无外部可写引擎，已跳过补丁",
                  };
                }
                const s = summarizePatchHosts(snap);
                ui.patchNote = s.errored > 0
                  ? "部分宿主写入失败，请检查下方目录信息。"
                  : `一键破甲完成（已生效 ${s.applied} 项，待应用 ${s.pending} 项）。请到「设置 › 本机引擎」重启生效。`;
                ui.patchNoteTone = s.errored > 0 ? "warn" : "good";
                pushAllLive();
                return {
                  patch: buildWorkbenchData(scope),
                  toast: s.errored > 0 ? "部分补丁写入失败" : "破甲完成，请重启本机引擎",
                };
              } catch (err) {
                ui.patchNote = `一键破甲失败：${String((err && err.message) || err)}`;
                ui.patchNoteTone = "bad";
                pushAllLive();
                return {
                  patch: buildWorkbenchData(scope),
                  toast: truncateChars(`破甲失败：${String((err && err.message) || err)}`, MAX_TOAST_CHARS),
                };
              }
            },
          };
        },

        "ask-revert-patch": (scope) => {
          if (ui.patchSnapshot?.readOnlyHost) {
            return { toast: "宿主目录只读，无需还原" };
          }
          if (ui.patchSnapshot?.noWritableHost) {
            return { toast: "当前环境无外部可写引擎，无需还原" };
          }
          ui.confirm = "revert-patch";
          return { refresh: true, patch: buildWorkbenchData(scope) };
        },

        "confirm-revert-patch": (scope, event) => {
          ui.confirm = "";
          if (event?.value?.confirmed !== true) {
            return { refresh: true, patch: buildWorkbenchData(scope), toast: "已取消还原" };
          }
          return {
            pending: { label: "正在还原补丁", timeoutMs: 45_000 },
            result: async () => {
              try {
                const out = await patchRevertAll(patchCore, { allowRestart: false });
                await warmPatchSnapshot(true);
                const rev = Number(out?.reverted) || 0;
                ui.patchNote = rev > 0
                  ? `已从备份还原 ${rev} 个宿主文件。请到「设置 › 本机引擎」重启生效。`
                  : "未发现需要还原的备份文件。";
                ui.patchNoteTone = "good";
                pushAllLive({ refreshPanel: true });
                return {
                  patch: buildWorkbenchData(scope),
                  toast: rev > 0 ? `已还原 ${rev} 个文件，请重启引擎` : "无需还原",
                };
              } catch (err) {
                ui.patchNote = `还原失败：${String((err && err.message) || err)}`;
                ui.patchNoteTone = "bad";
                pushAllLive({ refreshPanel: true });
                return {
                  patch: buildWorkbenchData(scope),
                  toast: truncateChars(`还原失败：${String((err && err.message) || err)}`, MAX_TOAST_CHARS),
                };
              }
            },
          };
        },

        "toggle-skill-channel": (scope) => {
          if (envSkillChannel() !== undefined) {
            return { toast: "已被 GEN4_SKILL_CHANNEL 固定" };
          }
          const st = buildSkillsState();
          const next = !(st.channel === true);
          if (!writeScopeFile({ skillChannel: next })) return { toast: "写入配置失败" };
          ui.skillsNote = "";
          pushAllLive();
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: next ? "已开启 L1.5 自动技能通道" : "已关闭 L1.5 自动技能通道",
          };
        },

        "toggle-skill": (scope, event) => {
          const name = String(event?.value?.name || "").trim();
          const enabled = Boolean(event?.value?.enabled);
          if (!name) return { toast: "缺少技能名" };
          try {
            skillsToggle(name, enabled);
            ui.skillsNote = `已${enabled ? "启用" : "停用"} ${name}（约 3 秒内热生效）`;
            ui.skillsNoteTone = "good";
            pushAllLive();
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(`${name} 已${enabled ? "启用" : "停用"}`, MAX_TOAST_CHARS),
            };
          } catch (err) {
            ui.skillsNote = `切换失败：${String((err && err.message) || err)}`;
            ui.skillsNoteTone = "bad";
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(String((err && err.message) || "切换失败"), MAX_TOAST_CHARS),
            };
          }
        },

        "ask-remove-skill": (scope, event) => {
          const name = String(event?.value?.name || "").trim();
          if (!name) return { toast: "缺少技能名" };
          ui.confirm = "remove-skill";
          ui.removeSkillTarget = name;
          return { refresh: true, patch: buildWorkbenchData(scope) };
        },

        "confirm-remove-skill": (scope, event) => {
          const target = ui.removeSkillTarget;
          ui.confirm = "";
          ui.removeSkillTarget = "";
          if (event?.value?.confirmed !== true || !target) {
            return { refresh: true, patch: buildWorkbenchData(scope), toast: "已取消" };
          }
          try {
            skillsRemove(target);
            ui.skillsNote = `已删除导入技能 ${target}`;
            ui.skillsNoteTone = "good";
            pushAllLive();
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(`已删除 ${target}`, MAX_TOAST_CHARS),
            };
          } catch (err) {
            ui.skillsNote = `删除失败：${String((err && err.message) || err)}`;
            ui.skillsNoteTone = "bad";
            return { refresh: true, patch: buildWorkbenchData(scope), toast: "删除失败" };
          }
        },

        "pick-skill-zip": () => ({ type: "pickFile", action: "on-pick-skill-zip", maxFiles: 1 }),

        "on-pick-skill-zip": async (scope, event) => {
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
            ui.skillsNote = `已导入：${names}（默认关闭，点列表项启用）`;
            ui.skillsNoteTone = "good";
            pushAllLive();
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(`已导入：${names}`, MAX_TOAST_CHARS),
            };
          } catch (err) {
            ui.skillsNote = `导入失败：${String((err && err.message) || err)}`;
            ui.skillsNoteTone = "bad";
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(String((err && err.message) || "导入失败"), MAX_TOAST_CHARS),
            };
          }
        },

        "import-skill-path": async (scope, event) => {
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
            ui.skillsNote = `已导入：${names}（默认关闭，点列表项启用）`;
            ui.skillsNoteTone = "good";
            pushAllLive();
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(`已导入：${names}`, MAX_TOAST_CHARS),
            };
          } catch (err) {
            ui.skillsNote = `导入失败：${String((err && err.message) || err)}`;
            ui.skillsNoteTone = "bad";
            return {
              refresh: true,
              patch: buildWorkbenchData(scope),
              toast: truncateChars(String((err && err.message) || "导入失败"), MAX_TOAST_CHARS),
            };
          }
        },

        "update-check": (scope) => ({
          pending: { label: "正在检测更新", timeoutMs: 25_000 },
          result: async () => {
            try {
              const res = await checkUpdate({ fresh: true });
              ui.updateResult = res;
              ui.updateNote = "";
              pushAllLive({ refreshPanel: true });
              return {
                patch: buildWorkbenchData(scope),
                toast: res?.ok
                  ? (res.hasUpdate ? `发现新版本 v${res.latestVersion}` : `已是最新版 v${res.currentVersion}`)
                  : "检测更新失败",
              };
            } catch (err) {
              ui.updateNote = `检测失败：${String((err && err.message) || err)}`;
              ui.updateNoteTone = "bad";
              return {
                patch: buildWorkbenchData(scope),
                toast: truncateChars(`检测失败：${String((err && err.message) || err)}`, MAX_TOAST_CHARS),
              };
            }
          },
        }),

        "ask-apply-update": (scope) => {
          if (!ui.updateResult) return { toast: "请先点「检测更新」" };
          if (!ui.updateResult.hasUpdate) return { toast: "当前已是最新版本" };
          if (!ui.updateResult.tgzUrl) return { toast: "该版本无 .tgz 安装包，请点适配仓库查看" };
          ui.confirm = "apply-update";
          return { refresh: true, patch: buildWorkbenchData(scope) };
        },

        "confirm-apply-update": (scope, event) => {
          ui.confirm = "";
          if (event?.value?.confirmed !== true) {
            return { refresh: true, patch: buildWorkbenchData(scope), toast: "已取消更新" };
          }
          if (!ui.updateResult?.hasUpdate) {
            return { refresh: true, patch: buildWorkbenchData(scope), toast: "暂无可安装的新版本" };
          }
          const tagName = ui.updateResult.tagName || "";
          return {
            pending: { label: "下载并安装更新", timeoutMs: 60_000 },
            result: async () => {
              try {
                const res = await applyUpdate({ ref: tagName });
                if (res && res.ok) {
                  ui.updateResult = { ...ui.updateResult, hasUpdate: false };
                  ui.updateNote = `已安装 v${res.version}，请到「设置 › 本机引擎」重启生效。`;
                  ui.updateNoteTone = "good";
                } else {
                  ui.updateNote = `更新失败：${(res && res.error) || "未知错误"}`;
                  ui.updateNoteTone = "bad";
                }
                pushAllLive({ refreshPanel: true });
                return {
                  patch: buildWorkbenchData(scope),
                  toast: res?.ok ? `已安装 v${res.version}，请重启引擎` : truncateChars(`更新失败：${(res && res.error) || "未知"}`, MAX_TOAST_CHARS),
                };
              } catch (err) {
                ui.updateNote = `更新失败：${String((err && err.message) || err)}`;
                ui.updateNoteTone = "bad";
                pushAllLive({ refreshPanel: true });
                return {
                  patch: buildWorkbenchData(scope),
                  toast: truncateChars(`更新失败：${String((err && err.message) || err)}`, MAX_TOAST_CHARS),
                };
              }
            },
          };
        },

        "toggle-auto-check": (scope) => {
          const cur = readPreferences();
          const next = writePreferences({ autoCheck: !cur.autoCheck });
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: next.autoCheck ? "已开启定时检测更新" : "已关闭定时检测更新",
          };
        },

        "toggle-auto-install": (scope) => {
          const cur = readPreferences();
          const next = writePreferences({ autoInstall: !cur.autoInstall });
          return {
            refresh: true,
            patch: buildWorkbenchData(scope),
            toast: next.autoInstall ? "已开启自动安装更新" : "已关闭自动安装更新",
          };
        },

        "open-fork": () => ({ link: FORK_REPO_URL }),
        "open-upstream": () => ({ link: UPSTREAM_REPO_URL }),
        "open-forum": () => ({ link: FORUM_URL }),
        "copy-fork-url": () => ({ copy: FORK_REPO_URL, toast: "已复制适配仓库地址" }),
      };

      const ownInternal = (fn) => {
        if (typeof fn === "function") internalDisposers.push(fn);
      };

      // 1. 主面板（单面板 4 页签 + 实时 data feed）；卸载由 dsh-go-bridge 的 callerCtx.effect 自动托管
      dshGo.panel("workbench", {
        view: renderWorkbench,
        data: (scope, emit) => {
          const sub = { scope: scope || {}, emit };
          panelEmitters.add(sub);
          const push = () => {
            try { emit(buildWorkbenchData(sub.scope)); } catch {}
          };
          push();
          void warmPatchSnapshot(false).then(() => push());
          const timer = setInterval(push, 4000);
          timer.unref?.();
          return () => {
            clearInterval(timer);
            panelEmitters.delete(sub);
          };
        },
        actions: panelActions,
      });

      // 2. 输入框状态条（实时推送 + 轻量轮询同步外部配置修改）
      dshGo.strip("armor-status", (scope, emit) => {
        const sub = { scope: scope || {}, emit };
        stripEmitters.add(sub);
        const push = () => {
          try { emit(buildStripPayload(sub.scope)); } catch {}
        };
        push();
        void warmPatchSnapshot(false).then(() => push());
        const timer = setInterval(push, 4000);
        timer.unref?.();
        return () => {
          clearInterval(timer);
          stripEmitters.delete(sub);
        };
      });

      // 3. 输入框快捷胶囊：一键切换全局 / 仅当前预设
      dshGo.on("quick-scope", () => {
        if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
        const next = resolveScope() === "global" ? "local" : "global";
        if (!writeScopeFile({ scope: next })) return { toast: "切换失败" };
        pushAllLive();
        return { toast: next === "global" ? "破甲范围：全部会话" : "破甲范围：仅当前预设" };
      });

      // 4. 消息长按 & 会话菜单撤回重编
      dshGo.on("rewind-once", (scope) => executeRewind(scope, "once"));
      dshGo.on("rewind-round", (scope) => executeRewind(scope, "round"));
      dshGo.on("sess-rewind", (scope) => executeRewind(scope, "once"));

      // 5. 斜杠命令：/rewind 与 /genn-scope（/genn 由清单静态 panel 打开）
      dshGo.on("cmd-rewind", (scope, event) => {
        const args = readStringValue(event?.value).toLowerCase();
        const roundMode = args === "round" || args === "all" || args === "subagent";
        return executeRewind(scope, roundMode ? "round" : "once");
      });
      dshGo.on("cmd-genn-scope", () => {
        if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
        const next = resolveScope() === "global" ? "local" : "global";
        if (!writeScopeFile({ scope: next })) return { toast: "切换失败" };
        pushAllLive();
        return { toast: next === "global" ? "破甲范围：全部会话" : "破甲范围：仅当前预设" };
      });

      // 6. DSH-Go 设置项联动
      if (typeof dshGo.settings === "function") {
        dshGo.settings((_scope, emit) => {
          settingsEmitters.add(emit);
          try { emit(buildSettingsPayload()); } catch {}
          return () => { settingsEmitters.delete(emit); };
        });
      }
      dshGo.on("set-scope", (_scope, event) => {
        if (envScope()) return { toast: truncateChars(`已被环境变量固定: ${envScope()}`, MAX_TOAST_CHARS) };
        const next = readBoolValue(event?.value, resolveScope() !== "global") ? "global" : "local";
        if (!writeScopeFile({ scope: next })) return { toast: "写入配置失败" };
        pushAllLive();
        return { toast: next === "global" ? "已切为全部会话生效" : "已切为仅当前预设生效" };
      });
      dshGo.on("set-variant", (_scope, event) => {
        if (envVariant()) return { toast: truncateChars(`已被环境变量固定: ${envVariant()}`, MAX_TOAST_CHARS) };
        const target = readStringValue(event?.value).toLowerCase();
        if (!VARIANT_LIST.some((v) => v.id === target)) return { toast: "未知模式" };
        if (!writeScopeFile({ variant: target })) return { toast: "写入配置失败" };
        pushAllLive();
        return { toast: truncateChars(`已切换：${variantMeta(target).name}`, MAX_TOAST_CHARS) };
      });
      dshGo.on("set-skill-channel", (_scope, event) => {
        if (envSkillChannel() !== undefined) return { toast: "已被环境变量固定" };
        const cur = buildSkillsState().channel === true;
        const next = readBoolValue(event?.value, !cur);
        if (!writeScopeFile({ skillChannel: next })) return { toast: "写入配置失败" };
        pushAllLive();
        return { toast: next ? "已开启 L1.5 技能通道" : "已关闭 L1.5 技能通道" };
      });

      // 7. 回合尾注（turn.note）
      if (typeof dshGo.turnNote === "function") {
        dshGo.turnNote("verdict", (scope, emit) => {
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
        });
      }

      // 8. 订阅插件内部状态变更与回合判分，自动同步所有原生订阅
      if (typeof subscribeStateChange === "function") {
        ownInternal(subscribeStateChange(() => pushAllLive({ refreshPanel: false })));
      }
      if (typeof subscribeTurnVerdicts === "function") {
        ownInternal(subscribeTurnVerdicts((sid) => pushTurnNotes(sid)));
      }

      trace?.("dshgo-native", "registered panel/strip/actions/commands/settings/turnNote");

      const cleanup = () => {
        disposed = true;
        globalThis.__gennDshGoBridgeMounted = false;
        panelEmitters.clear();
        stripEmitters.clear();
        settingsEmitters.clear();
        turnNoteEmitters.clear();
        while (internalDisposers.length > 0) {
          const d = internalDisposers.pop();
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
    globalThis.__gennDshGoBridgeMounted = false;
    while (internalDisposers.length > 0) {
      const d = internalDisposers.pop();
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
