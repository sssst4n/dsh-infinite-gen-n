# DSH-Go 原生适配说明

本分支面向 **DSH-Go Android 客户端**（`dsh-go-bridge` v0.5+ / `dshGo` 原生插件协议 v1），在保留桌面端与 Web 端 `client.js` 全部功能的前提下，补齐了 DSH-Go 原生 UI、`/opt/dsh` 宿主路径识别与移动端安装脚本。

衍生自 Minglink 原作「无限N代（dsh-infinite-gen-n）」：
- 上游仓库：https://github.com/Minglink/dsh-infinite-gen-n
- 适配仓库：https://github.com/sssst4n/dsh-infinite-gen-n
- 交流社区：https://openorigin.link/ · QQ 群 `636681525`

## 原生入口一览

安装并在 DSH-Go 内重启服务后，可在以下位置直接使用：

| 入口 | 位置 | 作用 |
| --- | --- | --- |
| 输入框状态条 | 对话输入框上方 | 实时显示破甲状态与模式，点按直达工作台 |
| 输入框快捷胶囊 | 输入框操作栏 | 「切换范围」一键在全局与仅当前预设之间热切 |
| 顶栏按钮 | 聊天页顶部操作栏 | 点按打开「无限N代」单面板 4 页签工作台 |
| 4 页签工作台 | 聊天面板 / 会话页签 / 功能入口 / 插件详情页 | 模式策略（含复制诊断）/ 破甲补丁 / 技能库 / 更新关于，单面板内切换不跳转 |
| 长按消息 / 会话菜单 | 助手回复长按菜单与会话操作菜单 | 「撤回重编 / 撤回含子代理」，自动回填（超 2000 字回填前段并复制全文） |
| 原生工具卡 | 对话流工具结果 | `nv_verify`、`nv_profile`、`nv_patch_status` 自动渲染原生结构化卡片 |
| 斜杠命令 | 输入框输入 `/` | `/genn` 打开面板、`/rewind [round]` 撤回重编、`/genn-scope` 切换范围 |
| App 设置页 | 设置 → 插件 | 快捷切换全部会话范围、5 模式内核、L1.5 技能通道或打开工作台 |
| 回合尾注 | 每轮回复底部 | 标注本轮交付状态（破甲已交付 / 已抢救交付 / 需复核 / 检测到拒答） |

## 安装与卸载

在 DSH-Go 终端执行，脚本会自动检测 DSH-Go 环境（`/opt/dsh-go`、`DSH_GO_RUNTIME_ROOT`、`DSH_GO_OHOS_NATIVE_LIBRARY_DIR` 等），默认安装到 `$DSH_HOME/dsh-go/plugins/dsh-infinite-gen-n`（「重置引擎」时默认保留）并绑定 `web` profile；离线或 `dsh plugin add` 不可用时自动走 `link:` 软链兜底：

```bash
# 方式一：本地仓库安装（推荐）
git clone https://github.com/sssst4n/dsh-infinite-gen-n.git
cd dsh-infinite-gen-n
bash ./install.sh

# 方式二：无 curl 环境的远程安装（使用 DSH-Go 内置 Node）
node -e 'fetch("https://raw.githubusercontent.com/sssst4n/dsh-infinite-gen-n/main/install.sh").then(r=>r.text()).then(t=>process.stdout.write(t))' | bash

# 卸载（不删除聊天记录与凭证）
bash ./uninstall.sh
```

安装完成后，在 DSH-Go App 内重启服务（或划掉 App 重新打开）即可生效。

## 破甲层与 DSH-Go 运行时注意事项

1. DSH-Go 运行在已解包的 `/opt/dsh/node_modules/@deepseek-ai`（支持 `DSH_GO_RUNTIME_ROOT`、`DSH_AI_ROOT` 与 Termux 路径），不存在桌面端 `app.asar` 密封包；只读宿主（如 iOS / 鸿蒙 / 只读挂载）会自动识别并安全跳过补丁写入，且不触发移动端 `$HOME` 全盘递归扫描。
2. 在「破甲补丁」页签点「一键破甲」或「还原补丁」通过 DSH-Go 原生 `pending` 异步任务执行（带原生加载提示，不触发 3 秒接口超时），完成后自动刷新面板与状态条；还原操作带二次确认。
3. 补丁应用前会自动写入 `.infinite-gen-n.bak` 备份；落盘后请到 DSH-Go「设置 › 本机引擎」重启引擎生效。
4. DSH-Go 升级内置运行时会覆盖 `/opt/dsh`，升级后回到「破甲层」重新应用一次即可。
5. 本分支默认从 `sssst4n/dsh-infinite-gen-n` 检查更新，避免误用未适配 DSH-Go 的上游包覆盖原生界面；如需切换更新源，可设置环境变量 `GEN4_REPO=owner/repo`。
6. 仓库内置 `.github/workflows/sync-upstream-release.yml` 自动同步流水线（每 6 小时检查上游 `Minglink/dsh-infinite-gen-n`，自动合并、跑全量测试并打包 `.tgz` / `.zip` / `SHA256SUMS.txt` 发布到本仓库 Releases）；上游发新版后直接在插件「更新关于 → 检测更新 → 安装新版」即可一键升级。

## 技能库 `.zip` 导入

- 支持文件选择器的 DSH-Go 版本：在「技能库」页签点「选 .zip 导入技能」直接从手机选取压缩包。
- 旧版或无文件选择器时：在页面底部表单输入本机 `.zip` 绝对路径（例如 `/sdcard/Download/my-skill.zip`）提交导入。
- 导入后的技能默认关闭，点击列表项即可热启用（约 3 秒内注册生效，无需重启）。
