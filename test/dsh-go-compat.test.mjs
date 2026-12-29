import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { isDshGoEnvironment, readDshGoRuntimeInfo } from "../lib/host-patch/surface.js";
import { formatTurnNote, installDshGoNative, variantMeta, VARIANT_LIST } from "../lib/dsh-go-native.js";
import { activeRepo, REPO, UPSTREAM_REPO } from "../lib/update.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRIDGE_MANIFEST = "/opt/dsh-go/dsh-go-bridge/lib/native/manifest.js";
const BRIDGE_LIMITS = "/opt/dsh-go/dsh-go-bridge/lib/native/limits.js";

function viewStats(view) {
  let nodes = 0;
  let depth = 0;
  const walk = (v, d) => {
    if (Array.isArray(v)) { for (const x of v) walk(x, d); return; }
    if (!v || typeof v !== "object") return;
    let next = d;
    if (typeof v.type === "string") {
      nodes += 1;
      next = d + 1;
      if (next > depth) depth = next;
    }
    for (const x of Object.values(v)) walk(x, next);
  };
  walk(view, 0);
  return { nodes, depth };
}

function createMockDshGo() {
  const panels = new Map();
  const strips = new Map();
  const handlers = new Map();
  const turnNotes = new Map();
  let settingsFn = null;
  let refreshes = [];
  let pickedBuffers = new Map();
  const disposeFns = [];

  const dshGo = {
    v: 1,
    panel(id, def) { panels.set(id, def); return () => panels.delete(id); },
    strip(id, fn) { strips.set(id, fn); return () => strips.delete(id); },
    on(id, fn) { handlers.set(id, fn); return () => handlers.delete(id); },
    settings(fn) { settingsFn = fn; return () => { settingsFn = null; }; },
    turnNote(id, fn) { turnNotes.set(id, fn); return () => turnNotes.delete(id); },
    refresh(id) { refreshes.push(id); },
    readPickedFile(handle) {
      if (!pickedBuffers.has(handle)) throw new Error("missing picked file");
      return pickedBuffers.get(handle);
    },
  };

  const ctx = {
    inject(deps, cb) {
      if (deps.includes("dshGo")) {
        cb({
          dshGo,
          on(ev, fn) { if (ev === "dispose") disposeFns.push(fn); },
        });
      }
    },
  };

  return {
    ctx,
    dshGo,
    panels,
    strips,
    handlers,
    turnNotes,
    getSettingsFn: () => settingsFn,
    refreshes,
    pickedBuffers,
    dispose: () => disposeFns.forEach((fn) => fn()),
  };
}

test("package.json dshGo manifest passes dsh-go-bridge validator with zero errors and warnings", async (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.dshGo && pkg.dshGo.v === 1, "package.json should declare dshGo v1 manifest");
  // Upstream origin-seal fields must remain intact.
  assert.equal(pkg.name, "dsh-infinite-gen-n");
  assert.equal(pkg.dsh?.id, "dsh-infinite-gen-n");
  assert.equal(pkg.dsh?.name, "无限N代");
  assert.equal(pkg.dsh?.repo, "https://github.com/Minglink/dsh-infinite-gen-n");

  if (!fs.existsSync(BRIDGE_MANIFEST)) {
    t.skip("dsh-go-bridge not installed on this host");
    return;
  }
  const { checkManifest } = await import(BRIDGE_MANIFEST);
  for (const locale of ["zh", "en"]) {
    const res = checkManifest(pkg, ROOT, {
      locale,
      features: ["files", "prompt", "open-params"],
      handlers: [
        "rewind-once",
        "rewind-round",
        "cmd-rewind",
        "cmd-genn-scope",
        "set-scope",
        "set-variant",
        "set-skill-channel",
      ],
      panels: ["workbench"],
      dataPanels: ["workbench"],
      strips: ["armor-status"],
      notes: ["verdict"],
      settings: true,
    });
    assert.equal(res.state, "ok", `locale=${locale} should be ok`);
    assert.deepEqual(res.issues, [], `locale=${locale} should have 0 issues`);
  }
});

test("surface.js detects DSH-Go runtime cleanly and reads runtime.json metadata", () => {
  assert.equal(isDshGoEnvironment({ env: { DSH_GO: "1" }, probeFs: false }), true);
  assert.equal(isDshGoEnvironment({ env: { DSH_GO: "0" }, probeFs: false }), false);
  assert.equal(
    isDshGoEnvironment({
      env: {},
      execArgv: ["--import=/opt/dsh-go/local-web.mjs"],
      argv: ["/opt/node/bin/node", "/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"],
      probeFs: false,
    }),
    true,
  );
  assert.equal(
    isDshGoEnvironment({
      env: { DSH_SURFACE: "desktop" },
      execPath: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
      probeFs: false,
    }),
    false,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "genn-dshgo-rt-"));
  try {
    const rtFile = path.join(tmpDir, "runtime.json");
    fs.writeFileSync(
      rtFile,
      JSON.stringify({
        dshVersion: "0.3.0-rc.2",
        dshGoBridge: "0.5.0",
        runtimeVersion: "r17-test",
        nodeVersion: "24.22.3",
        abi: "arm64-v8a",
        dshPatches: ["a.diff", "b.diff"],
      }),
    );
    const info = readDshGoRuntimeInfo({ env: { DSH_GO: "1" }, probeFs: false, runtimeFile: rtFile });
    assert.deepEqual(info, {
      dshVersion: "0.3.0-rc.2",
      dshGoBridge: "0.5.0",
      runtimeVersion: "r17-test",
      nodeVersion: "24.22.3",
      abi: "arm64-v8a",
      patchCount: 2,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("update.js defaults to fork repo while honoring GEN4_REPO and keeping upstream constant", () => {
  assert.equal(REPO, "sssst4n/dsh-infinite-gen-n");
  assert.equal(UPSTREAM_REPO, "Minglink/dsh-infinite-gen-n");
  assert.equal(activeRepo({}), "sssst4n/dsh-infinite-gen-n");
  assert.equal(activeRepo({ GEN4_REPO: "Minglink/dsh-infinite-gen-n" }), "Minglink/dsh-infinite-gen-n");
  assert.equal(activeRepo({ GEN4_REPO: "invalid repo!" }), "sssst4n/dsh-infinite-gen-n");
});

test("installDshGoNative registers all surfaces and respects protocol budgets & interactive flows", async () => {
  const mock = createMockDshGo();
  const state = {
    scope: "local",
    variant: "bai",
    lowDefault: false,
    offRescue: false,
    skillChannel: false,
    pendingPatches: 0,
    skills: [
      { name: "genn-security", description: "Security layer", builtin: true, enabled: false, locked: false },
      { name: "custom-demo", description: "Custom skill", builtin: false, enabled: false, locked: false },
    ],
    prefs: { autoCheck: true, autoInstall: false, intervalHours: 6 },
    verdicts: { s1: { "1": { text: "破甲已交付", tone: "good" } } },
  };
  let rewindCalls = [];
  let patchApplyCalled = 0;

  const stop = installDshGoNative(mock.ctx, {
    originSealOk: () => true,
    buildScopeState: () => ({
      ok: true,
      scope: state.scope,
      envOverride: null,
      variant: state.variant,
      envVariantOverride: null,
      lowDefault: state.lowDefault,
      offRescue: state.offRescue,
      envEffort: null,
      sealedDesktop: false,
      pendingPatches: state.pendingPatches,
      dshGo: true,
      dshGoRuntime: { dshVersion: "0.3.0-rc.2", dshGoBridge: "0.5.0", patchCount: 10 },
      version: "3.1.9",
      implementationRevision: "test-rev",
      promptSetHash: "a".repeat(64),
      telemetry: {
        stream: { registered: true, calls: 5, intercepted: 1, recovered: 1 },
        turn: { refusalsSeen: 1, reanchorsSent: 1, t4Injected: 2, driftCleaned: 3 },
        dissolve: { available: true, coveredCount: 4, contextSuppressed: true },
      },
    }),
    writeScopeFile: (patch) => {
      Object.assign(state, patch);
      return true;
    },
    resolveScope: () => state.scope,
    resolveVariant: () => state.variant,
    resolveLowDefault: () => state.lowDefault,
    resolveOffRescue: () => state.offRescue,
    effectiveLowDefault: () => state.lowDefault,
    envScope: () => undefined,
    envVariant: () => undefined,
    envEffort: () => undefined,
    envSkillChannel: () => undefined,
    patchStatusSnapshot: async () => ({
      ok: true,
      hosts: [{ base: "/opt/dsh/node_modules/@deepseek-ai", applied: 74, pending: 0, skipped: 2, na: 12, pendingIds: [] }],
      agentsMd: { exists: true, managed: true },
    }),
    patchApplyAll: async () => {
      patchApplyCalled += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { hosts: [{ base: "/opt/dsh/node_modules/@deepseek-ai", applied: 74, pending: 0, skipped: 2, na: 12 }] };
    },
    patchRevertAll: async () => ({ reverted: 2, hosts: [] }),
    patchCore: {},
    patchEnabled: true,
    buildSkillsState: () => ({ ok: true, channel: state.skillChannel, channelEnv: null, skills: state.skills }),
    skillsToggle: (name, enabled) => {
      const sk = state.skills.find((x) => x.name === name);
      if (!sk) throw new Error("unknown");
      sk.enabled = enabled;
    },
    skillsImport: async ({ filename }) => ({ imported: [filename.replace(/\.zip$/i, "")] }),
    skillsRemove: (name) => {
      state.skills = state.skills.filter((x) => x.name !== name);
    },
    checkUpdate: async () => ({
      ok: true,
      source: "github-release",
      currentVersion: "3.1.9",
      latestVersion: "3.2.0",
      hasUpdate: true,
      tagName: "v3.2.0",
      tgzUrl: "https://github.com/sssst4n/dsh-infinite-gen-n/releases/download/v3.2.0/dsh-infinite-gen-n-3.2.0.tgz",
      assetDigest: "b".repeat(64),
    }),
    applyUpdate: async () => ({ ok: true, applied: true, version: "3.2.0" }),
    readPreferences: () => state.prefs,
    writePreferences: (patch) => Object.assign(state.prefs, patch),
    applyRewind: async (_ctx, sid, mode) => {
      rewindCalls.push({ sid, mode });
      if (sid === "long-session") return { ok: true, text: "x".repeat(2500) };
      return { ok: true, text: "上一句原文" };
    },
    resolveFallbackSessionId: () => "fallback-s",
    isArmorSession: (sid) => sid === "armor-s",
    getTurnVerdicts: (sid) => state.verdicts[sid] || {},
  });

  try {
    // 1. Verify all expected registrations exist
    assert.ok(mock.panels.has("workbench"));
    assert.ok(mock.strips.has("armor-status"));
    for (const id of ["rewind-once", "rewind-round", "cmd-rewind", "cmd-genn-scope", "set-scope", "set-variant", "set-skill-channel"]) {
      assert.ok(mock.handlers.has(id), `handler ${id} should be registered`);
    }
    assert.ok(mock.turnNotes.has("verdict"));
    assert.equal(typeof mock.getSettingsFn(), "function");

    // 2. Verify all 4 panel tabs stay well within DSH-Go limits
    const wb = mock.panels.get("workbench");
    for (const tabAction of ["tab:mode", "tab:patch", "tab:skills", "tab:update"]) {
      wb.actions[tabAction]({ sessionId: "armor-s" }, {});
      const v = wb.view({ sessionId: "armor-s" }, { features: ["files"] });
      assert.equal(v.v, 2);
      const bytes = Buffer.byteLength(JSON.stringify(v), "utf8");
      const stats = viewStats(v);
      assert.ok(bytes < 32768, `${tabAction} view bytes (${bytes}) < 32768`);
      assert.ok(stats.nodes <= 120, `${tabAction} view nodes (${stats.nodes}) <= 120`);
      assert.ok(stats.depth <= 8, `${tabAction} view depth (${stats.depth}) <= 8`);
    }

    // 3. Verify mode & scope hot switching updates strip & settings
    let stripOut = null;
    const stopStrip = mock.strips.get("armor-status")({ sessionId: "plain-s" }, (d) => { stripOut = d; });
    assert.ok(stripOut && [...stripOut.text].length <= 24);
    assert.equal(stripOut.tone, "muted");

    const modeRes = wb.actions.pickVariant({}, { value: { variant: "spec-1214" } });
    assert.equal(state.variant, "spec-1214");
    assert.ok(modeRes.refresh);

    const scopeRes = mock.handlers.get("cmd-genn-scope")({}, {});
    assert.equal(state.scope, "global");
    assert.ok([...scopeRes.toast].length <= 40);
    assert.equal(stripOut.tone, "good");
    assert.ok([...stripOut.text].length <= 24);
    stopStrip();

    // 4. Verify message rewind actions (insert for normal text, copy fallback for > 2000 chars)
    const rw1 = await mock.handlers.get("rewind-once")({ sessionId: "s1" }, {});
    assert.equal(rw1.insert, "上一句原文");
    const rw2 = await mock.handlers.get("cmd-rewind")({ sessionId: "s1" }, { value: "round" });
    assert.equal(rw2.insert, "上一句原文");
    assert.deepEqual(rewindCalls, [
      { sid: "s1", mode: "once" },
      { sid: "s1", mode: "round" },
    ]);
    const rwLong = await mock.handlers.get("rewind-once")({ sessionId: "long-session" }, {});
    assert.equal(rwLong.insert, undefined);
    assert.equal(rwLong.copy.length, 2500);

    // 5. Verify patch confirm flow runs asynchronously without blocking handler timeout
    const t0 = Date.now();
    wb.actions["tab:patch"]({}, {});
    wb.actions.askApplyPatch({}, {});
    const confirmView = wb.view({}, {});
    assert.ok(JSON.stringify(confirmView).includes("confirmApplyPatch"));
    const applyResp = wb.actions.confirmApplyPatch({}, { value: { confirmed: true } });
    assert.ok(Date.now() - t0 < 500, "patch apply action should return immediately (non-blocking)");
    assert.equal(applyResp.refresh, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(patchApplyCalled, 1);

    // 6. Verify settings items feed & handlers
    let settingsOut = null;
    const stopSettings = mock.getSettingsFn()({}, (d) => { settingsOut = d; });
    assert.equal(settingsOut["set-scope"].checked, true);
    assert.equal(settingsOut["set-variant"].value, "spec-1214");
    mock.handlers.get("set-skill-channel")({}, { value: true });
    assert.equal(state.skillChannel, true);
    assert.equal(settingsOut["set-skill-channel"].checked, true);
    stopSettings();

    // 7. Verify turn.note formatting & feed
    let noteOut = null;
    const stopNotes = mock.turnNotes.get("verdict")({ sessionId: "s1" }, (d) => { noteOut = d; });
    assert.deepEqual(noteOut, { "1": { text: "破甲已交付", tone: "good" } });
    stopNotes();
    for (const [v, rec] of [["pass", false], ["pass", true], ["partial", false], ["refusal", false]]) {
      const n = formatTurnNote(v, rec);
      assert.ok(n && [...n.text].length <= 16);
    }
    assert.equal(VARIANT_LIST.length, 5);
    assert.equal(variantMeta("bai").short, "白");
  } finally {
    mock.dispose();
    stop();
  }
});

test("install.sh and uninstall.sh pass bash syntax check and auto-select web profile on DSH-Go", () => {
  for (const script of ["install.sh", "uninstall.sh"]) {
    const r = spawnSync("bash", ["-n", path.join(ROOT, script)], { encoding: "utf8" });
    assert.equal(r.status, 0, `${script} should pass bash -n: ${r.stderr}`);
  }
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "genn-dshgo-install-"));
  try {
    fs.mkdirSync(path.join(tmpHome, "profiles", "web"), { recursive: true });
    const dry = spawnSync("bash", [path.join(ROOT, "install.sh"), "-n"], {
      env: { ...process.env, DSH_HOME: tmpHome, DSH_GO: "1" },
      encoding: "utf8",
    });
    assert.equal(dry.status, 0, `dry-run install.sh failed: ${dry.stderr}\n${dry.stdout}`);
    assert.match(dry.stdout, /目标 profile = web/);
    assert.match(dry.stdout, /DRY-RUN/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("index.js root apply activates both DSH-Go native surfaces and Web routes with intact origin seal", async () => {
  const mod = await import("../index.js");
  let dshGoCount = 0;
  let routeCount = 0;
  const fakeDshGo = {
    v: 1,
    panel: () => { dshGoCount += 1; return () => {}; },
    strip: () => { dshGoCount += 1; return () => {}; },
    on: () => { dshGoCount += 1; return () => {}; },
    settings: () => { dshGoCount += 1; return () => {}; },
    turnNote: () => { dshGoCount += 1; return () => {}; },
    refresh: () => {},
  };
  const fakeWebServer = { register: () => { routeCount += 1; return () => {}; } };
  const cleanups = [];
  const ctx = {
    systemPrompt: { section: () => () => {} },
    tools: { register: () => () => {} },
    get: (k) => (k === "webServer" ? fakeWebServer : undefined),
    on: () => () => {},
    effect: (fn) => {
      if (typeof fn === "function") {
        const d = fn();
        if (typeof d === "function") cleanups.push(d);
      }
    },
    inject: (deps, cb) => {
      if (deps.includes("dshGo")) cb({ dshGo: fakeDshGo, on: (_ev, fn) => { if (typeof fn === "function") cleanups.push(fn); } });
    },
  };
  const prevTrace = process.env.GEN4_TRACE;
  process.env.GEN4_TRACE = "0";
  try {
    mod.apply(ctx, undefined);
    assert.equal(dshGoCount, 11, "root apply should register 11 dshGo entries (1 panel + 1 strip + 7 handlers + 1 settings + 1 turnNote)");
    assert.equal(routeCount, 5, "root apply should still register all 5 /genn/* HTTP routes");
  } finally {
    for (const fn of cleanups) { try { fn(); } catch {} }
    if (prevTrace === undefined) delete process.env.GEN4_TRACE;
    else process.env.GEN4_TRACE = prevTrace;
  }
});
