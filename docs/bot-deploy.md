# ペーパートレードボットの実行とデプロイ

ボットは `scripts/run-bot.ts` 経由で `src/bot/engine.ts` を起動します。ループ間隔・ログは環境変数で調整できます（`env.example` 参照）。

## ローカル（開発）

```bash
npm install
npx tsx scripts/run-bot.ts
# または
npm run bot
```

## Windows で常時実行（バックグラウンド）

### タスク スケジューラ

1. タスク スケジューラで「基本タスクの作成」→トリガー「コンピューターの起動時」または「ログオン時」。
2. 操作「プログラムの開始」で:
   - **プログラム**: `C:\Program Files\nodejs\npx.cmd`（フルパスは環境に合わせる）
   - **引数の追加**: `tsx scripts/run-bot.ts`
   - **開始**: リポジトリのルート（`crypto-paper-trade` のパス）
3. 作業ディレクトリがルートになるよう設定し、`.env.local` を置くか、システム環境変数に `NEXT_PUBLIC_SUPABASE_*` 等を登録。

### PowerShell でウィンドウを最小化（簡易）

```powershell
Start-Process npx -ArgumentList "tsx","scripts/run-bot.ts" -WorkingDirectory "C:\path\to\crypto-paper-trade" -WindowStyle Minimized
```

本番向けには **NSSM**（Non-Sucking Service Manager）や **Windows サービス** へのラッパーで `node` / `npx` を登録する方法が安定します。

## Ubuntu / Debian VPS（Docker）

### 1. 環境ファイル

```bash
cp env.bot.example .env.bot
# エディタで .env.bot を編集（Supabase・MEXC キー等）
```

`docker-compose.bot.yml` は `env_file: .env.bot` を参照します（ファイルが無いと compose が失敗するため、必ず作成してください）。Compose では既定で `BOT_LOG_FILE=/var/log/paper-bot/bot.log` と named volume `bot_logs` を付与しているため、コンテナ内のファイルログも永続化されます（`docker compose ... logs` と併用可）。

### 2. ビルドと起動

```bash
git clone <repository-url> crypto-paper-trade
cd crypto-paper-trade
cp /path/to/your-secrets.env .env.bot
docker compose -f docker-compose.bot.yml up -d --build
```

ログ確認:

```bash
docker compose -f docker-compose.bot.yml logs -f paper-bot
```

停止:

```bash
docker compose -f docker-compose.bot.yml down
```

### 3. Dockerfile について

`Dockerfile` は **`scripts`・`src`・`package.json` のみ** をイメージにコピーし、`npx tsx scripts/run-bot.ts` を実行します。Next アプリや `app/` は含みません（ボット専用イメージ）。

## Ubuntu（Docker なし・systemd）

1. Node 22 LTS と `git` をインストール。
2. リポジトリを clone し `npm ci`。
3. `/etc/systemd/system/paper-bot.service` の例:

```ini
[Unit]
Description=Crypto paper trade bot
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/crypto-paper-trade
EnvironmentFile=/opt/crypto-paper-trade/.env.bot
ExecStart=/usr/bin/npx tsx scripts/run-bot.ts
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

4. `sudo systemctl daemon-reload && sudo systemctl enable --now paper-bot`
5. `journalctl -u paper-bot -f` でログ追跡。

## ボットの CPU・ログまとめ

| 変数 | 説明 |
|------|------|
| `BOT_TICK_INTERVAL_MS` | メインループ間隔（既定 60000）。15m/1h スイング向け。15s〜120s にクランプ。 |
| `BOT_OHLCV_TIMEFRAME` | `15m` / `30m` / `1h` / `4h`（既定 `15m`）。EMA20/50 + スイング SL + RR 1:2。 |
| `BOT_OHLCV_POLL_MS` | OHLCV 再取得の最短間隔（未設定は 15m=60s、1h/4h=120s）。 |
| `BOT_SWING_LOOKBACK_BARS` | 損切参照の直近確定足本数（既定 8、3〜30）。 |
| `BOT_MIN_TP_TO_TAKER_FEE_MULT` | 利確粗利 ≥ Taker×この値（MEXC 既定 20 → 0.2%）。 |
| `BOT_ENTRY_COOLDOWN_MS` | 決済後クールダウン（未設定でも最低 2 時間）。 |
| `BOT_RISK_PER_TRADE` | 1 トレードの名目に使う現金の割合（例 `0.2` = 20%。既定 `0.05`）。エントリー直前に DB 残高を再読込し、手数料込みで超えないよう数量をクランプ。 |
| `BOT_WAIT_LOG_MS` | `[WAITING]` 行の最短間隔（既定 120000 ms）。 |
| `BOT_VERBOSE_LOGS=true` | INSERT OK / fetchBalance 成功 / OHLCV 以外の細ログを有効化。 |
| `BOT_LOG_FILE` | 例: `/var/log/paper-bot/bot.log`。設定すると `console.*` を同内容で追記（ローテーションは logrotate 等で別途）。 |
| `BOT_SUPABASE_URL` / `BOT_SUPABASE_ANON_KEY` | ボット専用 Supabase。未設定時は `NEXT_PUBLIC_*` / `SUPABASE_*` を使用。 |
| `BOT_UNSINKABLE_MAX_FATALS` | `uncaughtException` / `unhandledRejection` の累計で `process.exit(1)` するまでの回数（既定 3）。 |
| `BOT_UNSINKABLE_MAX_TICK_FAILURES` | メインループの外側 `catch` が連続した回数の上限（既定 3）。 |
| `BOT_INIT_MAX_ATTEMPTS` | 起動時 DB 初期化＋初回ティックの最大試行回数（既定 3）。 |

既定では **約定・エントリー・利確・損切り・初期化・設定変更・エラー** を中心にログが出ます。
