import {
  getAuthStatus,
  getHealthSeries,
  getLatestHealth,
  markTokenExpired,
  pollQrLogin,
  startQrLogin,
} from "./xiaomi.js";

const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const daysSchema = {
  type: "object",
  properties: {
    days: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      default: 7,
      description: "查询天数，默认 7，最多 30。",
    },
  },
  additionalProperties: false,
};

export const TOOLS = [
  {
    name: "health_latest",
    description: "查询本人最近 48 小时的小米运动健康官方日报快照（步数、活动卡路里、心率、压力、有效站立、中高强度活动、睡眠、血氧）；与手环和 App 统计口径一致。",
    inputSchema: emptySchema,
  },
  {
    name: "health_sleep",
    description: "查询本人的每日睡眠记录序列（总时长、深浅睡、REM、睡眠评分与分段明细）。",
    inputSchema: daysSchema,
  },
  {
    name: "health_heart",
    description: "查询本人的每日心率日报序列（最低/最高/平均/静息/最新心率及心率区间时长）。",
    inputSchema: daysSchema,
  },
  {
    name: "health_steps",
    description: "查询本人的每日步数与活动卡路里日报序列（与手环和 App 显示的多端融合结果一致）。",
    inputSchema: daysSchema,
  },
  {
    name: "health_auth_status",
    description: "查看小米凭证是否存在、用户 ID、状态和最后更新时间；不会返回凭证本体。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_start",
    description: "发起小米账号扫码登录，返回供调用方自行渲染二维码的 loginUrl。",
    inputSchema: emptySchema,
  },
  {
    name: "health_login_poll",
    description: "轮询扫码结果；成功后将新凭证写入 Cloudflare KV。",
    inputSchema: emptySchema,
  },
];

function parseDays(args) {
  if (args.days === undefined) return 7;
  if (!Number.isInteger(args.days) || args.days < 1 || args.days > 30) {
    throw new Error("days 必须是 1 到 30 的整数");
  }
  return args.days;
}

async function withAuthTracking(env, operation) {
  try {
    return await operation();
  } catch (error) {
    if (error?.authExpired) {
      await markTokenExpired(env, error.message);
      throw new Error(`小米凭证已过期，请重新扫码登录：${error.message}`);
    }
    throw error;
  }
}

export async function callTool(
  name,
  args,
  env,
  fetchImpl = fetch,
) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("arguments 必须是 JSON 对象");
  }

  switch (name) {
    case "health_latest":
      return withAuthTracking(env, () => getLatestHealth(env, fetchImpl));
    case "health_sleep":
      return withAuthTracking(env, () =>
        getHealthSeries(env, "sleep", parseDays(args), fetchImpl),
      );
    case "health_heart":
      return withAuthTracking(env, () =>
        getHealthSeries(env, "heart_rate", parseDays(args), fetchImpl),
      );
    case "health_steps":
      return withAuthTracking(env, () =>
        getHealthSeries(env, "steps", parseDays(args), fetchImpl),
      );
    case "health_auth_status":
      return getAuthStatus(env);
    case "health_login_start":
      return startQrLogin(env, fetchImpl);
    case "health_login_poll":
      return pollQrLogin(env, fetchImpl);
    default:
      throw new Error(`未知工具：${name}`);
  }
}
