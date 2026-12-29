#!/usr/bin/env node
// scripts/sync-upstream-merge.mjs — 自动合并上游 Minglink/dsh-infinite-gen-n 到 DSH-Go 适配分支
//
// 仅自动解决可确定合并的 package.json（版本/上游元数据跟随上游，DSH-Go 清单与仓库字段保留）
// 与 README.md（保留 DSH-Go 说明区块）；任何源码冲突一律安全中止并汇报冲突文件清单，不强行覆盖。

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DSH_GO_DESC_SUFFIX =
  "（DSH-Go 原生适配版）：新增 DSH-Go 原生面板/状态条/长按撤回重编/斜杠命令/设置项/回合尾注、/opt/dsh 自动识别与一键脚本 web profile 自动适配。";

function uniq(arr) {
  return [...new Set((Array.isArray(arr) ? arr : []).filter(Boolean))];
}

function mergeSyntaxCheck(oursScript, theirsScript) {
  const split = (s) =>
    String(s || "")
      .split("&&")
      .map((part) => part.trim())
      .filter(Boolean);
  const merged = uniq([...split(theirsScript), ...split(oursScript)]);
  return merged.join(" && ");
}

/**
 * 合并上游与本分支的 package.json：
 * - 版本号、上游新增脚本/文件/引擎范围跟随上游（theirs）
 * - 保留 DSH-Go 清单（dshGo）、engines.dsh、fork 仓库信息、./cordis.patch.yml 导出与 docs/DSH-GO.md
 * - 强制保持上游来源封印字段（name / dsh.id / dsh.name / dsh.repo）原样不变
 */
export function mergePackageJson(ours, theirs) {
  const version = String(theirs?.version || ours?.version || "0.0.0");
  const dshEngine =
    theirs?.engines?.["@deepseek-ai/dsh"] ||
    ours?.engines?.dsh ||
    ours?.engines?.["@deepseek-ai/dsh"] ||
    ">=0.2.0-rc.1 <0.5.0-0";

  const mergedScripts = { ...(theirs?.scripts || {}) };
  if (ours?.scripts?.["syntax-check"] || theirs?.scripts?.["syntax-check"]) {
    mergedScripts["syntax-check"] = mergeSyntaxCheck(
      ours?.scripts?.["syntax-check"],
      theirs?.scripts?.["syntax-check"],
    );
  }

  const out = {
    ...theirs,
    name: "dsh-infinite-gen-n",
    version,
    description: `DeepSeek Harness / DSH-Go 破甲插件「无限N代」v${version}${DSH_GO_DESC_SUFFIX}`,
    exports: {
      ...(theirs?.exports || {}),
      ...(ours?.exports || {}),
    },
    files: uniq([...(theirs?.files || []), ...(ours?.files || [])]),
    scripts: mergedScripts,
    keywords: uniq([...(theirs?.keywords || []), ...(ours?.keywords || [])]),
    repository: ours?.repository || theirs?.repository,
    homepage: ours?.homepage || theirs?.homepage,
    bugs: ours?.bugs || theirs?.bugs,
    engines: {
      ...(theirs?.engines || {}),
      node: theirs?.engines?.node || ours?.engines?.node || ">=20",
      dsh: dshEngine,
      "@deepseek-ai/dsh": dshEngine,
    },
    dsh: {
      ...(theirs?.dsh || {}),
      id: "dsh-infinite-gen-n",
      name: "无限N代",
      version,
      repo: "https://github.com/Minglink/dsh-infinite-gen-n",
    },
    dshGo: ours?.dshGo,
  };

  if (!out.dshGo || out.dshGo.v !== 1) {
    throw new Error("合并后缺少 dshGo v1 清单字段");
  }
  return out;
}

/** 合并 README.md：采用上游最新版本说明与变更，并保留 DSH-Go 移动原生适配区块。 */
export function mergeReadme(oursText, theirsText) {
  const ours = String(oursText || "");
  const theirs = String(theirsText || "");
  if (theirs.includes("## DSH-Go 移动原生适配版说明")) return theirs;

  const blockMatch = /(## DSH-Go 移动原生适配版说明[\s\S]*?\r?\n---\r?\n\r?\n)/m.exec(ours);
  if (!blockMatch) return theirs;

  const anchor = "## 这是什么";
  const idx = theirs.indexOf(anchor);
  if (idx < 0) return `${theirs.trimEnd()}\n\n---\n\n${blockMatch[1].trim()}\n`;
  return theirs.slice(0, idx) + blockMatch[1] + theirs.slice(idx);
}

function git(args, { cwd, allowFail = false } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      stderr: "",
    };
  } catch (err) {
    if (!allowFail) throw err;
    return {
      ok: false,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || err?.message || err),
    };
  }
}

function writeResult(file, payload) {
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
  }
  process.stdout.write(JSON.stringify(payload) + "\n");
}

function runCli() {
  const args = process.argv.slice(2);
  let upstreamRef = "upstream/main";
  let resultFile = "";
  let cwd = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--upstream" && args[i + 1]) { upstreamRef = args[++i]; continue; }
    if (args[i] === "--result-file" && args[i + 1]) { resultFile = args[++i]; continue; }
    if (args[i] === "--cwd" && args[i + 1]) { cwd = path.resolve(args[++i]); continue; }
  }

  const upstreamSha = git(["rev-parse", upstreamRef], { cwd }).stdout.trim();
  const upstreamShort = upstreamSha.slice(0, 7);
  const aheadCount = Number.parseInt(
    git(["rev-list", "--count", `HEAD..${upstreamRef}`], { cwd }).stdout.trim(),
    10,
  ) || 0;

  if (aheadCount === 0) {
    writeResult(resultFile, { status: "up-to-date", upstreamSha, upstreamShort, aheadCount: 0 });
    return;
  }

  const oursPkgBefore = JSON.parse(git(["show", "HEAD:package.json"], { cwd }).stdout);
  const theirsPkg = JSON.parse(git(["show", `${upstreamRef}:package.json`], { cwd }).stdout);

  const mergeRes = git(["merge", "--no-commit", "--no-ff", upstreamRef], { cwd, allowFail: true });
  const unmerged = git(["diff", "--name-only", "--diff-filter=U"], { cwd })
    .stdout.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const remaining = [];
  for (const file of unmerged) {
    if (file === "package.json") {
      const mergedPkg = mergePackageJson(oursPkgBefore, theirsPkg);
      fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify(mergedPkg, null, 2) + "\n", "utf8");
      git(["add", "package.json"], { cwd });
    } else if (file === "README.md") {
      const oursReadme = git(["show", "HEAD:README.md"], { cwd }).stdout;
      const theirsReadme = git(["show", `${upstreamRef}:README.md`], { cwd }).stdout;
      const mergedReadme = mergeReadme(oursReadme, theirsReadme);
      fs.writeFileSync(path.join(cwd, "README.md"), mergedReadme, "utf8");
      git(["add", "README.md"], { cwd });
    } else {
      remaining.push(file);
    }
  }

  if (remaining.length > 0 || (!mergeRes.ok && unmerged.length === 0)) {
    git(["merge", "--abort"], { cwd, allowFail: true });
    writeResult(resultFile, {
      status: "conflict",
      upstreamSha,
      upstreamShort,
      aheadCount,
      conflicts: remaining.length > 0 ? remaining : ["(git merge failed without unmerged list)"],
      detail: mergeRes.stderr.slice(-600),
    });
    process.exit(2);
  }

  // 即使 package.json 自动合并无冲突，也再归一化一次，确保版本号、engines.dsh 与 dshGo 清单保持同步。
  const currentPkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
  const normalizedPkg = mergePackageJson(
    { ...oursPkgBefore, dshGo: currentPkg.dshGo || oursPkgBefore.dshGo },
    { ...theirsPkg, version: currentPkg.version || theirsPkg.version },
  );
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify(normalizedPkg, null, 2) + "\n", "utf8");
  git(["add", "package.json"], { cwd });

  writeResult(resultFile, {
    status: "merged",
    upstreamSha,
    upstreamShort,
    aheadCount,
    version: normalizedPkg.version,
    autoResolved: unmerged,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
