# ボットとダッシュボード共用イメージ。
# 既定はボット。APP_MODE=dashboard または DASHBOARD_BASIC_AUTH_USER が設定されたサービスでは Next.js ダッシュボードを起動する。
FROM node:22-bookworm-slim

WORKDIR /app

RUN mkdir -p /var/log/paper-bot

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV NODE_ENV=production

CMD ["sh", "-c", "if [ \"$APP_MODE\" = dashboard ] || [ -n \"$DASHBOARD_BASIC_AUTH_USER\" ]; then npm run build && exec npm start; else exec npx tsx scripts/run-bot.ts; fi"]
