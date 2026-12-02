import {
  buildEncryptedParams,
  decryptResponse,
  sha1Base64,
} from "./crypto.js";

export const TOKEN_KEY = "mi_fitness_token";
export const LOGIN_SESSION_KEY = "mi_fitness_login_session";

const XIAOMI_SERVICE_LOGIN_URL = "https://account.xiaomi.com/pass/serviceLogin";
const XIAOMI_QR_LOGIN_URL = "https://account.xiaomi.com/longPolling/loginUrl";
const STS_HEALTH_URL = "https://sts-hlth.io.mi.com/healthapp/sts";
const HEALTH_API_BASE = "https://hlth.io.mi.com";
const SERVICE_SID = "miothealth";

const PERSONAL_AGGREGATED_BY_TIME_PATH =
  "/app/v1/data/get_aggregated_fitness_data_by_time";
const DAILY_REPORT_TAG = "daily_report";
const MAX_AGG_PAGES = 5;

const API_USER_AGENT = "Android-12-3.53.1-vivo-V2284A";
const LOGIN_USER_AGENT =
  "Dalvik/2.1.0 (Linux; U; Android 12; V2284A Build/ab8c0d1.1) " +
  "APP/mi.health APPV/353001 MK/VjIyODRB " +
  "SDKV/5.3.0.release.68 CPN/com.mi.health PassportSDK/";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const CST_OFFSET_SECONDS = 8 * 60 * 60;

export class XiaomiError extends Error {}

export class XiaomiAuthError extends XiaomiError {
  constructor(message, { authExpired = true } = {}) {
    super(message);
    this.authExpired = authExpired;
  }
}

export class XiaomiApiError extends XiaomiError {
  constructor(message, { code = null, authExpired = false } = {}) {
    super(message);
    this.code = code;
    this.authExpired = authExpired;
  }
}

function requireKv(env) {
  if (!env?.MI_HEALTH_KV) {
    throw new XiaomiError("MI_HEALTH_KV 未绑定");
  }
  return env.MI_HEALTH_KV;
}

async function readTextLimited(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new XiaomiApiError("小米接口响应过大");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function parseMiResponse(text) {
  const body = text.startsWith("&&&START&&&")
    ? text.slice("&&&START&&&".length)
    : text;
  // Preserve 64-bit integer nonce precision before JSON.parse.
  const safeBody = body.replace(/"nonce"\s*:\s*(-?\d+)/g, '"nonce":"$1"');
  try {
    return JSON.parse(safeBody);
  } catch {
    throw new XiaomiApiError("小米登录响应不是有效 JSON");
  }
}

function parseEmbeddedValue(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.length === 0) return {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function randomDeviceId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return `an_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const combined = headers.get("set-cookie");
  return combined ? [combined] : [];
}

function extractCookies(headers) {
  const cookies = {};
  for (const header of getSetCookieValues(headers)) {
    const pattern = /(?:^|,\s*)([^=;,\s]+)=([^;,\s]*)/g;
    let match;
    while ((match = pattern.exec(header)) !== null) {
      const [, name, value] = match;
      if (!["path", "expires", "domain", "samesite", "max-age"].includes(name.toLowerCase())) {
        cookies[name] = value;
      }
    }
  }
  return cookies;
}

function cookieHeader(cookies) {
  return Object.entries(cookies)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function assertXiaomiUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new XiaomiApiError("小米登录返回了无效 URL");
  }
  const allowedHost =
    url.protocol === "https:" &&
    (url.hostname === "xiaomi.com" ||
      url.hostname.endsWith(".xiaomi.com") ||
      url.hostname === "mi.com" ||
      url.hostname.endsWith(".mi.com"));
  if (!allowedHost) throw new XiaomiApiError("小米登录返回了不受信任的 URL");
  return url;
}

function authFailure(code, message) {
  if ([401, 403, 70001, 70002, 70014].includes(code)) return true;
  return /auth|token|login|credential|expired|鉴权|认证|登录|过期|失效/i.test(message);
}

function apiMessage(result) {
  for (const key of ["message", "msg", "desc", "description"]) {
    if (typeof result?.[key] === "string" && result[key].trim()) {
      return result[key].trim();
    }
  }
  return "未知错误";
}

export async function loadToken(env) {
  const raw = await requireKv(env).get(TOKEN_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new XiaomiError("KV 中的登录凭证损坏，请重新扫码登录");
  }
}

async function saveToken(env, token) {
  await requireKv(env).put(TOKEN_KEY, JSON.stringify(token));
}

export async function markTokenExpired(env, reason) {
  const token = await loadToken(env);
  if (!token) return;
  await saveToken(env, {
    ...token,
    auth_state: "expired",
    last_checked_at: new Date().toISOString(),
    last_error: String(reason || "小米鉴权失败"),
  });
}

export async function getAuthStatus(env) {
  const token = await loadToken(env);
  if (!token) {
    return {
      token_present: false,
      status: "missing",
      user_id: null,
      updated_at: null,
      message: "尚未登录，请调用 health_login_start",
    };
  }

  const complete = Boolean(
    token.user_id && token.service_token && token.ssecurity,
  );
  return {
    token_present: true,
    status: complete ? token.auth_state || "valid" : "incomplete",
    user_id: token.user_id || null,
    updated_at: token.updated_at || null,
    last_checked_at: token.last_checked_at || null,
    message:
      token.auth_state === "expired"
        ? "凭证已过期，请重新扫码登录"
        : complete
          ? "凭证已就绪"
          : "凭证不完整，请重新扫码登录",
  };
}

async function refreshTokenWithPassToken(env, token, fetchImpl, now = Date.now()) {
  if (!token?.pass_token || !token?.user_id) {
    throw new XiaomiAuthError("凭证已过期且缺少 passToken，请重新扫码登录");
  }
  const deviceId = token.device_id || randomDeviceId();
  const baseCookies = {
    passToken: token.pass_token,
    deviceId,
    userId: String(token.user_id),
  };

  const loginUrl = new URL(XIAOMI_SERVICE_LOGIN_URL);
  loginUrl.searchParams.set("_json", "true");
  loginUrl.searchParams.set("sid", SERVICE_SID);

  const response = await fetchImpl(loginUrl, {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": LOGIN_USER_AGENT,
      Cookie: cookieHeader(baseCookies),
    },
  });
  const body = await readTextLimited(response);
  if (!response.ok) {
    throw new XiaomiAuthError(`passToken 自动续期失败（HTTP ${response.status}），请重新扫码登录`);
  }

  const data = parseMiResponse(body);
  if (!data.ssecurity || !data.location || data.nonce === undefined || data.nonce === null) {
    throw new XiaomiAuthError("passToken 已失效，请重新扫码登录");
  }

  const clientSign = encodeURIComponent(
    await sha1Base64(`nonce=${data.nonce}&${data.ssecurity}`),
  );
  const locationUrl = `${data.location}&clientSign=${clientSign}`;
  const cookies = {
    ...baseCookies,
    ...extractCookies(response.headers),
  };
  const extracted = await extractServiceToken(fetchImpl, locationUrl, cookies);
  const updatedAt = new Date(now).toISOString();
  const refreshed = {
    user_id: String(data.userId || token.user_id),
    c_user_id: data.cUserId || token.c_user_id || "",
    service_token: extracted.serviceToken,
    ssecurity: data.ssecurity,
    pass_token: data.passToken || token.pass_token,
    device_id: deviceId,
    auth_state: "valid",
    updated_at: updatedAt,
    last_checked_at: updatedAt,
    last_error: null,
  };

  await exchangeSts(fetchImpl, deviceId, extracted.cookies, now);
  await saveToken(env, refreshed);
  return refreshed;
}

async function requireActiveToken(env, fetchImpl = fetch) {
  const token = await loadToken(env);
  if (!token?.service_token || !token?.ssecurity) {
    if (token?.pass_token && token?.user_id) {
      return refreshTokenWithPassToken(env, token, fetchImpl);
    }
    throw new XiaomiAuthError("尚未登录，请先调用 health_login_start", {
      authExpired: false,
    });
  }
  if (token.auth_state === "expired") {
    if (token.pass_token && token.user_id) {
      return refreshTokenWithPassToken(env, token, fetchImpl);
    }
    throw new XiaomiAuthError("凭证已过期，请重新扫码登录");
  }
  return token;
}

async function withTokenAutoRefresh(env, fetchImpl, operation, now = Date.now()) {
  const token = await requireActiveToken(env, fetchImpl);
  try {
    return await operation(token);
  } catch (error) {
    if (!error?.authExpired || !token.pass_token || !token.user_id) {
      throw error;
    }
    const refreshed = await refreshTokenWithPassToken(env, token, fetchImpl, now);
    return operation(refreshed);
  }
}

async function encryptedRequest(fetchImpl, token, method, path, params) {
  const encrypted = await buildEncryptedParams(
    method,
    path,
    token.ssecurity,
    params,
  );
  const url = new URL(path, HEALTH_API_BASE);
  const headers = {
    "User-Agent": API_USER_AGENT,
    region_tag: "cn",
    handleparams: "true",
    Cookie: cookieHeader({
      cUserId: token.c_user_id,
      serviceToken: token.service_token,
    }),
  };
  const options = { method, headers };

  if (method === "GET") {
    for (const [name, value] of Object.entries(encrypted)) {
      url.searchParams.set(name, value);
    }
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    options.body = new URLSearchParams(encrypted).toString();
  }

  const response = await fetchImpl(url, options);
  const body = await readTextLimited(response);
  if (response.status === 401 || response.status === 403) {
    throw new XiaomiAuthError(`小米鉴权失败（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    throw new XiaomiApiError(`小米接口请求失败（HTTP ${response.status}）`);
  }

  let result;
  try {
    result = await decryptResponse(token.ssecurity, encrypted._nonce, body);
  } catch {
    throw new XiaomiApiError("小米接口响应解密失败");
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new XiaomiApiError("小米接口响应格式异常");
  }

  const code = Number(result.code ?? -1);
  if (code !== 0) {
    const message = apiMessage(result);
    throw new XiaomiApiError(
      `小米接口错误（code=${Number.isFinite(code) ? code : "unknown"}）：${message}`,
      {
        code: Number.isFinite(code) ? code : null,
        authExpired: authFailure(code, message),
      },
    );
  }
  return result;
}

function responseResult(response) {
  return response?.result && typeof response.result === "object"
    ? response.result
    : {};
}

function utcCalendarDate(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function localDate(timestamp, offsetSeconds = CST_OFFSET_SECONDS) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return new Date((timestamp + offsetSeconds) * 1000)
    .toISOString()
    .slice(0, 10);
}

function localIsoTime(timestamp, offsetSeconds = CST_OFFSET_SECONDS) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const iso = new Date((timestamp + offsetSeconds) * 1000)
    .toISOString()
    .slice(0, 19);
  const sign = offsetSeconds >= 0 ? "+" : "-";
  const abs = Math.abs(offsetSeconds);
  const hh = String(Math.floor(abs / 3600)).padStart(2, "0");
  const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
  return `${iso}${sign}${hh}:${mm}`;
}

function inferDailyReportOffset(hrItems = [], sleepItems = [], fallback = CST_OFFSET_SECONDS) {
  for (const item of hrItems) {
    const val = parseEmbeddedValue(item?.value);
    const latestHr = val?.latest_hr;
    if (
      Number.isFinite(Number(latestHr?.time)) &&
      Number.isFinite(Number(latestHr?.dbTime)) &&
      Number(latestHr.dbTime) > 0
    ) {
      return Number(latestHr.time) - Number(latestHr.dbTime);
    }
  }
  for (const item of sleepItems) {
    const val = parseEmbeddedValue(item?.value);
    const tzQuarters = Number(val?.segment_details?.[0]?.timezone);
    if (Number.isFinite(tzQuarters)) {
      return tzQuarters * 900;
    }
  }
  return fallback;
}

async function fetchDailyReport(
  fetchImpl,
  token,
  key,
  startMs,
  endMs,
  cutoffDate = null,
) {
  const items = [];
  const seenDates = new Set();
  let cursor = null;

  for (let page = 0; page < MAX_AGG_PAGES; page++) {
    const params = {
      tag: DAILY_REPORT_TAG,
      key,
      startTime: startMs,
      endTime: endMs,
      reverse: true,
    };
    if (cursor) params.cursor = cursor;

    const response = await encryptedRequest(
      fetchImpl,
      token,
      "POST",
      PERSONAL_AGGREGATED_BY_TIME_PATH,
      params,
    );
    const result = responseResult(response);
    const batch = Array.isArray(result.data_list) ? result.data_list : [];

    for (const item of batch) {
      const date = utcCalendarDate(Number(item?.time || 0));
      if (!date || seenDates.has(date)) continue;
      seenDates.add(date);
      items.push(item);
    }

    const nextCursor = result.next_key ? String(result.next_key) : null;
    if (!result.has_more || !nextCursor || batch.length === 0) break;

    if (cutoffDate) {
      const oldestBatchDate = utcCalendarDate(
        Number(batch[batch.length - 1]?.time || 0),
      );
      if (oldestBatchDate && oldestBatchDate < cutoffDate) break;
    }
    cursor = nextCursor;
  }

  return items;
}

function normalizeDailyStepsItem(item) {
  const date = utcCalendarDate(Number(item?.time || 0));
  if (!date) return null;
  const val = parseEmbeddedValue(item?.value);
  return {
    date,
    steps: Number(val?.steps || 0),
    distance: Number(val?.distance || 0),
    step_calories: Number(val?.calories || 0),
    source_sid_list: Array.isArray(item?.source_sid_list)
      ? item.source_sid_list
      : [],
    _update_time: Number(item?.update_time || 0),
  };
}

function normalizeDailyCaloriesItem(item) {
  const date = utcCalendarDate(Number(item?.time || 0));
  if (!date) return null;
  const val = parseEmbeddedValue(item?.value);
  return {
    date,
    calories: Number(val?.calories || 0),
    source_sid_list: Array.isArray(item?.source_sid_list)
      ? item.source_sid_list
      : [],
    _update_time: Number(item?.update_time || 0),
  };
}

function normalizeDailyHeartRateItem(item, fallbackOffset) {
  const date = utcCalendarDate(Number(item?.time || 0));
  if (!date) return null;
  const val = parseEmbeddedValue(item?.value);
  const latestHr = val?.latest_hr;
  const dbTime = Number(latestHr?.dbTime || 0);
  const itemOffset =
    Number.isFinite(Number(latestHr?.time)) && dbTime > 0
      ? Number(latestHr.time) - dbTime
      : fallbackOffset;

  return {
    date,
    min_bpm: val?.min_hr ?? null,
    max_bpm: val?.max_hr ?? null,
    avg_bpm: val?.avg_hr ?? null,
    resting_bpm: val?.avg_rhr ?? null,
    latest_bpm: latestHr?.bpm ?? null,
    latest_time: dbTime > 0 ? localIsoTime(dbTime, itemOffset) : null,
    zones: {
      warm_up_minutes: Number(val?.warm_up_hr_zone_duration || 0),
      fat_burning_minutes: Number(val?.fat_burning_hr_zone_duration || 0),
      aerobic_minutes: Number(val?.aerobic_hr_zone_duration || 0),
      anaerobic_minutes: Number(val?.anaerobic_hr_zone_duration || 0),
      extreme_minutes: Number(val?.extreme_hr_zone_duration || 0),
    },
    _update_time: Number(item?.update_time || 0),
  };
}

function normalizeDailySleepItem(item, fallbackOffset) {
  const date = utcCalendarDate(Number(item?.time || 0));
  if (!date) return null;
  const val = parseEmbeddedValue(item?.value);
  const rawSegments = Array.isArray(val?.segment_details)
    ? val.segment_details
    : [];
  const segments = rawSegments.map((seg) => {
    const segOffset = Number.isFinite(Number(seg?.timezone))
      ? Number(seg.timezone) * 900
      : fallbackOffset;
    const bedtime = Number(seg?.bedtime || 0);
    const wakeUp = Number(seg?.wake_up_time || 0);
    return {
      bedtime: localIsoTime(bedtime, segOffset),
      wake_up_time: localIsoTime(wakeUp, segOffset),
      duration_minutes: Number(seg?.duration || 0),
      deep_minutes: Number(seg?.sleep_deep_duration || 0),
      light_minutes: Number(seg?.sleep_light_duration || 0),
      rem_minutes: Number(seg?.sleep_rem_duration || 0),
      awake_minutes: Number(seg?.sleep_awake_duration || 0),
      awake_count: Number(seg?.awake_count || 0),
    };
  });

  return {
    date,
    total_duration_minutes: Number(val?.total_duration || 0),
    sleep_score: val?.sleep_score ?? null,
    deep_minutes: Number(val?.sleep_deep_duration || 0),
    light_minutes: Number(val?.sleep_light_duration || 0),
    rem_minutes: Number(val?.sleep_rem_duration || 0),
    awake_minutes: Number(val?.sleep_awake_duration || 0),
    avg_hr: val?.avg_hr || null,
    min_hr: val?.min_hr || null,
    max_hr: val?.max_hr || null,
    avg_spo2: val?.avg_spo2 || null,
    segments,
    _update_time: Number(item?.update_time || 0),
  };
}

function normalizeDailyStressItem(item) {
  const date = utcCalendarDate(Number(item?.time || 0));
  if (!date) return null;
  const val = parseEmbeddedValue(item?.value);
  return {
    date,
    avg_stress: val?.avg_stress ?? null,
    min_stress: val?.min_stress ?? null,
    max_stress: val?.max_stress ?? null,
    stress_scale: val?.stress_scale ?? null,
    _update_time: Number(item?.update_time || 0),
  };
}

function normalizeDailySpo2Item(item, fallbackOffset) {
  const date = utcCalendarDate(Number(item?.time || 0));
  if (!date) return null;
  const val = parseEmbeddedValue(item?.value);
  const latest = val?.latest_spo2;
  const dbTime = Number(latest?.dbTime || 0);
  const itemOffset =
    Number.isFinite(Number(latest?.time)) && dbTime > 0
      ? Number(latest.time) - dbTime
      : fallbackOffset;
  return {
    date,
    avg_spo2: val?.avg_spo2 ?? null,
    min_spo2: val?.min_spo2 ?? null,
    max_spo2: val?.max_spo2 ?? null,
    latest_spo2: latest?.spo2 ?? null,
    latest_time: dbTime > 0 ? localIsoTime(dbTime, itemOffset) : null,
    _update_time: Number(item?.update_time || 0),
  };
}

function stripInternalMeta(entry) {
  if (!entry) return null;
  const { _update_time, ...rest } = entry;
  return rest;
}

export async function getLatestHealth(
  env,
  fetchImpl = fetch,
  now = Date.now(),
) {
  const startMs = now - 2 * 86400 * 1000;
  const conservativeCutoff = localDate(
    Math.floor(now / 1000) - 2 * 86400,
    -12 * 3600,
  );
  const {
    userId,
    stepsItems,
    caloriesItems,
    hrItems,
    sleepItems,
    stressItems,
    spo2Items,
    standItems,
    intensityItems,
  } = await withTokenAutoRefresh(
    env,
    fetchImpl,
    async (token) => {
      const [
        stepsItems,
        caloriesItems,
        hrItems,
        sleepItems,
        stressItems,
        spo2Items,
        standItems,
        intensityItems,
      ] = await Promise.all([
        fetchDailyReport(fetchImpl, token, "steps", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "calories", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "heart_rate", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "sleep", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "stress", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "spo2", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "valid_stand", startMs, now, conservativeCutoff),
        fetchDailyReport(fetchImpl, token, "intensity", startMs, now, conservativeCutoff),
      ]);
      return {
        userId: token.user_id,
        stepsItems,
        caloriesItems,
        hrItems,
        sleepItems,
        stressItems,
        spo2Items,
        standItems,
        intensityItems,
      };
    },
    now,
  );

  const inferredOffset = inferDailyReportOffset(hrItems, sleepItems);
  const nowSec = Math.floor(now / 1000);
  const todayStr = localDate(nowSec, inferredOffset);
  const yesterdayStr = localDate(nowSec - 86400, inferredOffset);

  const stepsEntries = stepsItems.map(normalizeDailyStepsItem).filter(Boolean);
  const calEntries = caloriesItems.map(normalizeDailyCaloriesItem).filter(Boolean);
  const hrEntries = hrItems
    .map((it) => normalizeDailyHeartRateItem(it, inferredOffset))
    .filter(Boolean);
  const sleepEntries = sleepItems
    .map((it) => normalizeDailySleepItem(it, inferredOffset))
    .filter(Boolean);
  const stressEntries = stressItems.map(normalizeDailyStressItem).filter(Boolean);
  const spo2Entries = spo2Items
    .map((it) => normalizeDailySpo2Item(it, inferredOffset))
    .filter(Boolean);

  const pickTodayOrRecent = (list) =>
    list.find((d) => d.date === todayStr) ||
    list.find((d) => d.date >= yesterdayStr) ||
    null;

  const todaySteps = pickTodayOrRecent(stepsEntries);
  const todayCalories = pickTodayOrRecent(calEntries);
  const todayHeartRate = pickTodayOrRecent(hrEntries);
  const todayStress = pickTodayOrRecent(stressEntries);
  const recentSleep = pickTodayOrRecent(sleepEntries);
  const recentSpo2 = pickTodayOrRecent(spo2Entries);

  const standDay = standItems
    .map((it) => ({
      date: utcCalendarDate(Number(it?.time || 0)),
      count: Number(parseEmbeddedValue(it?.value)?.count || 0),
      _update_time: Number(it?.update_time || 0),
    }))
    .find((d) => d.date === (todaySteps?.date || todayStr));

  const intensityDay = intensityItems
    .map((it) => ({
      date: utcCalendarDate(Number(it?.time || 0)),
      duration_minutes: Number(parseEmbeddedValue(it?.value)?.duration || 0),
      _update_time: Number(it?.update_time || 0),
    }))
    .find((d) => d.date === (todaySteps?.date || todayStr));

  let maxUpdateTime = 0;
  for (const entry of [
    todaySteps,
    todayCalories,
    todayHeartRate,
    todayStress,
    recentSleep,
    recentSpo2,
    standDay,
    intensityDay,
  ]) {
    if (entry?._update_time > maxUpdateTime) maxUpdateTime = entry._update_time;
  }

  const data = {};
  if (todaySteps) data.today_steps = stripInternalMeta(todaySteps);
  if (todayCalories) data.today_calories = stripInternalMeta(todayCalories);
  if (todayHeartRate) data.today_heart_rate = stripInternalMeta(todayHeartRate);
  if (todayStress) data.today_stress = stripInternalMeta(todayStress);
  if (standDay) data.today_valid_stand = stripInternalMeta(standDay);
  if (intensityDay) data.today_intensity = stripInternalMeta(intensityDay);
  if (recentSleep) data.latest_sleep = stripInternalMeta(recentSleep);
  if (recentSpo2) data.latest_spo2 = stripInternalMeta(recentSpo2);

  return {
    user_id: userId,
    query_date: todayStr,
    last_cloud_update_time: maxUpdateTime
      ? localIsoTime(maxUpdateTime, inferredOffset)
      : null,
    data,
    message:
      Object.keys(data).length === 0
        ? "最近 48 小时暂无同步数据（设备可能未佩戴或尚未同步）"
        : undefined,
  };
}

export async function getHealthSeries(
  env,
  metric,
  days,
  fetchImpl = fetch,
  now = Date.now(),
) {
  const startMs = now - (days + 1) * 86400 * 1000;
  const nowSec = Math.floor(now / 1000);
  const conservativeCutoff = localDate(nowSec - (days + 1) * 86400, -12 * 3600);

  const { userId, items, calorieItems, hrItems, sleepItems } =
    await withTokenAutoRefresh(
      env,
      fetchImpl,
      async (token) => {
        if (metric === "steps") {
          const [items, calorieItems, hrItems] = await Promise.all([
            fetchDailyReport(fetchImpl, token, "steps", startMs, now, conservativeCutoff),
            fetchDailyReport(fetchImpl, token, "calories", startMs, now, conservativeCutoff),
            fetchDailyReport(fetchImpl, token, "heart_rate", startMs, now, conservativeCutoff),
          ]);
          return {
            userId: token.user_id,
            items,
            calorieItems,
            hrItems,
            sleepItems: [],
          };
        }
        if (metric === "heart_rate") {
          const items = await fetchDailyReport(
            fetchImpl,
            token,
            "heart_rate",
            startMs,
            now,
            conservativeCutoff,
          );
          return {
            userId: token.user_id,
            items,
            calorieItems: [],
            hrItems: items,
            sleepItems: [],
          };
        }
        if (metric === "sleep") {
          const items = await fetchDailyReport(
            fetchImpl,
            token,
            "sleep",
            startMs,
            now,
            conservativeCutoff,
          );
          return {
            userId: token.user_id,
            items,
            calorieItems: [],
            hrItems: [],
            sleepItems: items,
          };
        }
        throw new XiaomiApiError(`不支持的指标类型：${metric}`);
      },
      now,
    );

  const inferredOffset = inferDailyReportOffset(hrItems, sleepItems);
  const todayStr = localDate(nowSec, inferredOffset);
  const cutoffDate = localDate(nowSec - (days - 1) * 86400, inferredOffset);

  let data;
  if (metric === "steps") {
    const calMap = new Map(
      calorieItems
        .map(normalizeDailyCaloriesItem)
        .filter(Boolean)
        .map((c) => [c.date, c]),
    );
    data = items
      .map(normalizeDailyStepsItem)
      .filter(Boolean)
      .map((s) => {
        const clean = stripInternalMeta(s);
        const cal = calMap.get(clean.date);
        return {
          ...clean,
          calories: cal ? cal.calories : clean.step_calories,
        };
      });
  } else if (metric === "heart_rate") {
    data = items
      .map((it) => normalizeDailyHeartRateItem(it, inferredOffset))
      .filter(Boolean)
      .map(stripInternalMeta);
  } else {
    data = items
      .map((it) => normalizeDailySleepItem(it, inferredOffset))
      .filter(Boolean)
      .map(stripInternalMeta);
  }

  data = data
    .filter((entry) => entry.date >= cutoffDate && entry.date <= todayStr)
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    user_id: userId,
    metric,
    days,
    data,
    message:
      data.length === 0
        ? `最近 ${days} 天暂无数据（设备可能未佩戴或尚未同步）`
        : undefined,
  };
}

export async function startQrLogin(env, fetchImpl = fetch, now = Date.now()) {
  const deviceId = randomDeviceId();
  const url = new URL(XIAOMI_QR_LOGIN_URL);
  const params = {
    _qrsize: "480",
    qs: `%3Fsid%3D${SERVICE_SID}%26_json%3Dtrue`,
    callback: STS_HEALTH_URL,
    _hasLogo: "false",
    sid: SERVICE_SID,
    serviceParam: "",
    _locale: "zh_CN",
    _dc: String(now),
  };
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }

  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": LOGIN_USER_AGENT,
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `deviceId=${deviceId}`,
    },
  });
  const body = await readTextLimited(response);
  if (!response.ok) {
    throw new XiaomiApiError(`获取扫码登录地址失败（HTTP ${response.status}）`);
  }
  const data = parseMiResponse(body);
  if (!data.loginUrl || !data.lp) {
    throw new XiaomiApiError("获取扫码登录地址失败：响应缺少 loginUrl 或 lp");
  }
  assertXiaomiUrl(data.loginUrl);
  assertXiaomiUrl(data.lp);

  const timeoutSeconds = Math.max(
    1,
    Math.min(Number(data.timeout) || 300, 300),
  );
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + timeoutSeconds * 1000).toISOString();
  const session = {
    login_url: data.loginUrl,
    long_polling_url: data.lp,
    device_id: deviceId,
    cookies: {
      deviceId,
      ...extractCookies(response.headers),
    },
    created_at: createdAt,
    expires_at: expiresAt,
  };
  await requireKv(env).put(LOGIN_SESSION_KEY, JSON.stringify(session), {
    expirationTtl: Math.ceil(timeoutSeconds) + 60,
  });

  return {
    status: "pending",
    loginUrl: data.loginUrl,
    expires_at: expiresAt,
    message: "请将 loginUrl 渲染为二维码并用小米账号 App 扫描",
  };
}

async function loadLoginSession(env) {
  const raw = await requireKv(env).get(LOGIN_SESSION_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new XiaomiError("KV 中的扫码登录会话损坏，请重新发起登录");
  }
}

async function extractServiceToken(fetchImpl, location, cookies) {
  const url = assertXiaomiUrl(location);
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": LOGIN_USER_AGENT,
      Cookie: cookieHeader(cookies),
    },
  });
  await response.body?.cancel();
  const responseCookies = extractCookies(response.headers);
  const redirectLocation = response.headers.get("location");
  const candidateUrls = [url.toString(), redirectLocation].filter(Boolean);
  let serviceToken = responseCookies.serviceToken || cookies.serviceToken || "";
  for (const candidate of candidateUrls) {
    try {
      serviceToken ||= new URL(candidate, url).searchParams.get("serviceToken") || "";
    } catch {
      // Ignore malformed optional redirect locations.
    }
  }
  if (!serviceToken) {
    throw new XiaomiApiError("扫码成功，但未能取得 serviceToken");
  }
  return { serviceToken, cookies: { ...cookies, ...responseCookies } };
}

async function exchangeSts(fetchImpl, deviceId, cookies, now) {
  const url = new URL(STS_HEALTH_URL);
  const params = {
    d: deviceId,
    ticket: "0",
    pwd: "0",
    p_ts: String(now),
    fid: "0",
    p_lm: "2",
    p_ur: "CN",
  };
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": LOGIN_USER_AGENT,
        Cookie: cookieHeader(cookies),
      },
    });
    await response.body?.cancel();
  } catch {
    // The reference client treats STS exchange as best-effort.
  }
}

export async function pollQrLogin(env, fetchImpl = fetch, now = Date.now()) {
  const session = await loadLoginSession(env);
  if (!session) {
    return {
      status: "missing",
      message: "没有待处理的扫码登录，请先调用 health_login_start",
    };
  }
  if (Date.parse(session.expires_at) <= now) {
    await requireKv(env).delete(LOGIN_SESSION_KEY);
    return {
      status: "expired",
      message: "二维码已过期，请重新调用 health_login_start",
    };
  }

  const pollUrl = assertXiaomiUrl(session.long_polling_url);
  let response;
  try {
    response = await fetchImpl(pollUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": LOGIN_USER_AGENT,
        Cookie: cookieHeader(session.cookies || {}),
      },
      // 小米 lp 是长轮询会挂起数分钟，worker 侧 25 秒主动断开，
      // 把长等待变成客户端多次短轮询，避免边缘超时 529
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      return {
        status: "pending",
        message: "等待扫码确认中，请稍后再次调用 health_login_poll",
      };
    }
    throw error;
  }
  if (!response.ok) {
    return {
      status: "pending",
      message: "尚未确认扫码，请稍后再次调用 health_login_poll",
    };
  }
  const body = await readTextLimited(response);
  const data = parseMiResponse(body);
  if (!data.ssecurity || !data.userId || !data.location) {
    return {
      status: "pending",
      message: "尚未确认扫码，请稍后再次调用 health_login_poll",
    };
  }

  const cookies = {
    ...(session.cookies || {}),
    ...extractCookies(response.headers),
    deviceId: session.device_id,
    userId: String(data.userId),
    passToken: data.passToken || "",
  };
  const extracted = await extractServiceToken(
    fetchImpl,
    data.location,
    cookies,
  );
  const updatedAt = new Date(now).toISOString();
  const token = {
    user_id: String(data.userId),
    c_user_id: data.cUserId || "",
    service_token: extracted.serviceToken,
    ssecurity: data.ssecurity,
    pass_token: data.passToken || "",
    device_id: session.device_id,
    auth_state: "valid",
    updated_at: updatedAt,
    last_checked_at: null,
    last_error: null,
  };

  await exchangeSts(
    fetchImpl,
    session.device_id,
    extracted.cookies,
    now,
  );
  await saveToken(env, token);
  await requireKv(env).delete(LOGIN_SESSION_KEY);
  return {
    status: "success",
    user_id: token.user_id,
    updated_at: updatedAt,
    message: "扫码登录成功，凭证已写入 KV",
  };
}
