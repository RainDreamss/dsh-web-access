# dsh-web-access

## 一句话

把当前 `dsh web` 实例的登录 URL 与启动令牌发布给设置界面和 `dsh-web-attach.sh`，让 systemd 托管的 dsh 能被 DSH Go「托管启动」稳定接管。

## 它会显示什么

设置 → WEB远程 页：

- **登录 URL**：`http://127.0.0.1:<port>/?token=<token>`，带复制按钮
- **启动令牌**：单独展示，带复制按钮
- **每个块一个二维码**：URL、令牌、本机命令、两条 WSL 命令，各可扫码取用
- **实例信息**：端口、PID、状态文件路径

## 它为什么存在

`dsh web` 的启动令牌每个进程随机生成，systemd 重启后一定变化。DSH Go 的「仅连接」把令牌写死在配置里，重启即失效；「托管启动」又需要一个能反复输出的启动命令。

这个插件把“当前实例的令牌”写成带 PID 的状态文件，脚本读取并校验 PID 后按 dsh 原生横幅格式打印，于是：

- 进程生命周期归 systemd
- 令牌转发归脚本
- 客户端（DSH Go）每次重连都能拿到当前令牌
- 多台手机各自启动脚本，互不影响

## 依赖

- DSH Web/Desktop（`webServer`、`connection` 服务）
- 可选：systemd 用户单元 + `tools/dsh-web-attach.sh`

## 边界

- 不改变鉴权策略，只是呈现已有凭据
- 令牌是敏感凭据，状态文件固定 `0600`
- 设置页依赖 `settings.section` slot；宿主不提供时页面不出现
