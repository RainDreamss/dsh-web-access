# dsh-web-access

把当前 `dsh web` 进程的**登录 URL 与启动令牌**发布出来，供两处使用：

1. **设置卡片**（设置 → 通用）：显示 URL、令牌、两个二维码（URL 直连 / 令牌），带复制按钮；
2. **状态文件** `$DSH_HOME/dsh-web-access/token.env`（0600）：供 `tools/dsh-web-attach.sh` 读取，
   让 DSH Go 的「托管启动」在 `dsh web` 重启后仍能拿到**当前实例**的令牌。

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
- **手机**：DSH Go 的「SSH 主机」+ 本插件的托管脚本，令牌由脚本自动提供。

这样链路的加密与身份校验都由 SSH 负责：没有公网 Web 端口、没有证书续期、没有反向代理要维护。
浏览器每次需要的 token 从设置卡片、二维码或 `token.env` 取。

## 安装形式

- `dsh plugin add <目录>`：以 **link（软链接 / junction）** 形式装进 profile，适合开发时改代码即时生效；
- `dsh plugin add <tarball>` 或从 npm 安装：实体副本，适合部署，删掉源码目录也不影响运行。

## 目录

```
index.js                 Host 半：注册 /dsh-web-access，写 token.env
client.js                Client 半：设置卡片（内联二维码库）
vendor/qrcode.js         二维码生成库（qrcode-generator 1.4.4, MIT）
tools/dsh-web-attach.sh  DSH Go 托管启动脚本（Linux + systemd）
tools/dsh-web-url.mjs    DSH Go 托管启动器（Node 版，跨平台：Linux / Windows / WSL）
tools/dsh-web-url/       DSH Go 托管启动器（Go 版，静态单文件，无运行时依赖）
tools/bin/               上面这个的编译产物（git 忽略，随插件包分发）
tools/build.sh           交叉编译
tools/prepack.sh         打包前检查二进制是否就位
tools/test-launcher.sh   启动器行为测试（含与 .mjs 的逐字节对比）
systemd/dsh-web.service  systemd 用户单元模板
docs/DETAIL.md           插件详情页文案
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
脚本会回退读取同目录的 `web.out`（systemd 捕获的启动横幅）。

## systemd

`systemd/dsh-web.service` 是模板；关键是把启动横幅和状态文件放到同一个目录，并在启动前清理：

```ini
ExecStartPre=/bin/sh -c 'mkdir -p "%h/.dsh/dsh-web-access" && rm -f "%h/.dsh/dsh-web-access/web.out" "%h/.dsh/dsh-web-access/token.env"'
ExecStart=%h/.npm-global/bin/dsh web --no-open --port 3080
StandardOutput=append:%h/.dsh/dsh-web-access/web.out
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

1. 把脚本放到固定位置并赋可执行权限：

   ```sh
   install -m 755 tools/dsh-web-attach.sh ~/bin/dsh-web-attach.sh
   ```

2. DSH Go → **远程主机** → 你的主机 → **编辑** → **DSH**：

   | 项 | 填什么 |
   |---|---|
   | 实例管理 | **托管启动** |
   | 启动命令 | **`/home/<你的用户名>/bin/dsh-web-attach.sh`** |
   | 工作目录（可选） | 你的工作目录，例如 `/home/<你的用户名>` |
   | 端口 / 令牌 | 不用填，脚本会输出 |

   把 `/home/<你的用户名>` 换成实际的绝对路径，例如：

   ```
   /home/alice/bin/dsh-web-attach.sh
   ```

   必须是**绝对路径**；写 `~/bin/...` 在非登录 SSH shell 里可能不展开。

   主机不是「Linux + systemd」时（Windows、WSL、没有 systemd 的 Linux），改用下面
   「跨平台启动命令」里的那一行。

3. 保存后再点「测试连接」，结果在页面底部逐项显示：连接服务器、验证主机指纹、启动 DSH、建立隧道、登录。

脚本的行为：

| 事件 | 结果 |
|---|---|
| SSH 会话断开 | 父进程变化 → 脚本退出，不留残余 |
| `dsh-web` 重启（令牌变） | 脚本检测到 MainPID 变化 → 退出；App 下次重连重跑脚本，读到新令牌 |
| 多台手机同时连 | 各自一个实例、各自退出，互不干扰 |

脚本不设全局锁、不杀别人的进程；`systemctl --user start` 和读状态文件都是幂等的。

## 跨平台启动命令（Windows / WSL）

> 这一节是 Node 版（`tools/dsh-web-url.mjs`）的用法，保留作**参考实现与测试金标准**；
> 实际部署请优先用下面的「单一二进制」，它不需要 node，也不用往 `~/bin` 拷。

`tools/dsh-web-attach.sh` 依赖 `/bin/sh`、`systemd` 和 `/proc`，只在 Linux 上成立。Windows 没有这些，
WSL 里的 systemd 也管不到 Windows 侧的 `dsh web`。`tools/dsh-web-url.mjs` 用纯 Node 实现同一份契约
（打印一行横幅，进程活着 = 隧道活着），零依赖，一套逻辑覆盖 Linux / Windows / WSL。

它不靠 PID 判断实例是否还活着：`token.env` 里的 PID 是「写文件那个进程」的，跨 OS 边界没有意义
（WSL 里读到的是 Windows PID）。判断方式是对监听发一个请求：

```
GET <origin>/?token=<token>
  2xx/3xx  → 这个令牌属于当前活着的实例
  401/403  → 状态文件是旧的，等插件写入新令牌
  连接被拒  → 监听还没起来
```

| 选项 | 作用 |
|---|---|
| `--once` | 打印一次横幅就退出（自测用） |
| `--json` | 打印结构化快照（url / token / port / pid / verified） |
| `--check` | 逐项断言：状态文件、URL、令牌、PID、横幅格式、探针 |
| `--state PATH` | 指定状态文件（默认 `$DSH_HOME/dsh-web-access/token.env`） |
| `--interval` / `--timeout` | 看门狗轮询间隔 / 等待可用实例的上限（秒，默认 5 / 60） |
| `--no-probe` | 跳过 HTTP 探针（仅在探针不可达、但你能从别处确认实例活着时用） |
| `--verbose` | 把判断过程打到 stderr |

退出码：`0` 正常（实例换代或父进程消失）· `1` 用法或状态文件错误 · `2` 超时仍没有状态文件 ·
`3` 监听不可达或令牌一直被拒。stdout 只有横幅，诊断一律走 stderr。

### 启动命令怎么写

| 场景 | 启动命令 |
|---|---|
| Linux + systemd | 仍用脚本：`/home/<你的用户名>/bin/dsh-web-attach.sh` |
| Windows（cmd / Windows OpenSSH） | `set "ELECTRON_RUN_AS_NODE=1" && "<DSH 安装目录>\DeepSeek Harness.exe" "<用户目录>\bin\dsh-web-url.mjs"` |
| WSL（22 端口在 WSL 里） | `DSH_HOME=/mnt/c/Users/<user>/.dsh node /mnt/c/Users/<user>/bin/dsh-web-url.mjs` |

Windows 侧没有独立的 `node`，但 DSH 自己带了一个：`resources\runtime\cli\bin\dsh.cmd` 就是用
`ELECTRON_RUN_AS_NODE=1` 启动 `DeepSeek Harness.exe` 的（实测 Node 24）。机器上另装了真 `node` 的话，
把命令换成 `node "<...>\dsh-web-url.mjs"` 更省事。

> **DSH Go 会往启动命令后面追加 `--host 127.0.0.1 --port 0 --no-open`**（这几个参数本来是传给 `dsh web` 的）。
> `tools/dsh-web-url.mjs` 会识别并忽略它们；`tools/dsh-web-attach.sh` 从不读 `$@`，所以天然不受影响。
> 自己写启动命令时必须容忍这几个参数，否则 App 会报「远端 DSH 启动后立即退出」。

WSL 场景有两个前提：22 端口落在 WSL，且 `127.0.0.1:3080` 从 WSL 里能到 Windows 侧的监听
（镜像网络的 WSL 满足；NAT 模式请先在 WSL 里验证
`curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/` 是 303/401 而不是连接失败）。
另外 `DSH_HOME` 必须指向 Windows 侧的 `.dsh`，否则会去找 WSL 自己的 `~/.dsh`。

### 安装与自测

```sh
# Linux：装到固定位置
install -m 755 tools/dsh-web-url.mjs ~/bin/dsh-web-url.mjs

# 单次打印（应输出一行 dsh web: ...）
node ~/bin/dsh-web-url.mjs --once

# 逐项断言
node ~/bin/dsh-web-url.mjs --check

# 旧令牌应被判为陈旧：--state 指向伪造的旧文件，2 秒后退出码 3
node ~/bin/dsh-web-url.mjs --state /tmp/old.env --timeout 2
```

`dsh web` 重启后启动器会自行退出（横幅里的实例换代了），App 下次重连重跑命令、拿到新令牌。

## 单一二进制（随插件分发，推荐）

`.mjs` 需要 node，`.sh` 需要 `/bin/sh` + systemd。`tools/dsh-web-url/`（Go）是同一份契约的第三种实现：
`CGO_ENABLED=0` 编出的**静态单文件**，并且**作为插件包的一部分**（`tools/bin/`）分发，
DSH Go 里只填它的绝对路径——不需要 node，也不需要额外往 `~/bin` 拷一份。

```sh
sh tools/build.sh                                # 产物：tools/bin/dsh-web-url-<os>-<arch>[.exe]
GO=/home/you/.local/go/bin/go sh tools/build.sh  # 指定 go
TARGETS="linux/amd64" sh tools/build.sh          # 只编一个
```

`tools/bin/` 是 git 忽略的（二进制不进仓库），但会跟着插件走：

- **link 安装**（桌面端）：`~/.dsh/profiles/<profile>/node_modules/dsh-web-access/` 就是仓库本身，
  编译一次，DSH Go 直接指向那个路径即可；
- **tarball 安装**：`npm pack` 会带上 `tools/bin/`（`prepack` 会检查，缺文件直接报错），
  所以**打包前先在构建机跑一次 `tools/build.sh`**。

| 场景 | DSH Go 启动命令 |
|---|---|
| Linux / WSL | `/home/<user>/.dsh/profiles/<profile>/node_modules/dsh-web-access/tools/bin/dsh-web-url-linux-amd64` |
| Windows（OpenSSH） | `C:\Users\<user>\.dsh\profiles\<profile>\node_modules\dsh-web-access\tools\bin\dsh-web-url-windows-amd64.exe` |

WSL 里可以直接用 `/mnt/c/Users/<user>/.dsh/...` 那条路径执行 Windows 侧安装的这份二进制：它会自动找到
`/mnt/c/Users/<user>/.dsh/dsh-web-access/token.env`，不需要装 Go、不需要 shim、不需要副本。
（也可以拷到 `~/bin/dsh-web-url` 图个短命令，行为完全一样。）

它比 `.mjs` 多做的一件事是**找状态文件**：WSL 里没有 `$USERPROFILE`，所以按顺序找，并在多个候选里选择：

| 顺序 | 候选 |
|---|---|
| 1 | `--state` / `DSH_WEB_STATE` |
| 2 | `$DSH_HOME/dsh-web-access/token.env` |
| 3 | `~/.dsh/dsh-web-access/token.env` |
| 4 | Linux 挂载的 Windows 盘：`/mnt/<盘>/Users/*/.dsh/dsh-web-access/token.env` |

多个候选时：**HTTP 探针能通过的那个赢**（说明该令牌属于活着的那台实例），都通过不了再取 mtime 最新的。
`--check --verbose` 会把候选和判定依据逐条打出来；`DSH_WEB_SEARCH_ROOTS` 可覆盖第 4 步的挂载根（测试用）。

自测：

```sh
LIVE_STATE=/path/to/token.env tools/test-launcher.sh
```

有 node 时它会先与 `dsh-web-url.mjs` 做**逐字节**对比（`--once` / `--json --once` / `--check`），再覆盖状态文件发现、
旧令牌、缺文件、参数校验、看门狗换实例等断言。`--version` 打印构建版本与提交号，便于核对线上部署的是哪一版。

## 手动验证

```sh
# 1. 插件是否写了状态文件
cat ~/.dsh/dsh-web-access/token.env

# 2. 脚本能否打印当前实例那一行
timeout 10 ~/bin/dsh-web-attach.sh

# 3. 重启服务后，脚本应自行退出；再次执行应打印新令牌
systemctl --user restart dsh-web
timeout 10 ~/bin/dsh-web-attach.sh
```

## 安全

- `token.env` 是完整凭据：能读它的人就能控制这台 dsh。保持 `0600`，不要进 git、不要外发。
- 二维码把令牌编码成图像，截图同样等于泄露凭据。
- 本插件不改变 dsh 的鉴权策略，只是把已有凭据换个地方呈现。

## 限制

- 设置卡片挂在“设置 → 通用”的一行里；独立设置页需要客户端 slot 契约，后续再加。
- 令牌随进程变化，卡片展示的是当前值；换实例后刷新页面或点卡片里的「刷新」。
- 依赖 `webServer.getOrigin()` 与 `connection.authenticatedUrl()`，DSH 版本差异大时以实际 API 为准。
- `dsh-web-url.mjs` 的活性判定要求横幅里的 host:port 从「启动命令所在的机器」可达；跨网络边界（例如
  转发到另一台机器）时它只能信状态文件，必要时用 `--no-probe`。
