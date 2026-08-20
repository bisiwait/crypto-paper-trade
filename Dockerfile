# ペーパートレードボット専用（Next.js アプリ本体は含まない）
FROM node:22-bookworm-slim

WORKDIR /app

RUN mkdir -p /var/log/paper-bot

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

CMD ["npx", "tsx", "scripts/run-bot.ts"]
