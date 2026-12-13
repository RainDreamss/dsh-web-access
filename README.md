# dsh-web-access

把当前 `dsh web` 进程的**登录 URL 与启动令牌**发布出来，供两处使用：

1. **设置页「WEB远程」**（设置 → WEB远程）：URL、启动令牌、DSH Go 启动命令（本机 / WSL 两条）各占一块，每块带复制按钮与二维码；
2. **状态文件** `$DSH_HOME/dsh-web-access/token.env`（0600）：供 `tools/dsh-web-url.mjs` 读取，
   让 DSH Go 的「托管启动」在 `dsh web` 重启后仍能拿到**当前实例**的令牌。

整体方案、组件分工与生命周期见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

令牌是进程级凭据，`dsh web` 每次启动都会换一个。本插件只发布“当前进程”的那一个；状态文件里带 PID，
读取方必须先核对 PID，避免误用上一个实例的陈旧令牌。

## 它能解决什么

DSH Go 的「仅连接」把启动令牌写死在主机配置里，`dsh web` 一重启就 401；「托管启动」又需要一个能反复
输出当前令牌的启动命令。这个插件把令牌写成带 PID 的状态文件，脚本校验 PID 后按 `dsh` 原生横幅格式打印：

```
dsh web: http://127.0.0.1:<port>/?token=<token>
```

于是进程生命周期归 systemd，令牌转发归脚本，客户端每次重连都能拿到当前令牌。

## 推荐怎么从外面访问

不要把 `dsh web` 的端口（默认 3080）直接暴露到公网，也不需要 TLS 反代。推荐用加密通道：

- **临时**：`ssh -p <SSH端口> <user>@<主机> -L 8080:127.0.0.1:3080`，浏览器打开 `http://127.0.0.1:8080/?token=<token>`；
  用完后关掉即可，不留监听面。
- **常驻**：`frp` 只映射 SSH，Web 端口不出网；或者用 DSH 的 **`dsh-remote` 插件**（SSH 远端工作区）的
  端口转发，把 3080 转出来，它自带自动重连，适合长期挂着。
- **手机**：DSH Go 的「SSH 主机」+ 本插件的托管启动命令，令牌由启动器自动提供。

这样链路的加密与身份校验都由 SSH 负责：没有公网 Web 端口、没有证书续期、没有反向代理要维护。
浏览器每次需要的 token 从设置页「WEB远程」或 `token.env` 取。

## 安装形式

- `dsh plugin add <目录>`：以 **link（软链接 / junction）** 形式装进 profile，适合开发时改代码即时生效；
- `dsh plugin add <tarball>` 或从 npm 安装：实体副本，适合部署，删掉源码目录也不影响运行。

## 目录

```
index.js                 Host 半：注册 /dsh-web-access，写 token.env
client.js                Client 半：设置 → WEB远程 页（内联二维码库）
vendor/qrcode.js         二维码生成库（qrcode-generator 1.4.4, MIT）
tools/dsh-web-url.mjs    DSH Go 托管启动器（唯一实现，纯 Node，随插件分发）
tools/test-launcher.sh   启动器行为测试
systemd/dsh-web.service  systemd 用户单元模板
docs/DETAIL.md           插件详情页文案
docs/ARCHITECTURE.md     方案与架构（与 dsh-remote / DSH Go 的配合）
```

## 安装

插件按 DSH 默认位置安装（profile 的 `node_modules`）：

```sh
dsh plugin --profile web add /path/to/dsh-web-access
```

桌面端也可以在 **插件 → 添加插件** 里选中本目录。装完重启宿主（或关→开插件行）。

## 状态文件

运行后自动生成：

```
$DSH_HOME/dsh-web-access/token.env
```

内容（每次启动重写）：

```sh
DSH_WEB_PID=1928
DSH_WEB_PORT=3080
DSH_WEB_URL='http://127.0.0.1:3080/?token=...'
DSH_WEB_TOKEN='...'
DSH_WEB_UPDATED='2026-12-06T21:11:03.000Z'
```

权限 `0600`，先写临时文件再 `rename`，读取方不会看到半个文件。插件不可用或尚未绑定时，
启动器会在超时后以 exit 2 退出（不再解析 dsh 的启动横幅）。

## systemd

`systemd/dsh-web.service` 是模板；关键是启动前清掉旧的状态文件（新启动器只读 `token.env`）：

```ini
ExecStartPre=/bin/sh -c 'mkdir -p "%h/.dsh/dsh-web-access" && rm -f "%h/.dsh/dsh-web-access/token.env"'
ExecStart=%h/.npm-global/bin/dsh web --no-open --port 3080
StandardOutput=journal
StandardError=journal
```

安装：

```sh
mkdir -p ~/.config/systemd/user
cp systemd/dsh-web.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now dsh-web
loginctl enable-linger "$USER"
```

`ExecStart` 的路径按实际安装位置修改。

## 在 DSH Go 里填什么

**不用手写命令。** 设置 → WEB远程 会按当前主机把命令生成好：每块都有「复制」按钮，也有二维码，
手机上扫码就能拿到完整字符串去粘贴。页面同时给出本机命令与 WSL 的两条变体。

1. DSH Go → **远程主机** → 你的主机 → **编辑** → **DSH**：

   | 项 | 填什么 |
   |---|---|
   | 实例管理 | **托管启动** |
   | 启动命令 | 粘卡片里的「DSH Go 启动命令（本机）」 |
   | 工作目录（可选） | 你的工作目录 |
   | 端口 / 令牌 | 留空，启动器会输出 |

2. 保存后点「测试连接」，结果逐项显示：连接服务器 / 验证主机指纹 / 启动 DSH / 建立隧道 / 登录。

启动器的行为（与实现无关的契约）：

| 事件 | 结果 |
|---|---|
| SSH 会话断开 | 父进程消失 → exit 0，不留残余 |
| `dsh-web` 重启（令牌变） | 探到 URL 变化 → exit 0；App 下次重连重跑命令，拿到新令牌 |
| 多台手机同时连 | 各自一个实例、各自退出，互不干扰 |
| `dsh-web` 没起来 | 等 60s；Linux 上先试一次 `systemctl --user start` |

## 启动器（`tools/dsh-web-url.mjs`）

一份 Node 实现覆盖 Linux / Windows / WSL / macOS，随插件分发，不往别处拷：

- **只读**：只读 `token.env`，不写、不 rename、不改权限；
- **复用 dsh 自己的 node**：插件知道 `process.execPath` 与 `$DSH_HOME/dsh-runtimes` 里的 `node.exe`，
  按平台生成「node 绝对路径 + 脚本绝对路径」（Windows 优先 dsh 的 node.exe，退回 Electron-as-node）；
- **活力判定是 HTTP 探针**（PID 跨 OS 没有意义）：

  ```
  GET <origin>/?token=<token>
    2xx/3xx → 这个令牌属于当前活着的实例
    401/403 → 状态文件是旧的，等插件写新令牌
    连接被拒 → 监听还没起来
  ```

- **状态文件发现**（WSL 里没有 `%USERPROFILE%`）：`--state`/`DSH_WEB_STATE` → `$DSH_HOME` → `~/.dsh` →
  Linux 挂载的 Windows 盘 `/mnt/<盘>/Users/*/.dsh`；多候选时**探针优先、mtime 兜底**，
  `--check --verbose` 会把候选与判定依据逐条打出来。

| 选项 | 作用 |
|---|---|
| `--once` | 打印一次横幅就退出（自测用） |
| `--json` | 打印结构化快照（url / token / port / pid / file / verified） |
| `--check` | 逐项断言：状态文件、URL、令牌、PID、横幅格式、探针 |
| `--state PATH` | 指定状态文件（默认自动发现） |
| `--dsh-home PATH` | 指定 dsh home（等价于 `DSH_HOME`） |
| `--interval` / `--timeout` | 看门狗轮询间隔 / 等待可用实例的上限（秒，默认 5 / 60） |
| `--unit NAME` | systemd 用户单元（默认 `dsh-web.service`，仅 Linux） |
| `--no-probe` | 跳过 HTTP 探针（探针不可达但实例确实活着时用） |
| `--verbose` | 把判断过程打到 stderr |
| `--version` | 打印版本与运行时 |

退出码：`0` 正常（实例换代或父进程消失）· `1` 用法或状态文件错误 · `2` 超时仍没有状态文件 ·
`3` 监听不可达或令牌一直被拒。stdout 只有横幅，诊断一律走 stderr。

> DSH Go 会往启动命令后面追加 `--host 127.0.0.1 --port 0 --no-open`（本来传给 `dsh web` 的）。
> 启动器识别并忽略它们；真未知参数仍然报错。

### 自测

```sh
LIVE_STATE=/path/to/token.env tools/test-launcher.sh   # 需要 node
```

14 条断言：横幅、`--json`、`--check`、追加参数、旧令牌(3)、缺文件(2)、未知参数(1)、`--interval 0`(1)、
`--version`、`--help`、`/mnt` 发现、`--state` 优先、`--dsh-home`、看门狗换实例退出 0。

## 手动验证

```sh
# 1. 插件是否写了状态文件
cat ~/.dsh/dsh-web-access/token.env

# 2. 用卡片里那条启动命令跑一次（--once 打印即退，--check 逐项断言）
<启动命令> --once
<启动命令> --check

# 3. 重启 dsh-web 后它应自行退出；App 下次重连会拿到新令牌
systemctl --user restart dsh-web
```

## 与 dsh 0.3.0 的关系

- dsh 0.3.0 把**登录态**持久化了：签名密钥（`client-connection/browser-session`）、默认 30 天（可配
  `authentication-token.cookieMaxAgeDays`）的签名 Cookie、以及登录台账。浏览器首次用 URL 里的令牌登录后，
  **宿主重启不再掉线**。
- **令牌本身仍是每进程随机**（`?token=`，重启必换）。所以「仅连接」手填令牌、以及 DSH Go 托管启动读横幅
  这两条路，仍然需要本插件把**当前实例**的 URL/令牌交出来。
- 0.3.0 移除了 `connection.authenticatedUrl()` 与 `connection.requestRejection()`：本插件改为从
  `webserver/entry-url` 事件取签名 URL，并声明路由 `auth: 'required'`（0.3.0 的默认值，显式写出防止默认变化）。

## 安全

- `token.env` 是完整凭据：能读它的人就能控制这台 dsh。保持 `0600`，不要进 git、不要外发。
- URL 与令牌的二维码把凭据编码成图像，截图同样等于泄露凭据（启动命令与 WSL 命令的二维码不含令牌）。
- 本插件不改变 dsh 的鉴权策略，只是把已有凭据换个地方呈现。

## 限制

- 设置页依赖 `settings.section` slot；宿主不提供该 slot 时页面不会出现，仍可用 `token.env`。
- 令牌随进程变化，卡片展示的是当前值；换实例后刷新页面或点卡片里的「刷新」。
- 依赖 dsh 0.3.0 的 `webserver/entry-url` 事件（Token provider 贡献签名 URL）与 `auth: 'required'` 路由默认值；
  更老的 dsh 需要旧版插件（0.1.x）。
- `dsh-web-url.mjs` 的活性判定要求横幅里的 host:port 从「启动命令所在的机器」可达；跨网络边界（例如
  转发到另一台机器）时它只能信状态文件，必要时用 `--no-probe`。
