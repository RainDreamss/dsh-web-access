# 架构与方案

本插件是「DSH 远程接入」这套组合里最薄的一环。它只做一件事：**把当前 `dsh web` 进程的登录
URL / 令牌发布出去，并让 DSH Go 在隧道建立前拿到它**。另外两件由别的组件负责：

```
                   ┌──────────────────────────── 桌面端 / 浏览器 ───────────────────────────┐
                   │                                                                        │
   dsh web（宿主）  │   dsh-remote 插件：常驻 SSH 隧道（端口转发），浏览器直接打开发布的 URL    │
   127.0.0.1:3080  │                                                                        │
        │          └────────────────────────────────────────────────────────────────────────┘
        │
        │  ┌──────────────────────── dsh-web-access（本插件）────────────────────────┐
        ├──┤ GET /dsh-web-access        JSON：url / token / port / pid / file / launch │
        │  │ $DSH_HOME/dsh-web-access/token.env   0600，含 PID                        │
        │  └──────────────────────────────────────────────────────────────────────────┘
        │
        │  ┌──────────────── dsh-web-url.mjs（启动器，随插件分发）────────────────────┐
        └──┤ 只读 token.env → HTTP 探针验活 → 打印横幅 → 守到令牌换代或 SSH 断开      │
           └──────────────────────────────────┬──────────────────────────────────────┘
                                              │  DSH Go「托管启动」：执行命令 → 读横幅 →
                                              │  在 SSH 上建隧道 → 登录
                                       ┌──────┴──────┐
                                       │   DSH Go    │  手机端
                                       └─────────────┘
```

## 三个组件，三种职责

| 组件 | 负责 | 不负责 |
|---|---|---|
| **dsh-remote**（桌面端） | 常驻 SSH 隧道、端口转发、远程工作区 | 令牌 |
| **DSH Go**（手机端） | SSH 主机配置、托管启动、读取横幅、建隧道 | 令牌的获取方式 |
| **dsh-web-access**（本插件） | 发布当前实例的 URL / 令牌；生成「启动命令」；启动器读令牌并守着连接 | 建隧道、访问控制、鉴权策略 |

## 为什么需要它

`dsh web` 的启动令牌是**进程级**的：每次启动随机生成，重启即失效。DSH Go 的两种模式都会卡住：

- **仅连接**：令牌写死在主机配置里，`dsh web` 一重启就 401；
- **托管启动**：需要一个能反复输出"当前令牌"的启动命令——而 `dsh web` 自己打印的那行横幅，只在
  它启动时出现一次。

本插件把这两件事拆开：**进程生命周期归 `dsh web`（systemd / 桌面 App），令牌转发归启动器**。
启动器每次被 DSH Go 调用时都重新读状态文件，因此永远拿到当前实例的令牌。

### dsh 0.3.0 之后

0.3.0 把**登录态**持久化了，但没有改变令牌的进程属性：

| 0.3.0 的变化 | 对本插件的影响 |
|---|---|
| 签名密钥落盘（`client-connection/browser-session`）、默认 30 天（可配）的签名 Cookie、登录台账 | **浏览器**首次登录后跨重启不再 401；插件里"刷新页面重取令牌"只在新设备/新实例时需要 |
| `connection.authenticatedUrl()`、`connection.requestRejection()` 移除 | 取 URL 改为 `webserver/entry-url` 事件（Token provider 贡献签名 URL）；路由声明 `auth: 'required'` |
| 路由默认要求认证 | 本插件的路由本来就该受保护，现在由 WebServer 统一执行 |

**令牌仍是每进程随机**，所以 DSH Go 的「仅连接」（手填令牌）与「托管启动」（读横幅）仍然依赖本插件
转发当前实例的 URL/令牌。插件不会启动 `dsh web`，只附着到已在运行的实例（桌面 App 或 systemd）。

**有意偏离**：官方把 login URL 描述为 "never persist or log it"，而本插件的 `token.env` 正是为了
DSH Go 而持久化它。该文件 0600、仅本机、带 PID，且读取方会在连接前校验实例；这是接入第三方客户端
必须付出的代价，已在此记录。

## 两条接入路径

1. **浏览器**：设置页「WEB远程」给出 URL（含令牌）与二维码；桌面端用 dsh-remote 的隧道把
   `127.0.0.1:3080` 转出来，浏览器打开即可。令牌变了刷新页面重取。
2. **手机（DSH Go）**：设置页给出启动命令（按端生成、可复制/扫码）；DSH Go 在 SSH 上执行它，
   读一行 `dsh web: <url>`，据此建隧道并登录。

## 启动器的契约

- **只读**：只读 `token.env`，不写、不改权限、不 rename；
- **stdout 只有一行横幅**：`dsh web: http://127.0.0.1:<port>/?token=<token>`，格式与 dsh 自己打印的一致；
- **诊断走 stderr**；退出码：`0` 正常/换代/父进程消失，`1` 用法或状态文件错误，`2` 超时无状态文件，
  `3` 监听不可达或令牌一直被拒；
- **兼容 DSH Go 追加的参数**：`--host 127.0.0.1 --port 0 --no-open` 一律忽略；
- **活性判据是 HTTP 探针**，不是 PID：`GET <origin>/?token=<token>` → 2xx/3xx 有效，401/403 陈旧，
  连接被拒 = 没起。PID 在 `token.env` 里只是信息（跨 OS 无意义），Linux 上才与 systemd `MainPID` 交叉校验。

## 生命周期

| 事件 | 插件（制品） | 启动器（实例） |
|---|---|---|
| 安装 / 升级 | 随 `dsh plugin add` 进 profile，无机器级副本 | — |
| 卸载 | 包目录删除 | 文件随之消失 |
| `dsh web` 启动 | 写 `token.env`（原子替换，0600） | — |
| `dsh web` 重启（令牌变） | 重写 `token.env` | 探到 URL 变化 → `exit 0`，App 重连时重跑命令拿新令牌 |
| SSH 会话建立 | — | 每次连接起一个实例 |
| SSH 会话断开 | — | 父进程消失 → `exit 0`，不留孤儿 |
| 手机切主机 / 断网 | — | 实例随会话退出 |

`dsh web` 自己的生死由它的管理者负责（systemd / 桌面 App）；启动器只在 Linux 上、状态文件迟迟不出现时
尝试一次 `systemctl --user start`，其余平台不做任何"拉起来"的动作。

## 跨端：命令由插件生成，不靠人拼

插件运行在 `dsh web` 进程内，天然知道所有绝对路径，因此它生成命令而不是让用户拼：

| 平台 | 解释器 | 命令形态 |
|---|---|---|
| Linux / macOS | dsh 自己的 `process.execPath`（即 node） | `'<node>' '<pkg>/tools/dsh-web-url.mjs'` |
| Windows | `$DSH_HOME/dsh-runtimes/*/dependencies/node/bin/node.exe`（dsh 按需下载） | `"<node.exe>" "<pkg>\tools\dsh-web-url.mjs"` |
| Windows（没下载过 runtime） | Electron-as-node 兜底 | `set "ELECTRON_RUN_AS_NODE=1" && "<Harness.exe>" "<script>"` |
| WSL（SSH 落在 WSL） | WSL 自己的 node（推荐） | `node '/mnt/c/.../dsh-web-url.mjs'` |
| WSL（没有 node） | Windows 的 node（interop） | `/mnt/c/.../node.exe C:/.../dsh-web-url.mjs` |

WSL 两条变体的差别不只是速度：**原生 node 形态的进程生命周期跟随 SSH 会话**；interop 形态的父进程是
WSL 的 `/init`，会话结束后父进程检测不会触发，只能靠令牌轮换退出。因此卡片把原生 node 标为推荐。

## 状态文件发现

`token.env` 的位置取决于部署，启动器按顺序找，多候选时**探针优先、mtime 兜底**：

1. `--state` / `DSH_WEB_STATE`
2. `$DSH_HOME/dsh-web-access/token.env`（或 `--dsh-home`）
3. `~/.dsh/dsh-web-access/token.env`
4. Linux：`/mnt/<盘>/Users/*/.dsh/dsh-web-access/token.env`（WSL 读 Windows 侧）

`--check --verbose` 会把候选与判定依据逐条打出来。

## 安全边界

- `token.env` 是完整凭据：`0600`，不进 git，不外发；`GET /dsh-web-access` 与 `/api` 同等级鉴权
  （未认证 401、不可信 Host 403）；
- 二维码把凭据编码成图像，截图等于泄露（URL / 令牌两个二维码含凭据；启动命令与 WSL 命令的二维码不含令牌）；
- Web 端口不对外暴露：推荐 SSH `-L`、frp 只映射 SSH，或用 dsh-remote 的端口转发；不需要 TLS 反代；
- 本插件不改变 dsh 的鉴权策略，只是把已有凭据换个地方呈现。

## 已知局限

- 启动器要求横幅里的 `host:port` 从"启动命令所在的机器"可达；跨网络边界时只能信状态文件，必要时 `--no-probe`；
- Windows 上 dsh 的 `node.exe` 是按需下载的：没下载过时回退 Electron-as-node（需要 cmd 设环境变量）；
- 令牌换代依赖 App 重连时重跑命令；App 缓存旧令牌期间不会主动刷新；
- 设置页依赖 `settings.section` slot；宿主不提供时页面不出现，仍可直接用 `token.env`。
