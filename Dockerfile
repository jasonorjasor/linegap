# Builds the bot for a server such as Railway. Secrets come from the host's settings, never from this image.
# It runs as root because Railway mounts its disk for root only.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv tzdata && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN python3 -m venv /venv && /venv/bin/pip install --no-cache-dir -r requirements.txt
ENV PATH=/venv/bin:$PATH PYTHON_BIN=python NODE_ENV=production PROP_WORKERS=1 MPLCONFIGDIR=/tmp/matplotlib
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "src/js/bot.js"]
