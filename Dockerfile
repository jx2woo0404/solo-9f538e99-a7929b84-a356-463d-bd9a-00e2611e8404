FROM python:3.11-slim

WORKDIR /srv

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY templates ./templates
COPY static ./static
COPY run_wsgi.py ./

EXPOSE 8000

# 生产入口走 gunicorn + Flask 应用工厂；run_wsgi.py 仅为无 Flask 环境的自测备用
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "--workers", "2", "--access-logfile", "-", "app.web:create_app()"]
