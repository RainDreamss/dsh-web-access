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
tools/dsh-web-attach.sh  DSH Go 托管启动脚本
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

3. 保存后再点「测试连接」，结果在页面底部逐项显示：连接服务器、验证主机指纹、启动 DSH、建立隧道、登录。

脚本的行为：

| 事件 | 结果 |
|---|---|
| SSH 会话断开 | 父进程变化 → 脚本退出，不留残余 |
| `dsh-web` 重启（令牌变） | 脚本检测到 MainPID 变化 → 退出；App 下次重连重跑脚本，读到新令牌 |
| 多台手机同时连 | 各自一个实例、各自退出，互不干扰 |

脚本不设全局锁、不杀别人的进程；`systemctl --user start` 和读状态文件都是幂等的。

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
