# magpie-cherryai-auth

让 [Magpie](https://usemagpie.ai) 直接使用 **Cherry Studio（CN）订阅账号** 的模型：登录、请求签名都在插件里完成，不需要开着 Cherry Studio 桌面端。

- provider id：`cherryai`（界面名 `CherryAI (CN)`）
- API：`https://cloud.cherryai.com.cn/v1`；按模型目录的 `endpoint_type` 自动选协议：`openai-chat-completions` → `@ai-sdk/openai-compatible`（`/v1/chat/completions`），`anthropic-messages` → `@ai-sdk/anthropic`（`/v1/messages`），也兼容下划线旧写法
- 模型：随账号权益从云端目录自动拉取（当前 Cherry Plus：`deepseek-v4.1-flash-1214`、`glm-5.3-flash`、`qwen3.8-flash`，外加免费模型 `deepseek-v4.1-flash(free)`）；推理/工具/图像能力按目录的 `capabilities` 动态设置，推理档位（none/low/high/max）取自已知模型表
- 额度：通过 Magpie 的 `auth.usage` 钩子上报，`magpie quota`、网关 `GET /v1/magpie/quotas` 和 Web/面板用量页都能看到月度共享额度（百分比、CNY 金额、重置时间）
- 登录态自动续期：access token 10 分钟，refresh token 过期前 2 分钟轮换；刷新遇网络错误 / 5xx / `409 REQUEST_REPLAYED` 会重签（新时间戳、新请求 ID）指数退避重试最多 4 次；推理遇 401 强制刷新后重试一次

> 逆向实现的非官方插件，与 Cherry Studio 官方无关。详见文末「风险与免责」。

## 前置要求

- Magpie（原生版或 Docker 版，`magpie plugin` 命令可用）
- 一个 Cherry Studio CN 账号（`accounts.cherryai.com.cn`）；有 Cherry Plus 订阅时额度显示才有意义
- 支持 macOS / Linux / Windows（machineCode：macOS 用 `system_profiler` 的 `platform_UUID`、Windows 用 `MachineGuid`、Linux 用 `/sys/class/dmi/id/product_uuid` 或 `/etc/machine-id`，见 `index.mjs`）
- client secret：本机装了 Cherry Studio 时会**自动从其 `app.asar` 只读解析**（不落盘）；没有客户端时也可用文件 / 环境变量提供（见「安装 第 1 步」）

## 安装

### 1. client secret（通常不用手动做）

插件的预登录请求要用 Cherry Studio 桌面端内嵌的 client secret（HMAC 签名用）。**它不随本仓库分发**。查找顺序：

1. 环境变量 `CHERRYAI_CLIENT_SECRET`（或 `CHERRY_STUDIO_CLIENT_SECRET`）
2. 环境变量 `CHERRYAI_CLIENT_SECRET_FILE` 指向的文件
3. `$XDG_CONFIG_HOME`（默认 `~/.config`）下 `magpie-cherryai-auth/client-secret`
4. `CHERRY_STUDIO_APP_ASAR` 指向的 app.asar
5. **自动读取本机已安装的 Cherry Studio**：macOS `/Applications/Cherry Studio.app/.../app.asar`、Linux `/opt|/usr/lib/.../resources/app.asar`、Windows `%LOCALAPPDATA%/Programs`、`Program Files` 等常见路径——只读解析主进程入口，secret 只在内存里用，不落盘

也就是说：**本机装了 Cherry Studio 就什么都不用提取**（甚至不用启动它）。只有没装客户端又要登录时，才需要在任意一台装了 Cherry Studio 2.2.x 的机器上手动取一次值（下面脚本，macOS / Linux 路径按实际改）：

```bash
mkdir -p ~/.config/magpie-cherryai-auth && chmod 700 ~/.config/magpie-cherryai-auth
python3 - <<'PY' > ~/.config/magpie-cherryai-auth/client-secret
import pathlib, re
data = pathlib.Path("/opt/Cherry Studio/resources/app.asar").read_bytes()
m = re.search(rb'SignatureClient\("cherry-studio",\s*"([0-9a-f]{64})"', data)
assert m, "client secret not found (Cherry Studio 版本不同?)"
print(m.group(1).decode())
PY
chmod 600 ~/.config/magpie-cherryai-auth/client-secret
```

（Linux 桌面端默认路径 `/opt/Cherry Studio`；macOS 是 `/Applications/Cherry Studio.app/Contents/Resources/app.asar`。）

### 2. 加插件

```bash
git clone https://github.com/uibooker/magpie-cherryai-auth.git
magpie plugin add ./magpie-cherryai-auth
```

确认已登记：

```bash
magpie plugin list --json
# loaded[].spec 指向本目录，providers[] 里有 cherryai，usage 应为 true
```

> ⚠️ 在 Hermes 这类自带 XDG 环境的 shell 里手动跑 `magpie` 时，要清掉 XDG 变量才是操作系统服务的配置：
> ```bash
> env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_CACHE_HOME HOME=/root magpie plugin list
> ```

## 登录

```bash
magpie plugin login cherryai
```

- 在已登录 Cherry CN 账号的浏览器里打开命令打印的 `accounts.cherryai.com.cn` 授权链接（或直接运行 `magpie plugin login cherryai --no-open` 手动打开）。
- 授权后浏览器会跳回本机的 `http://127.0.0.1:<随机端口>/cloud-auth/callback?...`，**由插件自己监听并接收**，页面显示「授权完成」后 Magpie 自动完成登录，不需要复制任何链接。
- 也可在 Magpie 桌面/Web 界面：Providers → CherryAI (CN) → 登录 → 选「CherryAI CN account (browser)」，效果相同（magpie 打开授权链接、浏览器授权、自动回调）。

> 只有当浏览器不能访问这台机器的回环地址时（比如在另一台电脑上打开远程 Magpie 的 Web UI），才选第二种登录方式「CherryAI CN account (paste redirect URL)」：把跳转后的地址栏完整 URL（或 `handoff_code`）粘贴回来。

登录态保存在 `~/.config/magpie/plugin-auth.json` 的 `cherryai` 键（权限 600，含 Ed25519 设备私钥与 refresh token，**不要外传**）。

## 使用与验证

```bash
# 模型是否暴露
curl -s http://127.0.0.1:3425/v1/models | grep -o 'cherryai/[^"]*'

# 真实调用（模型 id 必须带 cherryai/ 前缀）
curl -s -X POST http://127.0.0.1:3425/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"cherryai/qwen3.8-flash","messages":[{"role":"user","content":"只回复OK"}],"max_tokens":1024}'

# 额度
magpie quota
magpie quota --json
curl -s http://127.0.0.1:3425/v1/magpie/quotas
```

`magpie quota` 输出示例：

```
cherryai · Cherry Plus · until Jan 18 · demo-user (…)  subscription  Plus 月度共享额度 1% (1.73 / 160 CNY) ↻31d2h Jan 18 23:59
```

### 额度字段说明

- 数据源：`GET /api/v1/account` → `quota_pools[].windows[]`（`limit_units` / `used_units` / `next_recovery_at` / `duration_seconds`）。
- 单位是 **1e-6 CNY**：Cherry Plus 池 `limit_units=160000000` 即 ¥160；各模型 `display_limit_units` 80M/30M/30M 对应官网标注的折算上限 ¥80/¥30/¥30。
- 插件上报 `amount`/`limit`（CNY）+ 百分比 `used`，`resetsAt` 取 `next_recovery_at`（缺省用 `period_end`），`models` 为池里的模型 id。
- `measurement_kind=requests` 的池按原始次数上报，`unit: "requests"`。
- Magpie 按自己的节奏重读额度（缓存 `~/.config/magpie/quotas.json`），改完插件几分钟内生效，**不用重启 magpie**；`magpie quota` 每次直读。
- 刚发过请求的瞬间，网关响应里的 `resetsAt` 可能短暂显示成「当前时间+60s」（Magpie 的 hold 估算，`holdsWhy: "low"`），稍后恢复，不是插件问题。

## 配置与文件位置

| 项目 | 路径 |
|---|---|
| 插件目录 | 本仓库（`magpie plugin add <路径>`） |
| 登录态 | `~/.config/magpie/plugin-auth.json` → `cherryai` |
| client secret | 优先自动从本机 Cherry Studio `app.asar` 读取（不落盘）；或 `~/.config/magpie-cherryai-auth/client-secret`（600）/ 环境变量 |
| 账号显示名 | 默认用云端脱敏手机号；`plugins.json` 该插件的 `options.accountLabel` 或环境变量 `CHERRYAI_ACCOUNT_NAME` 可改成本地别名（登录时写入） |
| 待完成的登录授权 | `~/.local/share/magpie-cherryai-auth/pending.json`（登录完成即删） |
| 额度缓存 | `~/.config/magpie/quotas.json` |

## 常见问题

| 现象 | 处理 |
|---|---|
| `client secret missing` | 本机找不到 Cherry Studio 且没有 secret 文件/环境变量；设 `CHERRYAI_CLIENT_SECRET`、`CHERRY_STUDIO_APP_ASAR` 或按「安装 第 1 步」放文件 |
| `CherryAI is not signed in` / 要求重新登录 | 登录态过期，重跑 `magpie plugin login cherryai` |
| `login state mismatch` / `authorization mismatch` | 贴的回调 URL 来自上一次登录；重新执行 login 用新链接 |
| 模型列表为空或只有兜底 4 个 | `/api/v1/account` 或 `/v1/models` 拉取失败（网络 / 登录态），检查后等下次刷新 |
| 免费模型 | `deepseek-v4.1-flash(free)` 是账号自带免费项，不计入 Plus 月度池 |
| 插件改了但 quota 里看不到新的额度信息 | 等 Magpie 下一次额度读取，或直接跑 `magpie quota` 直读验证 |

## 协议要点（Cherry Studio 2.2.8）

- 创建授权：`POST /api/v1/desktop/authorizations`（`state`、PKCE `code_challenge`、Ed25519 `device_public_key`、`machine_code`、`platform`、`client_version`、`callback_port`）。预登录请求带客户端 HMAC 头 `X-Client-ID` / `X-Timestamp` / `X-Signature`（client id `cherry-studio`）。
- 兑换：`POST /api/v1/desktop/authorizations/{id}/exchange`（`state`、`handoff_code`、`code_verifier`）→ access/refresh token + session/device/account id。
- 请求签名头：`Cherry-Device-ID`、`Cherry-Machine-Code`、`Cherry-Request-ID`、`Cherry-Timestamp`、`Cherry-Body-SHA256`、`Cherry-Signature-Version: 2`、`Cherry-Signature`（Ed25519 签 `cherry-device-signature-v2\nMETHOD\npath?query\ntimestamp\nrequest-id\nbody-sha256\nidempotency-key\nmachine-code`）；聊天请求另带 `Idempotency-Key`。
- 刷新：`POST /api/v1/product-sessions/refresh`（`{session_id, refresh_token}`，设备签名、不带 Bearer），token 每次轮换。
- `machine_code` = `base64url(HMAC-SHA256("cherry-studio:cloud-machine-code:v1", platform + "\0" + DMI product UUID（去横线）))`。
- 模型目录：`GET /v1/models?limit=1000&catalog=full`，收 `endpoint_type` 为 `openai-chat-completions` 或 `anthropic-messages`（兼容下划线）且账号有权益的模型；AMD 需激活（`activation_required=true`）的跳过；`capabilities` 决定 reasoning/function-call/image-recognition。

## 回滚 / 卸载

```bash
magpie plugin rm /opt/workSpace/magpie-cherryai-auth
```

需要的话再从 `~/.config/magpie/plugin-auth.json` 删掉 `cherryai` 键，以及 `~/.config/magpie-cherryai-auth/` 目录。

## 风险与免责

- 协议是逆向还原的私有接口，Cherry Studio 版本升级可能改坏（本仓库针对 2.2.8）。
- 用这种方式代替官方客户端，可能违反 Cherry Studio 的用户协议，存在账号被限制的风险；请自行评估。
- 已接 OpenAI 风格 chat completions 与 Anthropic Messages 端点；Images / 视频等其它端点未接。
- 额度 / 用量以 Cherry 云端返回为准，插件只做展示。
