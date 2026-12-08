"""仅依赖 Python 标准库的备用启动入口（本机未安装 Flask 时用于自测）。

生产/演示仍以 Docker Compose 中的 Flask 服务为准；两者对外路由完全一致：
GET  /              演练页
GET  /static/*      静态资源
GET  /api/samples   内置样例
POST /api/analyze   规划/重规划分析
"""

import json
import mimetypes
import os
import sys
from wsgiref.simple_server import make_server

# -I 隔离模式（Python 3.11+ 隐含 -P）不会自动把脚本目录加入 sys.path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from app.planner import ValidationError, analyze
from app.samples import SAMPLES

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _json_response(start_response, data, status="200 OK"):
    body = json.dumps(data, ensure_ascii=False).encode("utf-8")
    start_response(status, [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Content-Length", str(len(body))),
    ])
    return [body]


def _serve_file(start_response, rel_path):
    full = os.path.normpath(os.path.join(BASE_DIR, rel_path))
    if not full.startswith(BASE_DIR + os.sep) or not os.path.isfile(full):
        return _json_response(start_response, {"error": "not found"}, "404 Not Found")
    ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
    if full.endswith((".html", ".js", ".css")):
        ctype += "; charset=utf-8"
    with open(full, "rb") as fh:
        body = fh.read()
    start_response("200 OK", [
        ("Content-Type", ctype),
        ("Content-Length", str(len(body))),
    ])
    return [body]


def application(environ, start_response):
    method = environ["REQUEST_METHOD"]
    path = environ.get("PATH_INFO", "/")

    if method == "GET" and path == "/":
        return _serve_file(start_response, "templates/index.html")
    if method == "GET" and path.startswith("/static/"):
        return _serve_file(start_response, os.path.join("static", path[len("/static/"):]))
    if method == "GET" and path == "/api/samples":
        return _json_response(start_response, SAMPLES)
    if method == "POST" and path == "/api/analyze":
        try:
            length = int(environ.get("CONTENT_LENGTH") or 0)
            payload = json.loads(environ["wsgi.input"].read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return _json_response(start_response, {"error": "请求体不是合法 JSON"},
                                  "400 Bad Request")
        try:
            return _json_response(start_response, analyze(payload))
        except ValidationError as exc:
            return _json_response(start_response, {"error": str(exc)},
                                  "400 Bad Request")

    return _json_response(start_response, {"error": "not found"}, "404 Not Found")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    with make_server("0.0.0.0", port, application) as httpd:
        print(f"stdlib dev server on http://0.0.0.0:{port}")
        httpd.serve_forever()
