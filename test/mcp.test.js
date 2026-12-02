import assert from "node:assert/strict";
import test from "node:test";

import {
  computeSignedNonce,
  decryptData,
  encryptData,
} from "../src/crypto.js";
import { createWorker } from "../src/index.js";
import {
  LOGIN_SESSION_KEY,
  TOKEN_KEY,
} from "../src/xiaomi.js";

const AUTH_TOKEN = "test-mcp-bearer";
const SSECURITY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

class MemoryKv {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }

  async get(key) {
    return this.values.get(key) ?? null;
  }

  async put(key, value) {
    this.values.set(key, value);
  }

  async delete(key) {
    this.values.delete(key);
  }
}

function tokenRecord(overrides = {}) {
  return {
    user_id: "account-user",
    c_user_id: "c-user-secret",
    service_token: "service-token-secret",
    ssecurity: SSECURITY,
    pass_token: "pass-token-secret",
    device_id: "an_test",
    auth_state: "valid",
    updated_at: "2026-08-24T08:00:00.000Z",
    last_checked_at: null,
    last_error: null,
    ...overrides,
  };
}

function envWithKv(kv = new MemoryKv()) {
  return { AUTH_TOKEN, MI_HEALTH_KV: kv };
}

function mcpRequest(body, bearer = AUTH_TOKEN) {
  const headers = { "Content-Type": "application/json" };
  if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
  return new Request("https://worker.example/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function callMcp(worker, env, body, bearer = AUTH_TOKEN) {
  const response = await worker.fetch(mcpRequest(body, bearer), env);
  const json = response.status === 202 ? null : await response.json();
  return { response, json };
}

function encryptedApiMock(routes) {
  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });
    const route = routes[url.pathname];
    if (!route) throw new Error(`unexpected network request: ${url}`);
    const form =
      options.method === "POST"
        ? new URLSearchParams(options.body)
        : url.searchParams;
    const nonce = form.get("_nonce");
    assert.ok(nonce, "encrypted Xiaomi request includes _nonce");
    const signedNonce = await computeSignedNonce(SSECURITY, nonce);
    const encData = form.get("data");
    const decryptedParams = encData
      ? JSON.parse(await decryptData(signedNonce, encData))
      : {};
    const payload =
      typeof route === "function"
        ? await route(url, options, decryptedParams)
        : route;
    if (payload instanceof Response) return payload;
    const ciphertext = await encryptData(
      signedNonce,
      JSON.stringify(payload),
    );
    return new Response(ciphertext, { status: 200 });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test("MCP endpoint rejects missing and invalid Bearer tokens", async () => {
  const worker = createWorker({ fetchImpl: async () => assert.fail("no network") });
  const env = envWithKv();

  const missing = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, null), env);
  assert.equal(missing.status, 401);

  const invalid = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, "wrong"), env);
  assert.equal(invalid.status, 401);
});

test("initialize, tools/list, and initialized notification follow JSON-RPC", async () => {
  const worker = createWorker({ fetchImpl: async () => assert.fail("no network") });
  const env = envWithKv();

  const initialized = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(initialized.response.status, 200);
  assert.equal(initialized.json.result.serverInfo.name, "mi-health-mcp");
  assert.deepEqual(initialized.json.result.capabilities, {
    tools: { listChanged: false },
  });

  const listed = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.deepEqual(
    listed.json.result.tools.map((tool) => tool.name),
    [
      "health_latest",
      "health_sleep",
      "health_heart",
      "health_steps",
      "health_auth_status",
      "health_login_start",
      "health_login_poll",
    ],
  );

  const notification = await callMcp(worker, env, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.response.status, 202);
  assert.equal(notification.json, null);
});

test("health_auth_status reports metadata without exposing credentials", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const worker = createWorker({ fetchImpl: async () => assert.fail("no network") });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "health_auth_status", arguments: {} },
  });

  const status = JSON.parse(result.json.result.content[0].text);
  assert.deepEqual(status, {
    token_present: true,
    status: "valid",
    user_id: "account-user",
    updated_at: "2026-08-24T08:00:00.000Z",
    last_checked_at: null,
    message: "凭证已就绪",
  });
  assert.doesNotMatch(JSON.stringify(result.json), /service-token-secret|pass-token-secret|c-user-secret/);
});

test("health_latest fetches personal daily_report snapshot accurately", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const nowMs = Date.now();
  const shifted = new Date(nowMs + 46800 * 1000);
  const todayUtcMidSec = Math.floor(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / 1000,
  );
  const fetchImpl = encryptedApiMock({
    "/app/v1/data/get_aggregated_fitness_data_by_time": (_url, _opts, params) => {
      if (params.key === "steps") {
        return {
          code: 0,
          result: {
            has_more: false,
            data_list: [
              {
                sid: "default",
                tag: "daily_report",
                key: "steps",
                time: todayUtcMidSec,
                update_time: Math.floor(nowMs / 1000),
                source_sid_list: ["hlth.gen_phone", "873011290"],
                value: JSON.stringify({ steps: 5908, distance: 2227, calories: 317 }),
              },
            ],
          },
        };
      }
      if (params.key === "calories") {
        return {
          code: 0,
          result: {
            has_more: false,
            data_list: [
              {
                sid: "default",
                tag: "daily_report",
                key: "calories",
                time: todayUtcMidSec,
                update_time: Math.floor(nowMs / 1000),
                source_sid_list: ["873011290", "hlth.gen_phone"],
                value: JSON.stringify({ calories: 579 }),
              },
            ],
          },
        };
      }
      if (params.key === "heart_rate") {
        const dbTime = Math.floor(nowMs / 1000) - 120;
        return {
          code: 0,
          result: {
            has_more: false,
            data_list: [
              {
                sid: "default",
                tag: "daily_report",
                key: "heart_rate",
                time: todayUtcMidSec,
                update_time: Math.floor(nowMs / 1000),
                value: JSON.stringify({
                  avg_hr: 80,
                  avg_rhr: 56,
                  min_hr: 56,
                  max_hr: 122,
                  latest_hr: { bpm: 74, time: dbTime + 46800, dbTime },
                }),
              },
            ],
          },
        };
      }
      return { code: 0, result: { has_more: false, data_list: [] } };
    },
  });
  const worker = createWorker({ fetchImpl });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "health_latest", arguments: {} },
  });
  const value = JSON.parse(result.json.result.content[0].text);

  assert.equal(value.user_id, "account-user");
  assert.equal(value.data.today_steps.steps, 5908);
  assert.equal(value.data.today_steps.step_calories, 317);
  assert.equal(value.data.today_calories.calories, 579);
  assert.equal(value.data.today_heart_rate.latest_bpm, 74);
  assert.equal(value.data.today_heart_rate.resting_bpm, 56);
  assert.equal("latest_sleep" in value.data, false);
  assert.equal(fetchImpl.calls.length, 8);
  assert.doesNotMatch(JSON.stringify(result.json), /service-token-secret/);
});

test("daily series defaults to seven days, merges calories, and rejects over 30", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const nowMs = Date.now();
  const shifted = new Date(nowMs + 28800 * 1000);
  const todayUtcMidSec = Math.floor(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / 1000,
  );
  const fetchImpl = encryptedApiMock({
    "/app/v1/data/get_aggregated_fitness_data_by_time": (_url, _opts, params) => {
      if (params.key === "steps") {
        return {
          code: 0,
          result: {
            has_more: false,
            data_list: [
              {
                sid: "default",
                tag: "daily_report",
                key: "steps",
                time: todayUtcMidSec,
                value: JSON.stringify({ steps: 7004, distance: 2781, calories: 320 }),
              },
            ],
          },
        };
      }
      if (params.key === "calories") {
        return {
          code: 0,
          result: {
            has_more: false,
            data_list: [
              {
                sid: "default",
                tag: "daily_report",
                key: "calories",
                time: todayUtcMidSec,
                value: JSON.stringify({ calories: 536 }),
              },
            ],
          },
        };
      }
      if (params.key === "heart_rate") {
        const dbTime = Math.floor(nowMs / 1000) - 60;
        return {
          code: 0,
          result: {
            has_more: false,
            data_list: [
              {
                sid: "default",
                tag: "daily_report",
                key: "heart_rate",
                time: todayUtcMidSec,
                value: JSON.stringify({
                  min_hr: 60,
                  max_hr: 110,
                  avg_hr: 82,
                  avg_rhr: 58,
                  latest_hr: { bpm: 80, time: dbTime + 28800, dbTime },
                }),
              },
            ],
          },
        };
      }
      return { code: 0, result: { has_more: false, data_list: [] } };
    },
  });
  const worker = createWorker({ fetchImpl });

  const sleepEmpty = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "health_sleep", arguments: {} },
  });
  const sleepValue = JSON.parse(sleepEmpty.json.result.content[0].text);
  assert.equal(sleepValue.days, 7);
  assert.deepEqual(sleepValue.data, []);
  assert.match(sleepValue.message, /暂无数据/);

  const stepsRes = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 55,
    method: "tools/call",
    params: { name: "health_steps", arguments: { days: 3 } },
  });
  const stepsValue = JSON.parse(stepsRes.json.result.content[0].text);
  assert.equal(stepsValue.data.length, 1);
  assert.equal(stepsValue.data[0].steps, 7004);
  assert.equal(stepsValue.data[0].calories, 536);

  const hrRes = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "health_heart", arguments: { days: 3 } },
  });
  const hrValue = JSON.parse(hrRes.json.result.content[0].text);
  assert.equal(hrValue.data.length, 1);
  assert.equal(hrValue.data[0].min_bpm, 60);
  assert.equal(hrValue.data[0].max_bpm, 110);
  assert.equal(hrValue.data[0].avg_bpm, 82);
  assert.equal(hrValue.data[0].resting_bpm, 58);
  assert.equal(hrValue.data[0].latest_bpm, 80);

  const invalid = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "health_steps", arguments: { days: 31 } },
  });
  assert.equal(invalid.json.result.isError, true);
  assert.match(invalid.json.result.content[0].text, /1 到 30/);
});

test("a Xiaomi 401 without passToken marks the stored credential expired", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord({ pass_token: "" })),
  });
  const fetchImpl = async () => new Response("unauthorized", { status: 401 });
  const worker = createWorker({ fetchImpl });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "health_latest", arguments: {} },
  });

  const stored = JSON.parse(await kv.get(TOKEN_KEY));
  assert.equal(stored.auth_state, "expired");
  assert.equal(result.json.result.isError, true);
  assert.match(result.json.result.content[0].text, /重新扫码登录/);
});

test("expired token auto-refreshes via passToken with exact 64-bit nonce", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord({ auth_state: "expired" })),
  });
  let sawClientSign = "";
  const nowSec = Math.floor(Date.now() / 1000);
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/pass/serviceLogin") {
      return new Response(
        `&&&START&&&{"ssecurity":"${SSECURITY}","userId":"account-user","cUserId":"refreshed-c-user","passToken":"refreshed-pass-token","nonce":16109412552620032,"location":"https://sts-hlth.io.mi.com/healthapp/sts?ticket=1"}`,
        { status: 200 },
      );
    }
    if (url.pathname === "/healthapp/sts") {
      if (url.searchParams.has("clientSign")) {
        sawClientSign = url.searchParams.get("clientSign") || "";
        return new Response("ok", {
          status: 200,
          headers: { "Set-Cookie": "serviceToken=refreshed-service-token; Path=/" },
        });
      }
      return new Response("ok", { status: 200 });
    }
    if (url.pathname === "/app/v1/data/get_aggregated_fitness_data_by_time") {
      const form = new URLSearchParams(options.body);
      const nonce = form.get("_nonce");
      const signedNonce = await computeSignedNonce(SSECURITY, nonce);
      const data = JSON.parse(await decryptData(signedNonce, form.get("data")));
      const shifted = new Date(Date.now() + 46800 * 1000);
      const todayUtcMidSec = Math.floor(
        Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / 1000,
      );
      const payload =
        data.key === "heart_rate"
          ? {
              code: 0,
              result: {
                has_more: false,
                data_list: [
                  {
                    sid: "default",
                    tag: "daily_report",
                    key: "heart_rate",
                    time: todayUtcMidSec,
                    value: JSON.stringify({
                      min_hr: 60,
                      max_hr: 100,
                      avg_hr: 75,
                      avg_rhr: 58,
                      latest_hr: { bpm: 78, time: nowSec - 60 + 46800, dbTime: nowSec - 60 },
                    }),
                  },
                ],
              },
            }
          : { code: 0, result: { has_more: false, data_list: [] } };
      return new Response(await encryptData(signedNonce, JSON.stringify(payload)), {
        status: 200,
      });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  const worker = createWorker({ fetchImpl });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 88,
    method: "tools/call",
    params: { name: "health_heart", arguments: { days: 1 } },
  });

  const value = JSON.parse(result.json.result.content[0].text);
  assert.equal(value.data.length, 1);
  assert.equal(value.data[0].latest_bpm, 78);
  assert.ok(sawClientSign.length > 0);

  const stored = JSON.parse(await kv.get(TOKEN_KEY));
  assert.equal(stored.auth_state, "valid");
  assert.equal(stored.service_token, "refreshed-service-token");
  assert.equal(stored.pass_token, "refreshed-pass-token");
});

test("QR start and poll store refreshed credentials without returning them", async () => {
  const kv = new MemoryKv();
  const calls = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    calls.push(url.toString());

    if (url.pathname === "/longPolling/loginUrl") {
      return new Response(
        `&&&START&&&${JSON.stringify({
          qr: "https://account.xiaomi.com/qr-image",
          loginUrl: "https://account.xiaomi.com/qr-login",
          lp: "https://account.xiaomi.com/long-poll-result",
          timeout: 300,
        })}`,
        {
          status: 200,
          headers: { "Set-Cookie": "sdkVersion=accountsdk-1; Path=/" },
        },
      );
    }
    if (url.pathname === "/long-poll-result") {
      return new Response(
        `&&&START&&&${JSON.stringify({
          ssecurity: SSECURITY,
          userId: "new-user",
          cUserId: "new-c-user-secret",
          passToken: "new-pass-secret",
          location: "https://sts.api.io.mi.com/login-complete?sid=miothealth",
        })}`,
        { status: 200 },
      );
    }
    if (url.pathname === "/login-complete") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "https://sts.api.io.mi.com/done",
          "Set-Cookie": "serviceToken=new-service-secret; Path=/; HttpOnly",
        },
      });
    }
    if (url.pathname === "/healthapp/sts") {
      return new Response("ok", { status: 200 });
    }
    throw new Error(`unexpected network request: ${url}`);
  };
  const worker = createWorker({ fetchImpl });
  const env = envWithKv(kv);

  const started = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "health_login_start", arguments: {} },
  });
  const startValue = JSON.parse(started.json.result.content[0].text);
  assert.equal(startValue.status, "pending");
  assert.equal(startValue.loginUrl, "https://account.xiaomi.com/qr-login");
  assert.ok(await kv.get(LOGIN_SESSION_KEY));

  const polled = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "health_login_poll", arguments: {} },
  });
  const pollValue = JSON.parse(polled.json.result.content[0].text);
  assert.equal(pollValue.status, "success");
  assert.equal(pollValue.user_id, "new-user");
  assert.equal(await kv.get(LOGIN_SESSION_KEY), null);

  const stored = JSON.parse(await kv.get(TOKEN_KEY));
  assert.equal(stored.service_token, "new-service-secret");
  assert.equal(stored.pass_token, "new-pass-secret");
  assert.equal(stored.auth_state, "valid");
  assert.doesNotMatch(
    JSON.stringify({ started: started.json, polled: polled.json }),
    /new-service-secret|new-pass-secret|new-c-user-secret/,
  );
  assert.equal(calls.some((url) => url.includes("/healthapp/sts")), true);
});
