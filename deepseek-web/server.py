#!/usr/bin/env python3
"""DeepSeek Web —— 一个自己部署的轻量聊天网页。

Flask 后端:托管静态页面,并把聊天请求以 SSE 流式转发给 DeepSeek 官方 API。
API Key 只保存在服务器的 .env 中,浏览器(包括手机)永远接触不到。
"""

from __future__ import annotations

import json
import os
import socket
import sys
from pathlib import Path

import requests
from flask import (
    Flask,
    Response,
    jsonify,
    request,
    send_from_directory,
    stream_with_context,
)

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
ENV_FILE = BASE_DIR / ".env"


def load_env(path: Path) -> None:
    """极简 .env 解析:KEY=VALUE,忽略注释,不覆盖已存在的环境变量。"""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        os.environ.setdefault(key, value)


load_env(ENV_FILE)

API_KEY = os.environ.get("DEEPSEEK_API_KEY", "").strip()
UPSTREAM_URL = os.environ.get(
    "DEEPSEEK_API_URL", "https://api.deepseek.com/chat/completions"
)
try:
    PORT = int(os.environ.get("PORT", "3000"))
except ValueError:
    PORT = 3000

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024  # 请求体上限 2MB


# --------------------------------------------------------------------------
# 静态页面
# --------------------------------------------------------------------------
@app.get("/")
def index():
    return send_from_directory(PUBLIC_DIR, "index.html")


@app.get("/<path:filename>")
def static_files(filename: str):
    # send_from_directory 内部会做路径穿越防护
    return send_from_directory(PUBLIC_DIR, filename)


# --------------------------------------------------------------------------
# 聊天流式转发
# --------------------------------------------------------------------------
@app.post("/api/chat")
def api_chat():
    if not API_KEY:
        return (
            jsonify(
                {"error": {"message": "服务器未配置 DEEPSEEK_API_KEY,请在 .env 中填写后重启服务"}}
            ),
            500,
        )

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": {"message": "请求格式错误"}}), 400

    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        return jsonify({"error": {"message": "messages 不能为空"}}), 400

    body = {
        "model": payload.get("model") or "deepseek-chat",
        "messages": messages,
        "stream": True,
    }
    temperature = payload.get("temperature")
    if isinstance(temperature, (int, float)) and not isinstance(temperature, bool):
        body["temperature"] = float(temperature)

    try:
        upstream = requests.post(
            UPSTREAM_URL,
            headers={
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "Authorization": f"Bearer {API_KEY}",
            },
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            stream=True,
            timeout=(10, 600),  # 连接 10s,读取 600s(深度思考可能较慢)
        )
    except requests.RequestException as exc:
        app.logger.warning("连接 DeepSeek API 失败: %s", exc)
        return jsonify({"error": {"message": f"无法连接 DeepSeek API:{exc}"}}), 502

    if upstream.status_code != 200:
        raw = upstream.content
        upstream.close()
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            text = raw.decode("utf-8", "replace").strip()
            data = {"error": {"message": text or f"上游返回 HTTP {upstream.status_code}"}}
        return jsonify(data), upstream.status_code

    def generate():
        try:
            # chunk_size=None:数据到多少转发多少,保证逐字效果
            for chunk in upstream.iter_content(chunk_size=None):
                if chunk:
                    yield chunk
        except requests.RequestException as exc:  # 客户端断开或上游中断
            app.logger.info("转发流结束: %s", exc)
        finally:
            upstream.close()

    response = Response(stream_with_context(generate()), mimetype="text/event-stream")
    response.headers["Cache-Control"] = "no-cache"
    response.headers["X-Accel-Buffering"] = "no"  # 防止 nginx 等反代缓冲
    response.headers["Connection"] = "keep-alive"
    return response


# --------------------------------------------------------------------------
# 启动
# --------------------------------------------------------------------------
def _lan_addresses() -> list[str]:
    addresses: set[str] = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addresses.add(info[4][0])
    except OSError:
        pass
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(("8.8.8.8", 80))  # 不会真正发数据,只为拿到出口网卡 IP
        addresses.add(probe.getsockname()[0])
        probe.close()
    except OSError:
        pass
    return sorted(a for a in addresses if not a.startswith("127."))


def main() -> None:
    print("=" * 58)
    print("  DeepSeek Web —— 自建聊天网页")
    print("=" * 58)
    print(f"  本机访问:    http://localhost:{PORT}")
    for addr in _lan_addresses():
        print(f"  局域网访问:  http://{addr}:{PORT}")
    if not API_KEY:
        print("  [警告] 未配置 DEEPSEEK_API_KEY,请在 .env 中填写后重启")
    print("  按 Ctrl+C 停止服务")
    print("=" * 58)
    app.run(host="0.0.0.0", port=PORT, debug=False, threaded=True)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
