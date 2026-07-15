# Container image for Codex Live Translator (FastAPI backend + static client).
# Used by Fly.io (and works with any container host).
FROM python:3.12-slim

WORKDIR /app

# Install Python deps first for better layer caching.
COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

# Copy app code. Keep backend/ and client/ as siblings — main.py resolves the
# client directory via parents[2], i.e. /app/client.
COPY backend backend
COPY client client

ENV PYTHONUNBUFFERED=1

# Fly injects PORT; default to 8080 for local runs.
EXPOSE 8080
CMD ["sh", "-c", "uvicorn app.main:app --app-dir backend --host 0.0.0.0 --port ${PORT:-8080}"]
