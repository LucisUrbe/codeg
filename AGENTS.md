# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## 项目概述

Codeg（Code Generation）是一个多智能体编码工作台，它将多个智能体（Claude Code、Codex CLI、OpenCode、Gemini CLI、OpenClaw、Cline 等）统一到一个工作区中，支持会话聚合和多智能体协作，支持桌面安装，服务器/Docker 部署。

## 技术栈

- **桌面运行时**: Tauri 2（Rust 后端 + webview 前端）
- **服务器运行时**: 独立 Rust 二进制（Axum HTTP + WebSocket）
- **前端**: Next.js 16（静态导出模式）+ React 19 + TypeScript（strict）
- **样式**: Tailwind CSS v4 + shadcn/ui（radix-maia 风格）
- **国际化**: next-intl
- **数据库**: SeaORM + SQLite
- **包管理器**: pnpm

## 代码检查与测试（任务完成后进行必要的检查）

### 前端

```bash
pnpm lint .                    # lint
pnpm test                      # vitest 全跑（CI 用同一条命令）
pnpm test:watch                # 开发时增量重跑
pnpm test:coverage             # 覆盖率报告（输出到 coverage/index.html）
pnpm build                     # 静态导出构建
```

### 后端 Rust（在 `src-tauri/` 目录下执行）

`src-tauri/` 是 Cargo workspace，`default-members = ["."]`：不带 `-p`/`--workspace` 的命令只作用于根包 `codeg`。根包与中间层五个包（`codeg-core`、`codeg-acp`、`codeg-work`、`codeg-harness`、`codeg-personal-agent`）在 CI 里一起测，下面用 `$APP` 代表这组 `-p`：

```bash
APP="-p codeg -p codeg-core -p codeg-acp -p codeg-work -p codeg-harness -p codeg-personal-agent"

# 桌面模式（默认 feature）
cargo check
cargo test $APP --features codeg/test-utils
cargo clippy $APP --all-targets --features codeg/test-utils -- -D warnings

# 服务器模式
cargo check --no-default-features --features server-bin --bin codeg-server
cargo test $APP --no-default-features --features codeg/server-bin --lib --bins
cargo clippy $APP --no-default-features --features codeg/server-bin --lib --bins -- -D warnings

# 单个中间层包（改了哪个包就只测它和它上面的包，下面的包不重编）
cargo test -p codeg-acp --features codeg-acp/test-utils

# 其余拆出的库与程序包（crates/codeg-{base,protocol,db-schema,history,macros,extension}、apps/*，CI 的 crates 格）
cargo test --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --exclude codeg-mobile --exclude tauri-plugin-codeg-native --exclude tauri-plugin-codeg-secrets --features codeg-history/test-utils,codeg-extension/test-utils
cargo clippy --workspace --exclude codeg --exclude codeg-core --exclude codeg-acp --exclude codeg-work --exclude codeg-harness --exclude codeg-personal-agent --exclude codeg-mobile --exclude tauri-plugin-codeg-native --exclude tauri-plugin-codeg-secrets --all-targets --features codeg-history/test-utils,codeg-extension/test-utils -- -D warnings
cargo check -p codeg-mcp                       # 单个包：codeg-mcp / codeg-cli / codeg-computer-helper / codeg-history / codeg-extension …
cargo clippy -p codeg-mcp --all-targets -- -D warnings
bash scripts/check-crate-boundaries.sh         # 依赖方向（见下文）与服务器构建不含 tauri
python3 scripts/check_tracing_targets.py       # crates/、apps/ 里的 tracing 宏必须写明原 target（codeg_lib::…）

# 解析器快照评审（输出变化时）
cargo insta review
INSTA_UPDATE=auto cargo test -p codeg-history --features test-utils    # 解析器快照（crates/codeg-history/tests）
INSTA_UPDATE=auto cargo test --features test-utils                     # 根包里的快照
```

## 架构

### 双模式运行与 workspace

`src-tauri/` 是 Cargo workspace，依赖自下而上：

- **底层库**（`crates/`）：`codeg-base`（paths、process、logging）、`codeg-protocol`（跨进程消息类型）、`codeg-db-schema`（entities、migration）、`codeg-history`（parsers、消息与会话模型）、`codeg-macros`、`codeg-extension`（扩展的契约：清单与校验、宿主 API 方法表、进程协议、钩子与运行时的 trait、撤销闸门；`test-utils` 下的替身 `codeg_extension::testing`）。不依赖其它层和 tauri/wry/axum；sea-orm 仅限 `codeg-db-schema`、`codeg-history`。
- **中间层**（`crates/`）：`codeg-core` → `codeg-acp` → `codeg-work` / `codeg-harness`（互不依赖）→ `codeg-personal-agent`。
- **根包 `codeg`**（lib 名 `codeg_lib`）：桌面二进制 `codeg`（默认 feature）；服务器二进制 `codeg-server`（`--no-default-features --features server-bin`，不含 tauri）。
- **`apps/`**：`codeg-mcp`（注入 agent 的 MCP 服务，提供子智能体委托）、`codeg-cli`、`codeg-computer-helper`。不依赖根包，由 `pnpm tauri:prepare-sidecars` 构建为 sidecar。
- **移动端 App**：`apps/codeg-mobile`（Tauri 2，iOS / Android，单独版本号）只是一层壳，界面是各台电脑自己的 `/mobile` 页，经本机回环代理打开；代理、电脑列表、直连与中继配对在 `crates/codeg-mobile-core`，中继协议的设备端（隧道）在 `crates/codeg-relay-client`（都不依赖 tauri，进 CI 的 crates 格）。启动器页从 `relay-shell/src/native/` 构建到 `apps/codeg-mobile/launcher/`（入库，`pnpm relay:shell` 生成）。在 iOS / Android 上跑：`pnpm mobile:ios:dev`、`pnpm mobile:android:dev`。

约定：

- 模块路径与所在包无关：`crates/codeg-acp/src/acp/manager.rs` 是 `crate::acp::manager`，根包以 `codeg_lib::acp::manager` 重导出。同一模块跨多个包时，上层同名模块重导出下层部分。
- 下层用到上层功能时走钩子：下层定义，上层启动时注入（`acp::pa_bridge`、`work_task::pa_hooks`、`db::init_database_with`），未注入即视为没有上层。
- 中间层包的 feature 为 `tauri-runtime`、`test-utils`，由根包转发；跨包共用的测试辅助放在 `#[cfg(any(test, feature = "test-utils"))]` 下。
- `crates/`、`apps/` 中的 tracing 宏和 `#[instrument]` 必须写 `target: "codeg_lib::<模块路径>"`。
- 被根包直接 await 的中间层 async 函数加 `#[codeg_macros::boxed_async]`（紧贴 `fn`，泛型函数不适用）。
- 版本号在 `src-tauri/Cargo.toml` 的 `[workspace.package].version`、`tauri.conf.json`、`package.json` 三处保持一致；改后在 `src-tauri/` 下跑 `cargo update --workspace --offline` 同步 `Cargo.lock`。

### 共享核心

- **`app_state.rs`** — `AppState` 共享状态结构，两种模式通过 `EventEmitter` 枚举区分事件发射方式
- **`web/event_bridge.rs`** — `EventEmitter::Tauri(AppHandle)` 或 `EventEmitter::WebOnly(Arc<WebEventBroadcaster>)`
- **`web/router.rs`** — Axum 路由，接受 `Arc<AppState>`
- **`web/handlers/`** — HTTP API 端点，全部使用 `Extension<Arc<AppState>>`

### Rust 后端（`src-tauri/src/`，以及 `crates/`、`apps/`；下面按模块路径列，实际文件可能在中间层某个包里）

后端负责读取和解析本地文件系统上的代理会话文件：

- **`app_state.rs`** — 共享状态（db、连接管理器、终端管理器、事件广播器）
- **`models/`** — 共享数据结构（消息与会话模型在 `crates/codeg-history`）
- **`parsers/`** — 每个智能体一个解析器（在 `crates/codeg-history/src/parsers/`，根包重导出）
- **`commands/`** — 业务逻辑，`_core` 函数供两种模式共用，`#[tauri::command]` 函数仅桌面模式
- **`web/`** — Axum HTTP API + WebSocket + 静态文件服务 + 认证中间件
- **`acp/`** — Agent Client Protocol 连接管理
- **`db/`** — SeaORM + SQLite（entities 与 migration 在 `crates/codeg-db-schema`）

### 前端（`src/`）

#### 核心库（`lib/`）

- **`transport/`** — Transport 抽象层（自动检测 Tauri/Web 环境切换 `invoke()`/`fetch()`）
- **`adapters/`** — AI 响应到组件渲染的适配器
- **`types.ts`** — Rust 模型的 TypeScript 镜像
- **`api.ts`** — 主 API 客户端
- **`tauri.ts`** — Tauri API 封装

#### 国际化（`i18n/`）

- 支持 10 种语言：英语、简体中文、繁体中文、日语、韩语、西班牙语、德语、法语、葡萄牙语、阿拉伯语
- 使用 next-intl 框架，消息文件存放在 `i18n/messages/`

#### 设置页的两套 UI（桌面 `/settings` 窗口与手机 `/mobile` 的「设置」tab）

- **唯一清单**：设置分区只在 `components/settings/settings-catalog.ts` 列一次，桌面导航、手机分组、`?s=` 合法值、`openSettingsWindow` 改道都由它派生，不另写清单。
- **同一组件，不分叉**：手机上的分区就是桌面那个组件（`components/mobile/settings/mobile-settings-sections.tsx` 按分区挂上），不另写 `Mobile*Settings` 版本。
- **布局差异放共用件或适配层**：「上下排」「铺满」之类放进 `SettingRow`、`SettingsSection` 等共用组件，或 `components/mobile/settings/` 的适配层；分区组件内部不写。
- **分区里的 `useMobileUi()` 只做两件事**：隐藏只对桌面窗口有意义的项，选用适配层给的布局件；不堆手机专用 JSX。
- **列表 + 详情类分区走同一接缝**：一个状态持有者加可替换的 `renderLayout(parts)`，手机的列表、详情、编辑顺序都在适配层实现，大组件里没有手机分支；逐层点进用地址里的 `sub`，同一个页面实例不重挂。
- **新增分区**：在目录里加一项并写明 `phone`（分组和组内顺序，或 `false`），类型检查和 `settings-catalog.test.ts` 会挡住漏项。
- **测试**：每个分区至少一条在 `MobileUiProvider` 下能渲染、隐藏项确实不在的冒烟测试，与桌面默认渲染测试并存。

### 数据流

桌面模式：前端 `invoke()` → Tauri 命令 → 业务逻辑 → 返回数据
服务器模式：前端 `fetch()` → Axum HTTP API → 同一业务逻辑 → 返回 JSON
实时通信：后端事件 → EventEmitter（Tauri 事件 / WebSocket 广播）→ 前端

### 条件编译约定

- `#[cfg(feature = "tauri-runtime")]` — 仅桌面模式编译（Tauri 窗口、通知、`tauri::State` 参数等）
- `#[cfg_attr(feature = "tauri-runtime", tauri::command)]` — 函数始终可用，仅在桌面模式标记为 Tauri 命令；新命令注册到 `src-tauri/src/invoke_handler.rs` 里列着同模块其它命令的那一组（每组一个 `generate_handler!`，按命令名分派；拆组是为了 release 构建不必优化一个几百个分支的大函数）
- `_core` 后缀函数 — 接受普通引用参数（`&AppDatabase`、`&EventEmitter`），供 Web handlers 和 Tauri 命令共用

## 关键约束

- **仅支持静态导出**：`next.config.ts` 设置 `output: "export"`，不支持动态路由（`[param]`），必须使用查询参数替代
- **路径别名**：`@/*` 映射到 `./src/*`，导入写法为 `@/lib/utils`、`@/components/ui/button`
- **服务器部署**：通过环境变量配置（`CODEG_PORT`、`CODEG_HOST`、`CODEG_TOKEN`、`CODEG_DATA_DIR`、`CODEG_STATIC_DIR`）
- **Docker 支持**：多阶段构建（Node.js + Rust），支持 `docker-compose` 一键部署

## 代码风格

- Prettier：无分号、尾逗号（es5）、2 空格缩进、80 字符宽度
- ESLint：next/core-web-vitals + typescript + prettier
- TypeScript：strict 模式，启用 `noUnusedLocals` 和 `noUnusedParameters`
- Rust：2021 edition，使用 `thiserror` 定义错误类型

## Fork 精修分支（polish）升级与构建精简规范

本仓库的 `polish` 分支维护面向日常桌面体验（尤其是 macOS）的增量精修补丁。涉及上游版本升级、补丁验证或 macOS 打包时，优先遵循下列精简流程，避免机械重跑上游完整 CI（耗时 ~30 分钟且产出 20+ GB 中间文件）。

### 1. 上游升级流程

- 保持线性小提交，未经所有者确认不得 `git push` 或修改远程。
- 先基于新稳定 tag 创建临时分支 cherry-pick，核对 `range-diff` 后再切换 `polish` 并保留旧快照分支：
  ```bash
  git fetch upstream --tags
  git switch -c upgrade/<NEW_TAG> <NEW_TAG>
  git cherry-pick <OLD_TAG>..polish
  git range-diff <OLD_TAG>..polish <NEW_TAG>..HEAD
  git diff --check <NEW_TAG>..HEAD
  # 扫描上游是否新增 Webview 窗口或改动相关配置
  git diff <OLD_TAG>..<NEW_TAG> -S 'Webview' --stat
  git diff <OLD_TAG>..<NEW_TAG> -- 'src-tauri/tauri*.conf.json' 'src-tauri/src/update/' 'src-tauri/src/app_menu.rs' 'src-tauri/src/commands/windows.rs'
  ```
- 若上游已实现某项补丁，直接移除对应精修提交；验收确认后按以下方式更新 `polish`：
  ```bash
  git branch backup/polish-<OLD_TAG> polish
  git branch -f polish upgrade/<NEW_TAG>
  git switch polish
  git branch -d upgrade/<NEW_TAG>
  ```

### 2. 分级精简验证（常规无冲突升级用；有实质冲突或改公共底层模块时再跑全量）

- **前端定向检查（~15 秒）**：本机 Node 25+/26 需带 `NODE_OPTIONS="--no-experimental-webstorage"` 避免遮蔽 jsdom 的 `localStorage`。只 lint 补丁涉及的 TS/TSX 文件，只跑定制相关的 7 个测试文件，并用 `tsc --noEmit` 做类型检查（`pnpm build` 留给最终 `tauri build` 触发）：
  ```bash
  pnpm exec eslint \
    src/app/layout.tsx \
    src/components/desktop-context-menu-init.tsx \
    src/components/desktop-context-menu-init.test.tsx \
    src/components/files/pdf-viewer.tsx \
    src/components/i18n-provider.tsx \
    src/components/i18n-provider.test.tsx \
    src/components/layout/status-bar-update.tsx \
    src/components/layout/status-bar-update.test.tsx \
    src/components/providers/update-provider.tsx \
    src/components/providers/update-provider.test.tsx \
    src/components/settings/backup-settings.test.tsx \
    src/components/settings/system-network-settings.tsx \
    src/components/settings/system-network-settings.test.tsx \
    src/lib/updater.ts \
    src/lib/updater.test.ts

  NODE_OPTIONS="--no-experimental-webstorage" pnpm vitest run \
    src/components/desktop-context-menu-init.test.tsx \
    src/components/i18n-provider.test.tsx \
    src/components/layout/status-bar-update.test.tsx \
    src/components/providers/update-provider.test.tsx \
    src/components/settings/backup-settings.test.tsx \
    src/components/settings/system-network-settings.test.tsx \
    src/lib/updater.test.ts

  pnpm exec tsc --noEmit
  ```
- **Rust 按改动包定向检查（~1–3 分钟，关闭调试符号降体积 60%–75%）**：补丁仅触及 `codeg` 与 `codeg-acp`，跳过 `codeg-core`、`codeg-work`、`codeg-harness`、`codeg-personal-agent` 等无关大包；全程传 `CARGO_PROFILE_DEV_DEBUG=0`（不修改 `Cargo.toml`）：
  ```bash
  cd src-tauri
  CARGO_PROFILE_DEV_DEBUG=0 cargo clippy -p codeg -p codeg-acp --all-targets -- -D warnings
  CARGO_PROFILE_DEV_DEBUG=0 cargo test -p codeg --lib -- app_menu update web_server commands::windows
  CARGO_PROFILE_DEV_DEBUG=0 cargo test -p codeg --test macos_icon_geometry
  CARGO_PROFILE_DEV_DEBUG=0 cargo check --no-default-features --features server-bin --bin codeg-server
  CARGO_PROFILE_DEV_DEBUG=0 cargo test -p codeg --no-default-features --features server-bin --lib -- update web_server
  ```
- **及时清理 dev 中间产物**：验证完成后立即释放 `target/debug`：
  ```bash
  (cd src-tauri && cargo clean --profile dev)
  ```

### 3. 低体积构建与固定签名 macOS `.app`

- 正式构建前务必 `unset CODEG_SKIP_SIDECAR`，确保 sidecar（`codeg-mcp`、`codeg-cli`、`codeg-computer-helper.app`）与当前版本一致；Tauri 会自动合并 `src-tauri/tauri.macos.conf.json`。
- **避免覆盖 `/Applications/codeg.app` 后重置 Keychain 与 TCC 权限**：默认 ad-hoc 签名每次重编都会改变二进制 CDHash，导致 macOS 重置钥匙串授权与文件/辅助功能/录屏等权限。构建时传入本机固定的代码签名证书（`Apple Development` 或本地长期自签名代码签名证书，可用 `security find-identity -v -p codesigning` 查看；切勿将个人邮箱或 Team ID 硬编码进仓库）即可写入稳定的 Designated Requirement，后续同证书覆盖不再重置权限。
- 显式指定 `--target aarch64-apple-darwin` 以与 `prepare-sidecars.mjs` 复用同一 `target/aarch64-apple-darwin/release` 目录（避免生成两套编译产物），用 `--bundles app` 跳过 `.dmg`，并剥离符号表缩小产物：
  ```bash
  unset CODEG_SKIP_SIDECAR
  # 若本机存在固定代码签名证书，自动取第一张（也可手动指定证书名称）
  APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-$(security find-identity -v -p codesigning | awk -F'"' '/"/{print $2; exit}')}" \
    CARGO_PROFILE_RELEASE_STRIP=symbols CARGO_PROFILE_RELEASE_DEBUG=0 \
    pnpm tauri build --target aarch64-apple-darwin --bundles app
  ```
- **对已构建的 `.app` 补签（由内而外签名并校验）**：Tauri 默认打包不会重签嵌套的 `codeg-computer-helper.app`（保留为 `adhoc`），若构建时未传 `APPLE_SIGNING_IDENTITY` 或需要同时固定 helper 签名，直接对产出包由内而外补签并校验：
  ```bash
  APP="src-tauri/target/aarch64-apple-darwin/release/bundle/macos/codeg.app"
  SIGN_ID="${APPLE_SIGNING_IDENTITY:-$(security find-identity -v -p codesigning | awk -F'"' '/"/{print $2; exit}')}"
  codesign --force --sign "$SIGN_ID" "$APP/Contents/Helpers/codeg-computer-helper.app"
  codesign --force --sign "$SIGN_ID" "$APP/Contents/MacOS/codeg-mcp"
  codesign --force --sign "$SIGN_ID" "$APP/Contents/MacOS/codeg-cli"
  codesign --force --sign "$SIGN_ID" "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"
  ```
- **产出路径与缓存策略（保留热缓存 + `cargo-sweep` 防膨胀）**：
  - 产出路径：`src-tauri/target/aarch64-apple-darwin/release/bundle/macos/codeg.app`。
  - **推荐（保留热缓存加速高频发版）**：保留 `src-tauri/target/release/`（host 侧过程宏与 `build.rs` 缓存，无法被 `sccache` 缓存）和 `src-tauri/target/aarch64-apple-darwin/release/{build,deps,.fingerprint}`，仅清理已打进 `.app` 的顶层冗余二进制/`web/` 副本，并在每次发版构建后用 `cargo-sweep` 回收超过 **7 天** 未访问的旧版本 hash 产物（Cargo 不会自动 GC 项目级 `target/`）：
    ```bash
    # 删除已打包进 .app 的顶层冗余副本，保留热缓存目录
    rm -rf src-tauri/target/aarch64-apple-darwin/release/{codeg,codeg-cli,codeg-mcp,codeg-computer-helper,*.d,*.rlib,web}
    # 清理超过 7 天未命中的旧版本产物（首次使用前：brew install cargo-sweep 或 cargo install cargo-sweep）
    (cd src-tauri && cargo sweep --time 7)
    # 升级本机 rustc/cargo 版本后，额外清理旧工具链残留
    (cd src-tauri && cargo sweep --installed)
    ```
  - **极致省空间备选**：仅在磁盘紧张时，可删除 `src-tauri/target/release/` 与 `src-tauri/target/aarch64-apple-darwin/release/` 下除 `bundle/` 外的全部中间目录，将占用压到仅 `.app` 自身大小（下次构建靠 `sccache` 兜底普通依赖，仅多花约 1.5–2 分钟重编过程宏与 `build.rs`）。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
