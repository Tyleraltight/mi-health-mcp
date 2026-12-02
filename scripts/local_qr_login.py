"""Local Xiaomi account login helper that listens on the long-polling channel
and writes the resulting credentials directly to Cloudflare KV via Wrangler.

Usage:
    uv run --with httpx python scripts/local_qr_login.py
"""

from __future__ import annotations

import json
import secrets
import shutil
import subprocess
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlparse

import httpx

REPO_DIR = Path(__file__).resolve().parent.parent
XIAOMI_QR_LOGIN_URL = "https://account.xiaomi.com/longPolling/loginUrl"
STS_HEALTH_URL = "https://sts-hlth.io.mi.com/healthapp/sts"
SERVICE_SID = "miothealth"
LOGIN_USER_AGENT = (
    "Dalvik/2.1.0 (Linux; U; Android 12; V2284A Build/ab8c0d1.1) "
    "APP/mi.health APPV/353001 MK/VjIyODRB "
    "SDKV/5.3.0.release.68 CPN/com.mi.health PassportSDK/"
)


def parse_mi(text: str) -> dict:
    body = text[len("&&&START&&&") :] if text.startswith("&&&START&&&") else text
    return json.loads(body)


def merge_cookies(resp: httpx.Response, cookies: dict[str, str]) -> None:
    # Merge manually instead of letting httpx jar accumulate duplicate cross-domain cUserId cookies.
    for cookie in resp.cookies.jar:
        if cookie.name and cookie.value is not None:
            cookies[cookie.name] = cookie.value


def cookie_header(cookies: dict[str, str]) -> str:
    return "; ".join(f"{k}={v}" for k, v in cookies.items() if v)


def resolve_wrangler_config() -> str:
    local_cfg = REPO_DIR / "wrangler.local.toml"
    return local_cfg.name if local_cfg.exists() else "wrangler.toml"


def main() -> None:
    npx_bin = shutil.which("npx.cmd") or shutil.which("npx")
    if not npx_bin:
        raise RuntimeError("npx not found in PATH")

    device_id = "an_" + secrets.token_hex(16)
    params = {
        "_qrsize": "480",
        "qs": f"%3Fsid%3D{SERVICE_SID}%26_json%3Dtrue",
        "callback": STS_HEALTH_URL,
        "_hasLogo": "false",
        "sid": SERVICE_SID,
        "serviceParam": "",
        "_locale": "zh_CN",
        "_dc": str(int(time.time() * 1000)),
    }

    with httpx.Client(follow_redirects=False, timeout=30.0) as client:
        cookies: dict[str, str] = {"deviceId": device_id}
        resp = client.get(
            XIAOMI_QR_LOGIN_URL,
            params=params,
            headers={
                "User-Agent": LOGIN_USER_AGENT,
                "Content-Type": "application/x-www-form-urlencoded",
                "Cookie": cookie_header(cookies),
            },
        )
        resp.raise_for_status()
        merge_cookies(resp, cookies)
        client.cookies.clear()

        data = parse_mi(resp.text)
        login_url = data["loginUrl"]
        lp_url = data["lp"]
        timeout_sec = max(1, min(int(data.get("timeout") or 300), 300))
        expires_at = (
            datetime.now(timezone.utc) + timedelta(seconds=timeout_sec)
        ).astimezone()

        print("Open this URL in your local browser (or scan via Mi Home / Xiaomi Account):")
        print(login_url)
        print(f"Expires at: {expires_at.isoformat()}")
        print("Waiting for login confirmation...", flush=True)

        deadline = time.time() + timeout_sec
        login_data: dict | None = None
        while time.time() < deadline:
            try:
                lp_resp = client.get(
                    lp_url,
                    headers={
                        "User-Agent": LOGIN_USER_AGENT,
                        "Cookie": cookie_header(cookies),
                    },
                    timeout=35.0,
                )
                merge_cookies(lp_resp, cookies)
                client.cookies.clear()
                if lp_resp.status_code == 200 and lp_resp.text.strip():
                    parsed = parse_mi(lp_resp.text)
                    if (
                        parsed.get("ssecurity")
                        and parsed.get("userId")
                        and parsed.get("location")
                    ):
                        login_data = parsed
                        break
            except httpx.ReadTimeout:
                continue

        if not login_data:
            raise TimeoutError("Login confirmation timed out; please run again.")

        cookies["userId"] = str(login_data["userId"])
        cookies["passToken"] = login_data.get("passToken") or ""

        loc_resp = client.get(
            login_data["location"],
            headers={
                "User-Agent": LOGIN_USER_AGENT,
                "Cookie": cookie_header(cookies),
            },
            timeout=20.0,
        )
        merge_cookies(loc_resp, cookies)
        client.cookies.clear()

        service_token = cookies.get("serviceToken") or ""
        if not service_token:
            redirect_loc = loc_resp.headers.get("location")
            for candidate in [login_data["location"], redirect_loc]:
                if candidate:
                    full = urljoin(login_data["location"], candidate)
                    qs = parse_qs(urlparse(full).query)
                    if qs.get("serviceToken"):
                        service_token = qs["serviceToken"][0]
                        break

        if not service_token:
            raise RuntimeError("Login succeeded, but failed to extract serviceToken.")

        try:
            client.get(
                STS_HEALTH_URL,
                params={
                    "d": device_id,
                    "ticket": "0",
                    "pwd": "0",
                    "p_ts": str(int(time.time() * 1000)),
                    "fid": "0",
                    "p_lm": "2",
                    "p_ur": "CN",
                },
                headers={
                    "User-Agent": LOGIN_USER_AGENT,
                    "Cookie": cookie_header(cookies),
                },
                timeout=15.0,
            )
            client.cookies.clear()
        except Exception:
            pass

        updated_at = datetime.now(timezone.utc).isoformat()
        token_obj = {
            "user_id": str(login_data["userId"]),
            "c_user_id": login_data.get("cUserId") or "",
            "service_token": service_token,
            "ssecurity": login_data["ssecurity"],
            "pass_token": login_data.get("passToken") or "",
            "device_id": device_id,
            "auth_state": "valid",
            "updated_at": updated_at,
            "last_checked_at": None,
            "last_error": None,
        }

        cfg_name = resolve_wrangler_config()
        with tempfile.NamedTemporaryFile(
            "w", suffix=".tmp.json", encoding="utf-8", delete=False
        ) as tmp_file:
            json.dump(token_obj, tmp_file)
            tmp_path = Path(tmp_file.name)

        try:
            subprocess.run(
                [
                    npx_bin,
                    "wrangler",
                    "kv",
                    "key",
                    "put",
                    "mi_fitness_token",
                    "--path",
                    str(tmp_path),
                    "--binding",
                    "MI_HEALTH_KV",
                    "--config",
                    cfg_name,
                    "--remote",
                ],
                cwd=REPO_DIR,
                check=True,
            )
        finally:
            tmp_path.unlink(missing_ok=True)

        print(f"Success: credentials for user_id={token_obj['user_id']} saved to MI_HEALTH_KV.")


if __name__ == "__main__":
    main()
