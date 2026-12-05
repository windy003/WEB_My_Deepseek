#!/usr/bin/env python3
"""DeepSeek Web —— 一个自己部署的轻量聊天网页。

Flask 后端:托管静态页面,并把聊天请求以 SSE 流式转发给 DeepSeek 官方 API。
API Key 只保存在服务器的 .env 中,浏览器(包括手机)永远接触不到。
"""

from __future__ import annotations

import json
import os
import re
import socket
import sys
from datetime import datetime
from html import unescape
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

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

# 联网搜索(可选):SEARCH_PROVIDER = auto / bocha / tavily / ddg
# auto:优先使用已配置 Key 的服务,都没有则用免密钥的 DuckDuckGo
SEARCH_PROVIDER = (os.environ.get("SEARCH_PROVIDER", "auto").strip().lower() or "auto")
BOCHA_API_KEY = os.environ.get("BOCHA_API_KEY", "").strip()
TAVILY_API_KEY = os.environ.get("TAVILY_API_KEY", "").strip()
try:
    SEARCH_RESULTS = int(os.environ.get("SEARCH_RESULTS", "5"))
except ValueError:
    SEARCH_RESULTS = 5
SEARCH_RESULTS = max(1, min(10, SEARCH_RESULTS))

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
# 联网搜索(服务端执行,浏览器不接触搜索 Key)
# --------------------------------------------------------------------------
_DDG_BODY_RE = re.compile(r'<div[^>]+class="[^"]*result__body[^"]*"', re.I)
_DDG_LINK_RE = re.compile(
    r'<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>',
    re.I | re.S,
)
_DDG_SNIPPET_RE = re.compile(
    r'<(?:a|div|span)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div|span)>',
    re.I | re.S,
)
_TAG_RE = re.compile(r"<[^>]+>")

_SEARCH_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


def _plain_text(fragment: str) -> str:
    text = _TAG_RE.sub(" ", fragment)
    return re.sub(r"\s+", " ", unescape(text)).strip()


def _clean_url(href: str) -> str:
    href = (href or "").strip()
    if href.startswith("//"):
        href = "https:" + href
    parsed = urlparse(href)
    if parsed.netloc.endswith("duckduckgo.com") and parsed.path.startswith("/l/"):
        target = parse_qs(parsed.query).get("uddg")
        if target:
            return unquote(target[0])
    return href


def _ddg_search(query: str, count: int) -> list[dict]:
    """免密钥:DuckDuckGo HTML 版结果页。"""
    resp = requests.post(
        "https://html.duckduckgo.com/html/",
        data={"q": query, "kl": "wt-wt"},
        headers={
            "User-Agent": _SEARCH_UA,
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Referer": "https://duckduckgo.com/",
        },
        timeout=(6, 15),
    )
    resp.raise_for_status()

    results: list[dict] = []
    blocks = _DDG_BODY_RE.split(resp.text)[1:]
    for block in blocks:
        link = _DDG_LINK_RE.search(block)
        if not link:
            continue
        url = _clean_url(unescape(link.group(1)))
        if not url.startswith("http"):
            continue
        title = _plain_text(link.group(2)) or url
        snippet_match = _DDG_SNIPPET_RE.search(block)
        snippet = _plain_text(snippet_match.group(1)) if snippet_match else ""
        results.append({"title": title, "url": url, "snippet": snippet})
        if len(results) >= count:
            break
    return results


def _bocha_search(query: str, count: int) -> list[dict]:
    """博查 Web Search API(需要 BOCHA_API_KEY)。"""
    resp = requests.post(
        "https://api.bochaai.com/v1/web-search",
        headers={
            "Authorization": f"Bearer {BOCHA_API_KEY}",
            "Content-Type": "application/json",
        },
        json={
            "query": query,
            "summary": True,
            "count": count,
            "freshness": "noLimit",
        },
        timeout=(6, 15),
    )
    if resp.status_code != 200:
        raise RuntimeError(f"博查返回 HTTP {resp.status_code}")
    data = resp.json()
    block = data.get("data") if isinstance(data.get("data"), dict) else data
    pages = ((block or {}).get("webPages") or {}).get("value") or []
    results: list[dict] = []
    for item in pages:
        if not isinstance(item, dict):
            continue
        url = item.get("url") or ""
        if not url.startswith("http"):
            continue
        results.append(
            {
                "title": item.get("name") or url,
                "url": url,
                "snippet": item.get("summary") or item.get("snippet") or "",
            }
        )
        if len(results) >= count:
            break
    return results


def _tavily_search(query: str, count: int) -> list[dict]:
    """Tavily Search API(需要 TAVILY_API_KEY)。"""
    resp = requests.post(
        "https://api.tavily.com/search",
        headers={
            "Authorization": f"Bearer {TAVILY_API_KEY}",
            "Content-Type": "application/json",
        },
        json={
            "query": query,
            "max_results": count,
            "search_depth": "basic",
            "include_answer": False,
        },
        timeout=(6, 15),
    )
    if resp.status_code != 200:
        raise RuntimeError(f"Tavily 返回 HTTP {resp.status_code}")
    data = resp.json()
    results: list[dict] = []
    for item in data.get("results") or []:
        if not isinstance(item, dict):
            continue
        url = item.get("url") or ""
        if not url.startswith("http"):
            continue
        results.append(
            {
                "title": item.get("title") or url,
                "url": url,
                "snippet": item.get("content") or "",
            }
        )
        if len(results) >= count:
            break
    return results


def web_search(query: str) -> tuple[list[dict], str]:
    provider = SEARCH_PROVIDER
    if provider == "auto":
        if BOCHA_API_KEY:
            provider = "bocha"
        elif TAVILY_API_KEY:
            provider = "tavily"
        else:
            provider = "ddg"

    if provider == "bocha":
        if not BOCHA_API_KEY:
            raise RuntimeError("未配置 BOCHA_API_KEY")
        return _bocha_search(query, SEARCH_RESULTS), "bocha"
    if provider == "tavily":
        if not TAVILY_API_KEY:
            raise RuntimeError("未配置 TAVILY_API_KEY")
        return _tavily_search(query, SEARCH_RESULTS), "tavily"
    if provider in ("ddg", "duckduckgo"):
        return _ddg_search(query, SEARCH_RESULTS), "duckduckgo"
    raise RuntimeError(f"未知的搜索服务:{provider}")


_SEARCH_PLANNER_PROMPT = """你是联网搜索决策器。请根据对话记录判断:回答用户最新问题是否需要联网搜索获取实时或外部信息。

需要搜索的情况:最新新闻、天气、股价/汇率、比赛比分、产品发布或参数、人物/公司近况、政策法规、网页/链接内容、事实核查、明显带时效性的数据。
不需要搜索的情况:数学或逻辑计算、写代码/改代码/排查报错、翻译、总结或改写已给出的内容、创作、闲聊、情感交流、纯常识。

如果需要搜索,把最新问题改写成简洁的搜索关键词(结合上下文补全"它/这个"等指代);如果不需要,query 留空。
只输出一个 JSON 对象,不要输出其它文字,例如:
{"search": true, "query": "搜索关键词"}
或
{"search": false, "query": ""}"""

_URL_RE = re.compile(r"https?://", re.I)
_HEURISTIC_SEARCH_RE = re.compile(
    r"(今天|今日|现在|目前|最新|最近|实时|刚刚|本周|本月|今年|"
    r"新闻|热搜|天气|台风|股价|股票|汇率|金价|油价|比分|赛程|赛事|"
    r"发布会|发布|上市|价格|多少钱|售价|报价|官网|下载|排行|排名|评测|"
    r"是什么|是谁|哪家|哪里|地址|推荐|对比|区别|政策|法规|进展|"
    r"https?://|20\d{2})"
)
_HEURISTIC_NO_SEARCH_RE = re.compile(
    r"(你好|您好|早上好|晚上好|再见|谢谢|哈哈|"
    r"写代码|改代码|代码|函数|报错|bug|Bug|算法|正则|"
    r"翻译|总结|润色|改写|写一篇|写个|诗|笑话|故事|"
    r"数学|计算|证明|推导)"
)


def _heuristic_need_search(query: str) -> bool:
    q = query.strip()
    if not q:
        return False
    if _URL_RE.search(q):
        return True
    has_hint = bool(_HEURISTIC_SEARCH_RE.search(q))
    pure_task = bool(_HEURISTIC_NO_SEARCH_RE.search(q))
    if pure_task and not has_hint:
        return False
    return has_hint


def plan_auto_search(messages: list) -> tuple[bool, str]:
    """让模型判断最新提问是否需要联网搜索,并给出改写后的查询词。

    模型调用失败时回退到关键词规则,保证不影响正常聊天。
    """
    last_user = ""
    for m in reversed(messages):
        if (
            isinstance(m, dict)
            and m.get("role") == "user"
            and isinstance(m.get("content"), str)
            and m["content"].strip()
        ):
            last_user = m["content"].strip()
            break
    if not last_user:
        return False, ""

    # 极短寒暄直接跳过,省一次模型调用
    if len(last_user) <= 3 and not _URL_RE.search(last_user):
        return False, ""

    if not API_KEY:
        return _heuristic_need_search(last_user), last_user

    context_lines = []
    for m in messages[-6:]:
        if not isinstance(m, dict):
            continue
        role, content = m.get("role"), m.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue
        text = re.sub(r"\s+", " ", content).strip()
        if not text:
            continue
        if len(text) > 500:
            text = text[:500] + "…"
        context_lines.append(("用户" if role == "user" else "助手") + ":" + text)

    try:
        resp = requests.post(
            UPSTREAM_URL,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {API_KEY}",
            },
            json={
                "model": "deepseek-chat",
                "messages": [
                    {"role": "system", "content": _SEARCH_PLANNER_PROMPT},
                    {"role": "user", "content": "对话记录:\n" + "\n".join(context_lines)},
                ],
                "stream": False,
                "temperature": 0,
                "max_tokens": 100,
            },
            timeout=(4, 10),
        )
        if resp.status_code == 200:
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
            match = re.search(r"\{.*\}", content, re.S)
            parsed = json.loads(match.group(0) if match else content)
            if bool(parsed.get("search")):
                query = str(parsed.get("query") or "").strip()
                return True, query or last_user
            return False, ""
        app.logger.warning("自动搜索判断返回 HTTP %s", resp.status_code)
    except Exception as exc:
        app.logger.warning("自动搜索判断失败,使用规则回退: %s", exc)

    return _heuristic_need_search(last_user), last_user


def build_search_context(results: list[dict]) -> str:
    today = datetime.now().strftime("%Y-%m-%d")
    parts = [
        f"以下是我刚从网络上检索到的搜索结果(检索日期:{today})。",
        "请优先依据这些结果回答,引用时用 [编号] 标注来源。",
        "若结果不足或相互矛盾,请如实说明,可结合你自己的知识补充,但不要编造来源。",
        "",
    ]
    for i, item in enumerate(results, 1):
        snippet = re.sub(r"\s+", " ", str(item.get("snippet") or "")).strip()
        if len(snippet) > 500:
            snippet = snippet[:500] + "…"
        parts.append(f"[{i}] {item.get('title') or item.get('url')}")
        parts.append(f"链接:{item.get('url')}")
        if snippet:
            parts.append(f"摘要:{snippet}")
        parts.append("")
    return "\n".join(parts).strip()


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

    # 联网搜索:用最后一条用户提问作为查询词,把结果注入该条消息
    # search_auto=True 时先让模型判断本条提问是否需要搜索
    use_search = bool(payload.get("web_search"))
    auto_mode = bool(payload.get("search_auto"))
    sources: list[dict] = []
    search_provider = ""
    search_error = ""
    search_skipped = False
    search_query = ""

    if use_search:
        query = ""
        last_user = -1
        for i in range(len(messages) - 1, -1, -1):
            m = messages[i]
            if (
                isinstance(m, dict)
                and m.get("role") == "user"
                and isinstance(m.get("content"), str)
                and m["content"].strip()
            ):
                query = m["content"].strip()
                last_user = i
                break

        if last_user < 0:
            search_error = "没有可用于搜索的提问内容"
        else:
            if auto_mode:
                need_search, planned_query = plan_auto_search(messages)
                if not need_search:
                    search_skipped = True
                elif planned_query:
                    query = planned_query

            if not search_skipped:
                search_query = query
                try:
                    sources, search_provider = web_search(query)
                except Exception as exc:  # 搜索失败不影响正常回答
                    search_error = f"联网搜索失败:{exc}"
                    app.logger.warning("联网搜索失败: %s", exc)

                if not sources and not search_error:
                    search_error = "未搜索到相关结果"
                elif sources:
                    context = build_search_context(sources)
                    messages[last_user] = {
                        "role": "user",
                        "content": context
                        + "\n\n用户的问题:\n"
                        + messages[last_user]["content"],
                    }

        search_error = search_error[:200]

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
        # 先把本次搜索的来源/错误作为一条 SSE 元数据发给前端
        if use_search:
            meta = {
                "dsw_search": {
                    "sources": sources,
                    "error": search_error,
                    "provider": search_provider,
                    "auto": auto_mode,
                    "skipped": search_skipped,
                    "query": search_query,
                }
            }
            yield ("data: " + json.dumps(meta, ensure_ascii=False) + "\n\n").encode("utf-8")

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
