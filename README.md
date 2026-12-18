# magpie-cherryai-auth

让 [Magpie](https://usemagpie.ai) 直接使用 **Cherry Studio（CN）订阅账号** 的模型：登录、请求签名都在插件里完成，不需要开着 Cherry Studio 桌面端。

- provider id：`cherryai`（界面名 `CherryAI (CN)`）
- API：`https://cloud.cherryai.com.cn/v1`（OpenAI 兼容 chat completions）
- 模型：随账号权益从云端目录自动拉取（当前 Cherry Plus：`deepseek-v4.1-flash-1214`、`glm-5.3-flash`、`qwen3.8-flash`，外加免费模型 `deepseek-v4.1-flash(free)`）
- 额度：通过 Magpie 的 `auth.usage` 钩子上报，`magpie quota`、网关 `GET /v1/magpie/quotas` 和 Web/面板用量页都能看到月度共享额度（百分比、CNY 金额、重置时间）
- 登录态自动续期：access token 10 分钟，refresh token 过期前 2 分钟轮换；遇 401 自动刷新重试

> 逆向实现的非官方插件，与 Cherry Studio 官方无关。详见文末「风险与免责」。

## 前置要求

- Magpie（原生版或 Docker 版，`magpie plugin` 命令可用）
- 一个 Cherry Studio CN 账号（`accounts.cherryai.com.cn`）；有 Cherry Plus 订阅时额度显示才有意义
- 本机装有 Cherry Studio 2.2.8 桌面端（只用来提取一次 `client secret`，之后不需要运行它）

## 安装

### 1. 从本机 Cherry Studio 提取 client secret

插件的预登录请求要用 Cherry Studio 桌面端内嵌的 client secret（HMAC 签名用）。**它不随本仓库分发**，需要自己从本地安装包取一次：

```bash
mkdir -p ~/.config/magpie-cherryai-auth && chmod 700 ~/.config/magpie-cherryai-auth
python3 - <<'PY' > ~/.config/magpie-cherryai-auth/client-secret
import pathlib, re
data = pathlib.Path("/opt/Cherry Studio/resources/app.asar").read_bytes()
m = re.search(rb'SignatureClient\("cherry-studio",\s*"([0-9a-f]{64})"\)', data)
assert m, "client secret not found (Cherry Studio 版本不同?)"
print(m.group(1).decode())
PY
chmod 600 ~/.config/magpie-cherryai-auth/client-secret
```

（Linux 桌面端默认路径 `/opt/Cherry Studio`；macOS / Windows 换成对应的 `resources/app.asar`。）

也可以改用环境变量：`CHERRYAI_CLIENT_SECRET=<值>`，或 `CHERRYAI_CLIENT_SECRET_FILE=<文件路径>`。

> 查找顺序：`CHERRYAI_CLIENT_SECRET` → `CHERRYAI_CLIENT_SECRET_FILE` → `$XDG_CONFIG_HOME/magpie-cherryai-auth/client-secret` → `~/.config/magpie-cherryai-auth/client-secret`。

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

1. 在已登录 Cherry CN 账号的浏览器里打开命令打印的 `accounts.cherryai.com.cn` 授权链接。
2. 授权后浏览器会跳到 `http://127.0.0.1:29873/cloud-auth/callback?...`（服务器上打不开属正常）。
3. 把地址栏里的**完整 URL**（或仅 `handoff_code`）粘贴回来。

也可以在 Magpie Web 界面：Providers → CherryAI (CN) → 登录。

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
| client secret | `~/.config/magpie-cherryai-auth/client-secret`（600）或环境变量 |
| 待完成的登录授权 | `~/.local/share/magpie-cherryai-auth/pending.json`（登录完成即删） |
| 额度缓存 | `~/.config/magpie/quotas.json` |

## 常见问题

| 现象 | 处理 |
|---|---|
| `client secret missing` | 没放 client secret 或放错位置，按「安装 第 1 步」重新提取 |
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
- 模型目录：`GET /v1/models?limit=1000&catalog=full`，只暴露 `endpoint_type=openai-chat-completions` 且账号有权益的模型；AMD 需激活（`activation_required=true`）的跳过。

## 回滚 / 卸载

```bash
magpie plugin rm /opt/workSpace/magpie-cherryai-auth
```

需要的话再从 `~/.config/magpie/plugin-auth.json` 删掉 `cherryai` 键，以及 `~/.config/magpie-cherryai-auth/` 目录。

## 风险与免责

- 协议是逆向还原的私有接口，Cherry Studio 版本升级可能改坏（本仓库针对 2.2.8）。
- 用这种方式代替官方客户端，可能违反 Cherry Studio 的用户协议，存在账号被限制的风险；请自行评估。
- 只实现了 OpenAI 风格 chat completions；Images / Anthropic 端点未接。
- 额度 / 用量以 Cherry 云端返回为准，插件只做展示。
