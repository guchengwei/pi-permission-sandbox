# pi-permission-sandbox

[English](./README.md) | [中文](./README.zh-CN.md)

一个默认拒绝（deny-by-default）的 [Pi coding agent](https://pi.dev) 权限扩展。设计思路：

- **工作目录（cwd）以内**：所有动作默认 **放行（allow）** —— 工作区完全自由。
- **工作目录以外**：**默认拒绝（deny）**。只有显式放行的目录（如路径规则中的 `~/.pi/agent`）对 Pi 的文件工具开放；bash 默认仍被拒绝，除非会话内将其加入受信文件夹。
- **项目配置只能收紧、不能放宽**：生效决策 = 全局 + 项目两层中**最严格的适用规则**（`deny > ask > allow`），因此仓库里提交的 `.pi-permission-sandbox/config.json` 无法重新打开边界。
- **路径形式无法绕过检测**：`~`、`$HOME`、`${HOME}` 与引号包裹的绝对路径，在路径工具与 bash 扫描中都被识别为 cwd 外。
- **密钥放在工作区之外**：真实凭据不要放进仓库、不要放进 cwd —— 见「安全模型」。

配置粒度参考 [`gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/blob/main/packages/pi-permission-system/docs/configuration.md) 的「聚焦核心」子集。

## 安装

### 安装（推荐）

```bash
pi install git:github.com/guchengwei/pi-permission-sandbox
```

安装后 `pi list` 会列出该包。用 `pi update --extensions` 更新扩展。

### 本地开发

克隆本仓库后，任选其一：

```bash
pi install ./        # 实时生效，非长期安装
pi -e ./src/index.ts # 单次运行，不写入设置
```

## 配置

配置文件位置（单个、全局）：

```
<PI_CONFIG_DIR>/agent/extensions/pi-permission-sandbox/config.json
```

`PI_CONFIG_DIR` 默认为 `~/.pi`，可被同名环境变量覆盖。文件不存在时会从内置模板生成一份默认配置（有 UI 时提示一次）；文件无法读取时则改用全部 `ask` 的 fail-safe 配置。

创建配置：

```bash
mkdir -p ~/.pi/agent/extensions/pi-permission-sandbox
cp config/config.example.json ~/.pi/agent/extensions/pi-permission-sandbox/config.json
```

完整示例见 [`config/config.example.json`](./config/config.example.json)。

### 配置结构

```jsonc
{
  "debugLog": false,
  "permission": {
    "external": {            // 仅作用于「工作目录外」的操作
      "default": "ask",       // 兜底动作：allow | deny | ask
      "read": "allow",        // 读取目录外文件（可被 path 规则覆盖）
      "write": "deny",
      "edit": "ask",
      "bash": {               // 命令模式 + default
        "default": "ask",
        "git status": "allow",
        "git *": "ask",
        "rm *": "deny"
      },
      "path": {               // 路径模式，作用于 read/write/edit/find/grep/ls
        "*": "ask",
        "*.env": "deny",
        "/tmp/*": "allow"
      }
    }
  }
}
```

### 动作（action）

| 动作    | 行为                                                                       |
| ------- | -------------------------------------------------------------------------- |
| `allow` | 放行                                                                       |
| `deny`  | 阻止；可为对象携带原因：`{ "action": "deny", "reason": "敏感文件" }`        |
| `ask`   | 弹出确认；无 UI 时**失败安全地阻止**（不静默放行）                              |

## 项目级配置

除了全局配置外，本扩展支持**项目级配置**（两层配置）。

### 配置文件位置

```
<cwd>/.pi-permission-sandbox/config.json
```

注意目录名是 `.pi-permission-sandbox`，**不是** `.pi` —— 这样可以避免与 pi 的 trust-prompt（信任提示）机制纠缠。该文件**不会被自动生成**，需要用户手动创建，通常可以提交到仓库用于**团队共享**。

创建项目配置：

```bash
mkdir -p .pi-permission-sandbox
cat > .pi-permission-sandbox/config.json <<'JSON'
{
  "permission": {
    "external": {
      "read": "allow",
      "path": { "/safe/*": "allow", "*.env": "deny" }
    }
  }
}
JSON
```

### 优先级（precedence）

两层配置**按严格度合并**：生效决策 = 两层中**最严格的适用显式规则** —— **deny > ask > allow**。项目配置可以**收紧**全局策略，但**绝不能放宽**。

1. 收集两层中所有适用的**显式规则**（先项目，后全局）。
2. 最严格的动作胜出（`deny` > `ask` > `allow`）；严格度相同时取先出现的规则（两层都存在时即项目的）。
3. **没有适用规则**的那一层不贡献任何东西；两层都没有适用规则时，调用回退为 `ask`（非显式）。

**显式规则（explicit rule）**指判定来源于以下任一：

- 命中的 `path` 路径模式
- 命中的 `bash` 命令模式
- 命中的 per-tool 字段（`read` / `write` / `edit`）
- 显式声明的 `bash.default`
- 显式声明的 `external.default`

实际效果：

- 全局 `deny` + 项目 `allow` / `ask` → **deny**
- 全局 `ask` + 项目 `allow` → **ask**
- 全局 `allow` + 项目 `deny` → **deny**
- 全局无适用规则 + 项目 `allow` → **allow**（项目是唯一适用规则）

### 示例

| 场景 | 全局 | 项目 | 结果 |
| --- | --- | --- | --- |
| 读外部文件 | `read: "ask"` | `read: "allow"` | **ask**（项目不能放宽全局的 ask） |
| `cat /etc/x` | `bash."cat *": "allow"` | `bash."cat *": "deny"` | **deny**（项目收紧；deny > allow） |
| 读 `/safe/y` | `path."*": "ask"` | `path."/safe/*": "allow"` | **ask**（项目 allow 不能放宽全局的 ask） |
| 读 `/etc/y` | `path."*": "ask"` | `path."/safe/*": "allow"`（无 default） | **ask**（项目不适用 → 回退全局） |
| 读 `/etc/z` | `read: "deny"` | `read: "allow"` | **deny**（全局 deny 胜） |
| 无项目文件 | `default: "ask"` | （不存在） | **ask**（完全使用全局） |

### 提交到仓库

`.pi-permission-sandbox/config.json` 适合提交到项目仓库，用于统一团队的工作目录外权限策略。由于项目规则按严格度（**deny > ask > allow**）与全局层合并，提交的项目配置**只会收紧**各成员的全局策略，**绝不会放宽**——即使某成员的全局配置更宽松也一样。

## 判定流程

1. **是否触及工作目录外？**
   - 路径类工具（`read`/`write`/`edit`/`find`/`grep`/`ls`）：将 `input.path` 解析为绝对路径后判断是否落在 `ctx.cwd` 之内；路径中的 `~`、`$HOME`、`${HOME}` 前缀会先展开为当前用户主目录（如 `read ~/.zshrc`、`read $HOME/.ssh/config`）。
   - `find`/`grep`/`ls` 未提供 `path` → 视为在 cwd 内 → 放行。
   - `bash`：扫描命令中的绝对路径 token（`/...` 或 `C:\...`，含引号包裹如 `cat "/etc/foo"`）、主目录简写（`~`/`$HOME`/`${HOME}`，含引号包裹如 `cat "$HOME/.ssh/config"`）与父目录穿越（`../`）；命中任一外部路径才视为外部操作。
2. **在 cwd 内 → 放行。**
3. **触及 cwd 外 → 求值动作**（项目层与全局层各自求值，取两层中**最严格**的适用结果——**deny > ask > allow**）：
   - 路径类工具：先匹配 `external.path` 模式（**原始形式与绝对形式都参与匹配，后匹配者胜**）；无命中则用 `external.<toolName>`（如 `external.read`）；再无则 `external.default`。
   - `bash`：匹配 `external.bash` 的命令模式（除 `default`）；无命中用 `external.bash.default`；再无用 `external.default`。
   - 其它工具（`mcp`/`skill` 等）：**直接放行**——本扩展只拦截文件系统工具与 `bash`。
4. **执行动作：** allow → 放行；deny → `{ block: true, reason }`；ask → 有 UI 则 `ctx.ui.confirm()`，无 UI 则**失败安全阻止**。

## 模式匹配语义

- `*` 匹配**零或多个任意字符（含路径分隔符 `/`）**，等价于正则的 `.*`。
- 整体锚定匹配（`^...$`）。
- `**` 不是特殊 token，行为与 `*` 相同。
- **后匹配者胜（last-match-wins）**：规则按声明顺序遍历，最后一条匹配的规则生效。
  - 例如 `{ "*": "allow", "*.env": "deny" }` → `.env` 被 deny（`*.env` 在后）。
  - 反例：`{ "*.env": "deny", "*": "allow" }` → `.env` 被 allow（`*` 在后覆盖了）。

## /permissions 命令

在交互式会话中输入 `/permissions` 可查看当前生效的配置摘要（文件路径、是否加载、各工具默认动作、规则数量）。摘要还会列出**受信文件夹**并显示当前 **YOLO** 状态（见下文）。

`/permissions` 同时也是受信文件夹的管理入口（子命令形式）：

```
/permissions                  显示摘要（等价于不带任何参数）
/permissions dir-add <path>   添加受信文件夹（相对路径按 cwd 解析，或绝对路径）
/permissions dir-off <path>   移除单个受信文件夹（别名：dir-remove <path>）
/permissions dir-clear        清空所有受信文件夹
```

- 空参数或无法识别的参数 → 仅显示摘要（**不会**把未知参数当成路径误添加；添加必须显式写 `dir-add`）。
- `dir-off` 不带路径 → 无操作 + 显示摘要。
- 任意子命令执行后都会**回显完整摘要**，让你立刻看到结果状态。

受信文件夹的语义见下文「受信文件夹」。

## YOLO 模式

YOLO 模式会**绕过所有权限检查**：每一次 `tool_call` 在进入路径 / bash / ask 逻辑之前就直接短路返回 `allow`（放行）。包括工作目录外的读写、`deny` 规则、以及无 UI 时的「失败安全阻止」，**全部失效**。

### 两种启用方式

1. **配置文件（持久、会话级）**

   在全局或项目配置的**顶层**设置 `"yolo": true`：

   ```jsonc
   {
     "yolo": true,
     "permission": { "external": { "default": "ask" } }
   }
   ```

   两层配置取 **OR**：全局或项目**任一**为 `true`，会话即以 YOLO 启动。配置在磁盘上修改后会被热重载（mtime 轮询）实时生效。该字段默认为 `false`，且**不会**被写入自动生成的默认模板或 fail-safe 配置。

2. **`/yolo` 命令（运行时切换、仅当前会话、不落盘）**

   在交互式会话中输入 `/yolo` 即可立即翻转当前会话的 YOLO 状态。它是**纯内存**开关，**绝不**写回任何配置文件，重载 / 重启后失效。再次输入 `/yolo` 会再次翻转。

### 优先级（precedence）

命令覆盖（override）**始终优先于**配置，且双向生效：

| override（`/yolo`） | 配置 `yolo` | 实际生效 |
| --- | --- | --- |
| 未设置（null） | `false` | **关闭** |
| 未设置（null） | `true` | **开启**（由配置决定） |
| `true` / `false` | 任意 | **取 override 值** |

会话开始时 override 为 `null`，实际状态等于配置的 OR 结果；一旦用 `/yolo` 设置过 override，之后的热重载就不再改变它（override 一直有效，直到会话结束）。

### ⚠️ 安全提示

YOLO 模式会**禁用本扩展的核心安全保证**：

- 工作目录外（cwd-external）的读、写、编辑全部放行；
- 所有 `deny` 规则失效；
- **尤其在无 UI 的非交互 / 子代理场景下，`ask` 的「失败安全阻止」会被绕过**——原本会阻止的操作现在会被静默放行。

请仅在完全可信的沙箱环境（如一次性容器、临时虚拟机）中使用，并避免将其写入会被他人复用的全局配置。

## 受信文件夹

受信文件夹把一个目录在本会话内**临时**标记为「受信」：即使 YOLO 模式关闭，对该文件夹（及其任意子路径）的工具调用也会被**默认放行**——跳过 `deny` / `ask`，与「在工作目录内」完全等价。可理解为「额外指定第二个工作目录」。通过 `/permissions` 的 `dir-*` 子命令管理（语法见上）。

它解决的核心场景：你确实需要在本会话里读写某个 cwd 之外的目录（例如共享依赖、系统配置），但又不想为了这一个目录而开 YOLO 全量放行。

### 生效规则

- **仅当前会话、纯内存**：受信集合保存在扩展的闭包里（与 `/yolo` 的 override 完全一致），**绝不**写盘；重载 / 重启后失效。
- **与 cwd 同级、跳过 deny**：受信文件夹内的路径走的是和 cwd 一样的「短路放行」逻辑，因此该目录内的 `deny` 规则也会被跳过。请勿受信存放 `*.env` 等机密的目录——那等同于把它们放进 cwd。
- **YOLO 仍优先**：YOLO 开启时所有检查都被绕过，受信文件夹不再有意义（子命令仍可用；摘要中会标注 YOLO 处于开启状态）。
- **规范化方式**：添加时把相对路径解析为绝对路径并去掉单个结尾分隔符，因此 `dir-add /a/b/` 与 `dir-add /a/b` 视作同一条目；采用**纯词法**匹配（不做 `realpath`），与 cwd 判定保持一致。

### Bash 的特殊语义

对于 bash，**所有**被识别为「cwd 外」的绝对路径都必须落在受信文件夹内才会被放行（而非「任一」）。这样可以拦截向受信目录之外的写入，例如：

```
/permissions dir-add /d
cp /d/a /etc/b      # 被拦截：/etc/b 不在受信范围
```

此外，含 `..` 父级穿越的命令（如 `cat ../sibling`）不会触发受信短路——因为我们无法可靠地把裸 `../x` 映射到某个受信文件夹，这类命令仍按正常规则（deny / ask）处理。

> **引号守卫（安全）**：当命令中包含**任意引号**（`"` 或 `'`）时，受信短路会被禁用，命令回退到正常解析（deny / ask）。这是因为路径提取正则不把引号视作路径起点，带引号的外部目标（如 `"/etc/b"`）会被漏数，否则会让 `cp /d/a "/etc/b"` 这类**数据外泄**被误判为「全部受信」而自动放行。详见 `docs/TRUST_SPEC.md` §10b。该守卫只会让受信**更严格**，绝不会放宽。

## Home 路径识别

主目录永远不属于 cwd，无论路径怎么写都按「外部」处理：

1. **路径类工具展开主目录简写**：`read ~/.foo`、`read $HOME/.foo`、`read ${HOME}/.foo` 会先展开为绝对路径再与 `cwd` 比较——否则 `~/.foo` 会被当作 cwd 下的相对目录而错误放行。
2. **bash 扫描主目录与引号路径**：`cat ~/.foo`、`cat "$HOME/.foo"`、`cat "/etc/foo"` 都被识别为外部操作。

`/permissions dir-add ~/.pi/agent` 中的 `~` 同样会正确展开。

### 有意的非对称

`external.path` 规则（如 `*/.pi/agent/*: allow`）只作用于路径类工具（`read`/`write`/`edit`/`find`/`grep`/`ls`），**不影响 bash**。因此：

```
read ~/.pi/agent/foo.md       → 允许（命中 path 规则）
cat ~/.pi/agent/foo.md        → 拒绝（bash 外部操作，默认 deny）
```

如需在会话内放开 bash 对 `~/.pi/agent` 的访问，用 `/permissions dir-add ~/.pi/agent`（会话级、重启即失效），用毕 `dir-off` 移除。这与「默认拒绝」的全局策略（`external.default: "deny"` + `*/.pi/agent/*: allow` 路径规则）天然搭配。

## 安全模型

本扩展是**行为控制，不是操作系统级沙箱**。它检查工具调用中的路径与命令文本，但不拦截子进程对文件系统的实际操作。非文件系统工具（`mcp`/`skill` 等）一律放行；暴露文件系统能力的 MCP 服务（如通用的 `filesystem` 工具）会完全绕过本扩展——本扩展只拦截 Pi 原生的文件工具与 `bash`。

| 目标 | 是否覆盖 |
| --- | --- |
| A — 阻止 agent 游荡到工作区之外 | **是** —— 默认拒绝 + 主目录路径识别 |
| B — 防止意外读取密钥 | **大部分** —— 文件工具与直接写出路径的 bash 命令；见下方 `.env` 说明 |
| C — 防御模型通过任意代码刻意外泄密钥（如 `npm test` 读取 `~/.secrets`） | **否** —— 请用容器 / 虚拟机 / 操作系统级沙箱 |

### 推荐的全局策略（默认拒绝）

安装自带的默认拒绝策略：

```bash
mkdir -p ~/.pi/agent/extensions/pi-permission-sandbox
cp config/config.hardened.json ~/.pi/agent/extensions/pi-permission-sandbox/config.json
```

效果：

```
$CWD/**                  ALLOW 全部放行
~/.pi/agent/**           仅 Pi 文件工具 ALLOW（bash 仍被拒绝）
其它一切                 DENY
.env / .env.* / .ssh/**  DENY（cwd 外）
AWS 凭据、gcloud          DENY（cwd 外）
```

完整文件见 [`config/config.hardened.json`](./config/config.hardened.json)：以 `external.default: "deny"` 搭配对 `~/.pi/agent`（含其下所有路径）的路径放行规则。偶尔需要对 `~/.pi/agent` 执行 bash 时，用 `/permissions dir-add ~/.pi/agent` 做会话级受信，而不是放宽配置。

### `.env` 说明

**cwd 内的 `.env` 不受限制** —— 扩展先检查 cwd 边界再应用 `external.path` 规则，而且 `python -c 'print(open(".env").read())'` 本来就是在不受限的 cwd 内执行的任意代码。静态规则无法覆盖所有路径。因此不变式是：**真实密钥放在仓库之外**（`~/.secrets/...`、Keychain、1Password）；仓库里只保留 `.env.example` 这类不含密钥的文件。

### 在正确的工作区根目录启动 Pi

从 `~` 启动 `pi` 会把整个主目录当作受信 cwd。请从仓库根目录启动 —— 例如用一个先 `cd` 到 `git rev-parse --show-toplevel` 的 shell 函数再启动 pi。

## 安全说明

- 无 UI 的非交互场景下，`ask` 一律**失败安全地阻止**（绝不静默放行）——这也是本扩展作为子代理时的核心安全保证。
- 本扩展仅拦截 `tool_call`，不修改工具结果、不读取工具内容。
- 工作目录判定使用 `resolve(cwd, path)` + 前缀比较；注意 `..` 穿越会被正确识别为外部路径。
- 主目录简写（`~`/`$HOME`/`${HOME}`）与引号包裹的绝对路径在路径工具与 bash 扫描中均被识别为 cwd 外，不会因路径写法不同而绕过检测。

## 限制（聚焦核心版）

- 全局 + 项目两层配置（两层中最严格的适用规则生效——`deny > ask > allow`；详见上文「项目级配置」）。
- bash 仅做轻量路径 token 扫描，不解析完整命令语义。
- 不含审查日志、配置编辑器、deny 计数等高级特性。

## 许可证

MIT
