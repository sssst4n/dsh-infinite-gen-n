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
const BRIDGE_EFFECTS = "/opt/dsh-go/dsh-go-bridge/lib/native/effects.js";

function viewStats(view) {
  let nodes = 0;
  let depth = 0;
  const maxRowCols = [];
  const badActions = [];
  const walk = (v, d) => {
    if (Array.isArray(v)) { for (const x of v) walk(x, d); return; }
    if (!v || typeof v !== "object") return;
    let next = d;
    if (typeof v.type === "string") {
      nodes += 1;
      next = d + 1;
      if (next > depth) depth = next;
      if (v.type === "row" && Array.isArray(v.children)) {
        const isMetricRow = v.children.every((c) => c?.type === "metric");
        if (!isMetricRow) maxRowCols.push(v.children.length);
      }
      if (v.type === "actions" && Array.isArray(v.items)) {
        for (const it of v.items) {
          if (typeof it?.action === "string" && it.action.includes(":")) badActions.push(it.action);
        }
      }
      if (v.type === "list" && Array.isArray(v.items)) {
        for (const it of v.items) {
          if (it?.action && (typeof it.action !== "object" || typeof it.action.id !== "string" || it.action.id.includes(":"))) {
            badActions.push(JSON.stringify(it.action));
          }
        }
      }
    }
    for (const x of Object.values(v)) walk(x, next);
  };
  walk(view, 0);
  return { nodes, depth, maxButtonRowCols: Math.max(0, ...maxRowCols), badActions };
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
        "quick-scope",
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

test("installDshGoNative registers all surfaces, obeys mobile 2-col layout, and passes real bridge effect checks", async () => {
  const mock = createMockDshGo();
  const bridgeEffects = fs.existsSync(BRIDGE_EFFECTS) ? await import(BRIDGE_EFFECTS) : null;
  const effectOpts = (extra = {}) => ({
    panels: new Set(["workbench"]),
    source: "workbench",
    userGesture: true,
    capabilities: { declared: ["files"], features: ["files"] },
    ...extra,
  });

  const assertValidImmediate = (res, label) => {
    if (!bridgeEffects) return;
    const norm = bridgeEffects.checkEffects(res, effectOpts());
    assert.equal(norm.violation, false, `${label}: unexpected effect violation: ${JSON.stringify(norm.issues)}`);
    assert.deepEqual(norm.issues, [], `${label}: unexpected effect issues: ${JSON.stringify(norm.issues)}`);
  };

  const assertValidPending = async (res, label) => {
    assert.ok(res && res.pending && typeof res.result === "function", `${label}: should return pending descriptor`);
    if (!bridgeEffects) return await res.result();
    const split = bridgeEffects.splitPending(res);
    assert.equal(split?.ok, true, `${label}: invalid pending descriptor: ${JSON.stringify(split?.issues)}`);
    assert.deepEqual(split.issues, [], `${label}: pending warnings: ${JSON.stringify(split.issues)}`);
    const resolved = await split.work();
    const norm = bridgeEffects.checkEffects(resolved, effectOpts({ deferred: true }));
    assert.equal(norm.violation, false, `${label} deferred violation: ${JSON.stringify(norm.issues)}`);
    assert.deepEqual(norm.issues, [], `${label} deferred issues: ${JSON.stringify(norm.issues)}`);
    return resolved;
  };

  const state = {
    scope: "local",
    variant: "bai",
    lowDefault: false,
    offRescue: false,
    skillChannel: false,
    pendingPatches: 0,
    activeTurn: false,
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
    resolveLowDefault: () => state.lowDefault,
    resolveOffRescue: () => state.offRescue,
    envScope: () => undefined,
    envVariant: () => undefined,
    envEffort: () => undefined,
    envSkillChannel: () => undefined,
    patchStatusSnapshot: async () => ({
      ok: true,
      hosts: [{ base: "/opt/dsh/node_modules/@deepseek-ai", applied: 74, pending: 0, skipped: 2, na: 12, pendingIds: [] }],
      agentsMd: { exists: true, managed: true, gennManaged: true },
    }),
    patchApplyAll: async () => {
      patchApplyCalled += 1;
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
      notes: "DSH-Go native UI improvements",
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
    getSessionPresetId: (sid) => (sid === "armor-s" ? "armor-bai" : "standard"),
    isArmorSession: (sid) => sid === "armor-s",
    isTurnActive: () => state.activeTurn,
    getTurnVerdicts: (sid) => state.verdicts[sid] || {},
  });

  try {
    // 1. Verify all expected registrations exist
    assert.ok(mock.panels.has("workbench"));
    assert.ok(mock.strips.has("armor-status"));
    for (const id of [
      "quick-scope",
      "rewind-once",
      "rewind-round",
      "cmd-rewind",
      "cmd-genn-scope",
      "set-scope",
      "set-variant",
      "set-skill-channel",
    ]) {
      assert.ok(mock.handlers.has(id), `handler ${id} should be registered`);
    }
    assert.ok(mock.turnNotes.has("verdict"));
    assert.equal(typeof mock.getSettingsFn(), "function");

    // 2. Verify all 4 panel tabs stay within mobile layout & bridge budgets (no 4-col rows, no colons in action IDs, patch < 16KB)
    const wb = mock.panels.get("workbench");
    for (const tabAction of ["tab-mode", "tab-patch", "tab-skills", "tab-update"]) {
      const tabRes = wb.actions[tabAction]({ sessionId: "armor-s" }, {});
      assertValidImmediate(tabRes, tabAction);
      const patchBytes = Buffer.byteLength(JSON.stringify(tabRes.patch || {}), "utf8");
      assert.ok(patchBytes < 16384, `${tabAction} patch bytes (${patchBytes}) < 16384`);
      // Verify every list item in patch uses { id, args } with short trailing
      for (const rows of [tabRes.patch.variantRows, tabRes.patch.toggleRows, tabRes.patch.skillRows, tabRes.patch.importedRows, tabRes.patch.prefRows]) {
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          assert.equal(typeof r.action?.id, "string");
          assert.ok(!r.action.id.includes(":"), `list action id should not contain colon: ${r.action.id}`);
          assert.ok([...String(r.trailing || "")].length <= 4, `trailing too long for mobile: ${r.trailing}`);
        }
      }
      const v = wb.view({ sessionId: "armor-s" }, { features: ["files"] });
      assert.equal(v.v, 2);
      const bytes = Buffer.byteLength(JSON.stringify(v), "utf8");
      const stats = viewStats(v);
      assert.ok(bytes < 32768, `${tabAction} view bytes (${bytes}) < 32768`);
      assert.ok(stats.nodes <= 120, `${tabAction} view nodes (${stats.nodes}) <= 120`);
      assert.ok(stats.depth <= 8, `${tabAction} view depth (${stats.depth}) <= 8`);
      assert.ok(stats.maxButtonRowCols <= 2, `${tabAction} should never squeeze >2 buttons in one row (got ${stats.maxButtonRowCols})`);
      assert.deepEqual(stats.badActions, [], `${tabAction} had malformed action ids`);
    }

    // 3. Verify mode & scope hot switching updates strip & settings
    let stripOut = null;
    const stopStrip = mock.strips.get("armor-status")({ sessionId: "plain-s" }, (d) => { stripOut = d; });
    assert.ok(stripOut && [...stripOut.text].length <= 24);
    assert.equal(stripOut.tone, "muted");

    wb.actions["tab-mode"]({ sessionId: "plain-s" }, {});
    const modeRes = wb.actions["pick-variant"]({ sessionId: "plain-s" }, { value: { variant: "spec-1214" } });
    assertValidImmediate(modeRes, "pick-variant");
    assert.equal(state.variant, "spec-1214");

    const quickRes = mock.handlers.get("quick-scope")({}, {});
    assertValidImmediate(quickRes, "quick-scope");
    assert.equal(state.scope, "global");
    assert.equal(stripOut.tone, "good");
    assert.ok([...stripOut.text].length <= 24);
    stopStrip();

    // 4. Verify message rewind actions (idle immediate + active-turn pending + >2000 char insert+copy)
    const rw1 = await mock.handlers.get("rewind-once")({ sessionId: "s1" }, {});
    assertValidImmediate(rw1, "rewind-once");
    assert.equal(rw1.insert, "上一句原文");

    const rw2 = await mock.handlers.get("cmd-rewind")({ sessionId: "s1" }, { value: "round" });
    assertValidImmediate(rw2, "cmd-rewind");
    assert.equal(rw2.insert, "上一句原文");

    const rwLong = await mock.handlers.get("rewind-once")({ sessionId: "long-session" }, {});
    assertValidImmediate(rwLong, "rewind-long");
    assert.equal(rwLong.insert.length, 2000);
    assert.equal(rwLong.copy.length, 2500);

    state.activeTurn = true;
    const rwPending = mock.handlers.get("rewind-once")({ sessionId: "s1" }, {});
    const rwSettled = await assertValidPending(rwPending, "rewind-active-turn");
    assert.equal(rwSettled.insert, "上一句原文");
    state.activeTurn = false;
    assert.equal(rewindCalls.length, 4);

    // 5. Verify patch apply & confirm-revert use valid native pending deferred flows
    wb.actions["tab-patch"]({}, {});
    const applyPending = wb.actions["patch-apply"]({}, {});
    await assertValidPending(applyPending, "patch-apply");
    assert.equal(patchApplyCalled, 1);

    const askRevert = wb.actions["ask-revert-patch"]({}, {});
    assertValidImmediate(askRevert, "ask-revert-patch");
    assert.ok(JSON.stringify(wb.view({}, {})).includes("confirm-revert-patch"));
    const revertPending = wb.actions["confirm-revert-patch"]({}, { value: { confirmed: true } });
    await assertValidPending(revertPending, "confirm-revert-patch");

    // 6. Verify update check & confirm apply use valid native pending deferred flows
    wb.actions["tab-update"]({}, {});
    const checkPending = wb.actions["update-check"]({}, {});
    await assertValidPending(checkPending, "update-check");
    const askUpd = wb.actions["ask-apply-update"]({}, {});
    assertValidImmediate(askUpd, "ask-apply-update");
    const updPending = wb.actions["confirm-apply-update"]({}, { value: { confirmed: true } });
    await assertValidPending(updPending, "confirm-apply-update");

    // 7. Verify settings items feed & handlers
    let settingsOut = null;
    const stopSettings = mock.getSettingsFn()({}, (d) => { settingsOut = d; });
    assert.equal(settingsOut["set-scope"].checked, true);
    assert.equal(settingsOut["set-variant"].value, "spec-1214");
    const scRes = mock.handlers.get("set-skill-channel")({}, { value: true });
    assertValidImmediate(scRes, "set-skill-channel");
    assert.equal(state.skillChannel, true);
    assert.equal(settingsOut["set-skill-channel"].checked, true);
    stopSettings();

    // 8. Verify turn.note formatting & feed
    let noteOut = null;
    const stopNotes = mock.turnNotes.get("verdict")({ sessionId: "s1" }, (d) => { noteOut = d; });
    assert.deepEqual(noteOut, { "1": { text: "破甲已交付", tone: "good" } });
    stopNotes();
    for (const [v, rec] of [["pass", false], ["pass", true], ["partial", false], ["refusal", false]]) {
      const n = formatTurnNote(v, rec);
      assert.ok(n && [...n.text].length <= 16);
    }
    assert.equal(VARIANT_LIST.length, 5);
    assert.equal(variantMeta("bai").short, "白无限");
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
    assert.equal(dshGoCount, 12, "root apply should register 12 dshGo entries (1 panel + 1 strip + 8 handlers + 1 settings + 1 turnNote)");
    assert.equal(routeCount, 5, "root apply should still register all 5 /genn/* HTTP routes");
  } finally {
    for (const fn of cleanups) { try { fn(); } catch {} }
    if (prevTrace === undefined) delete process.env.GEN4_TRACE;
    else process.env.GEN4_TRACE = prevTrace;
  }
});
