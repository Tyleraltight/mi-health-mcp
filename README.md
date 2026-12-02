# mi-health-mcp

## 项目简介

基于 [wusaki0723/mi-health-mcp](https://github.com/wusaki0723/mi-health-mcp) 改造的个人小米运动健康（Mi Fitness，中国大陆区）MCP 服务端，运行在 Cloudflare Workers + Cloudflare KV 上，零运行时依赖，免费额度即可长期运行。

相比原版（仅支持亲友接口 `/app/v1/relatives/...`），本仓库做了以下关键改造：

1. **直接查询个人数据（不再依赖亲友列表）**：切换为小米运动健康个人聚合日报接口 `POST /app/v1/data/get_aggregated_fitness_data_by_time`（`tag: "daily_report"`），与小米手环及小米运动健康 App 首页展示的步数、活动卡路里、心率、压力、有效站立、中高强度活动、睡眠和血氧口径完全一致。
2. **`passToken` 自动续期与 64 位 `nonce` 精度修复**：当短期 `serviceToken` 过期或返回 401/403 时，Worker 自动使用 KV 中保存的 `pass_token` 调用 `serviceLogin` 静默续期并重试；修复了 JavaScript `JSON.parse` 解析小米 64 位整数 `nonce` 精度丢失导致 `clientSign` 验签失败的问题。
3. **本机同区登录助手**：提供 `scripts/local_qr_login.py`，在本机同 IP 挂起 `longPolling` 长连接等待确认后直接写入线上 Cloudflare KV，避开边缘节点跨国风控与无长连接监听导致的“二维码已过期”。
4. **本地时区自适应与分页早停**：从心率 `latest_hr.time - latest_hr.dbTime` 及睡眠段 `timezone` 自动推断设备本地时区偏移；日报查询使用 `reverse: true` 配合 `cutoffDate` 早停，避免全量翻页触发 Worker 超时。

## 致谢与上游项目

- 原版 MCP Worker 架构与加解密实现：[wusaki0723/mi-health-mcp](https://github.com/wusaki0723/mi-health-mcp)
- 认证与协议逆向参考：[Misty02600/mi-fitness-python](https://github.com/Misty02600/mi-fitness-python)
- 个人聚合日报接口 `get_aggregated_fitness_data_by_time` 参考：[Aaron-gx/mihealth-api](https://github.com/Aaron-gx/mihealth-api)

## 暴露的 MCP 工具

- `health_auth_status`：查看当前凭证是否存在、状态、用户 ID 与更新时间（不返回凭证明文）。
- `health_latest`：查询最近 48 小时的官方日报快照（`today_steps`、`today_calories`、`today_heart_rate`、`today_stress`、`today_valid_stand`、`today_intensity`、`latest_sleep`、`latest_spo2` 及 `last_cloud_update_time`）。
- `health_steps`：查询近 `days`（1–30，默认 7）每日步数、距离、步行热量与总活动卡路里日报序列。
- `health_heart`：查询近 `days`（1–30，默认 7）每日心率日报序列（最低、最高、平均、静息、最新心率及心率区间时长）。
- `health_sleep`：查询近 `days`（1–30，默认 7）每日睡眠日报序列（总时长、评分、深浅睡、REM、清醒时长与分段明细）。
- `health_login_start` / `health_login_poll`：发起与轮询小米账号登录。

## 部署步骤

前置条件：Node.js 20+ 与 Cloudflare 账号。

```bash
git clone https://github.com/Tyleraltight/mi-health-mcp.git
cd mi-health-mcp
npm install
npx wrangler login
npx wrangler kv namespace create MI_HEALTH_KV
```

将输出的 KV Namespace ID 填入 `wrangler.toml`（或复制到已忽略的 `wrangler.local.toml` 中），然后设置鉴权密钥并部署：

```bash
npx wrangler secret put AUTH_TOKEN
npx wrangler deploy
# 若使用 wrangler.local.toml：
npm run deploy:local
```

`AUTH_TOKEN` 请使用高强度随机字符串，切勿写入源码或提交到 Git。

## 登录授权（推荐本机脚本）

由于小米账号登录对长轮询与登录地 IP 敏感，推荐在本地运行辅助脚本（需 `uv` 或 Python + `httpx`）：

```bash
uv run --with httpx python scripts/local_qr_login.py
```

脚本会打印一次性登录 URL 并在后台持续监听 `lp` 长轮询结果。直接在本地浏览器打开该 URL 并确认登录后，脚本会自动提取 `serviceToken`、`ssecurity` 与 `passToken` 并写入远程 `MI_HEALTH_KV`。

## 客户端接入

适用于所有支持 Streamable HTTP（HTTP POST）的客户端（如 Antigravity、Magpie MCP Router、Meta Muse、RikkaHub、Cursor 等）：

- **Endpoint URL**：`https://<你的Worker域名>/mcp`
- **HTTP Header**：`Authorization: Bearer <你的 AUTH_TOKEN>`

在 Antigravity（或 Magpie Hub）中配置示例：

```json
"mi-health": {
  "serverUrl": "https://<你的Worker域名>/mcp",
  "headers": {
    "Authorization": "Bearer <你的 AUTH_TOKEN>"
  }
}
```

对于 Meta Muse 等服务器端直连远程 MCP 的客户端，无需为 Worker 额外配置 CORS，直接提供 `/mcp` 地址并通过安全表单传入 Bearer Token 即可复用同一份 KV 凭证。

## 实测踩坑与经验记录

1. **为什么不用 `get_fitness_data_by_time` 自己算步数和卡路里**
   - 小米云端原始明细接口会同时存在手环硬件 `sid`（纯数字）和手机计步 `sid`（`hlth.gen_*`），自己累加容易翻倍；且 `steps` 记录里的 `calories` 仅含步行消耗，远低于 App 首页展示的活动总卡路里（`calories` 键）。
   - 小米运动健康 App 首页和手环同步使用的是服务器端融合日报接口 `POST /app/v1/data/get_aggregated_fitness_data_by_time`（`tag: "daily_report"`）。改用该接口后，实测步数与卡路里均与手环和 App 100% 对齐。
   - 注意 `daily_report` 每条记录的 `time` 是对应本地日历日期的 UTC 零点时间戳（`time % 86400 == 0`），直接格式化为 `YYYY-MM-DD` 即可，不要再重复叠加时区偏移；而 `latest_hr.dbTime` 才是真实 UTC 秒级时间戳（`latest_hr.time - latest_hr.dbTime` 恰好等于设备本地时区偏移）。

2. **为什么小米运动健康 App 扫码提示 `The QR isn't supported`**
   - 小米运动健康 App 内的扫一扫仅用于绑定手表、手环等硬件设备，不支持扫描账号登录二维码。请使用浏览器直接打开 `loginUrl`，或使用米家 App / 小米手机「设置 > 小米账号 > 扫一扫」。
   - 手机系统相机扫码常会后台预加载一次链接，导致一次性登录态被提前消费；电脑浏览器直接访问最稳妥。

3. **为什么从云端 Worker 发起登录常提示“异地美国”或“二维码已过期”**
   - Cloudflare Workers 出口节点位于海外，容易触发跨国异地登录提示；且小米 `longPolling` 机制要求后台持续挂起 `lp` 长连接，若未持续监听即点击确认，页面会报错过期。
   - 使用本仓库 `scripts/local_qr_login.py` 在本地同 IP 挂起长连接并直写 KV 可一次解决；同时注意不要使用 `httpx` 默认 cookie jar 跨域名自动累积同名 `cUserId`，需手动合并 Cookie。

4. **为什么自动续期在 JS 里会报 `x-xiaomi-status-code: 400`**
   - `https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=miothealth` 返回的 `nonce` 是 64 位大整数，超出 JavaScript `Number.MAX_SAFE_INTEGER`（`2^53 - 1`）。直接 `JSON.parse` 会丢失末几位精度，导致 `SHA1("nonce=" + nonce + "&" + ssecurity)` 算出的 `clientSign` 校验失败。解析响应前需用正则将 `"nonce":(-?\d+)` 转为字符串后再 `JSON.parse`。

5. **为什么 `daily_report` 分页会拖慢甚至超时**
   - `get_aggregated_fitness_data_by_time` 默认带 `reverse: true` 会按倒序翻完所有历史分页。必须传入 `cutoffDate` 在覆盖目标天数后立刻停止翻页，单次查询即可在数秒内返回。

## 开发与测试

```bash
npm test
```

## 使用边界

仅供登录你自己的小米账号并查询本人已授权的健康数据，请勿用于侵犯他人隐私或违反小米用户协议的用途。

## 许可证

本项目遵循 [GNU General Public License v3.0](LICENSE)（GPL-3.0）。
