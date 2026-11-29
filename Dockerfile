FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    poppler-utils \
    tesseract-ocr \
    tesseract-ocr-eng \
    tesseract-ocr-tel \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

RUN mkdir -p /ms-playwright \
  && npx playwright-core install chromium \
  && npx playwright-core install-deps chromium \
  && chmod -R a+rX /ms-playwright

COPY src ./src
COPY public ./public

RUN mkdir -p /app/data/auth /app/data/cache /app/data/clippings /app/data/digests /app/data/uploads \
  && chown -R node:node /app

USER node

EXPOSE 3080

CMD ["node", "src/server.js"]
