"""Flask 应用工厂。"""

from flask import Flask, jsonify, render_template, request

from .planner import ValidationError, analyze
from .samples import SAMPLES

def create_app():
    app = Flask(__name__, template_folder="../templates",
                static_folder="../static", static_url_path="/static")

    @app.get("/")
    def index():
        return render_template("index.html", samples=SAMPLES)

    @app.get("/api/samples")
    def get_samples():
        return jsonify(SAMPLES)

    @app.post("/api/analyze")
    def post_analyze():
        payload = request.get_json(silent=True)
        if payload is None:
            return jsonify({"error": "请求体不是合法 JSON"}), 400
        try:
            return jsonify(analyze(payload))
        except ValidationError as exc:
            return jsonify({"error": str(exc)}), 400

    return app
