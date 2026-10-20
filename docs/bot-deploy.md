# ペーパートレードボットの実行とデプロイ

ボットは `scripts/run-bot.ts` 経由で `src/bot/engine.ts` を起動します。ループ間隔・ログは環境変数で調整できます（`env.example` 参照）。

## ローカル（開発）

```bash
npm install
npx tsx scripts/run-bot.ts
# または
npm run bot
```

## Railway（出先運用の既定）

`railway.json` と手順は `docs/remote-work.md` を参照。リージョンは Singapore / EU（US は Binance が遮断）。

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
| `BOT_STRATEGY` | 未設定または `yield_trend` で、日足終値が EMA200 を上回る SOL/ETH だけを資産の 45% ずつ保有し、余った現金に年 7% をペーパー積算する。同じプロセスで、別のペーパー 2,000 ドルの両建て（BTC/ETH/SOLのうち年利 8% 以上で最高の1銘柄だけ。現物名目は資産の半分。ファンディングがマイナス、または建値から 30% 上昇で閉じ、保有中は乗り換えない。ZEC は対象外）も同時に検証する。日足の建玉と現金には混ぜない。`swing` で従来の時間足スイングだけ。`delta_neutral` を付けても日足の建玉は閉じず、同じ併走になる。実注文は出さない。 |
| `BOT_TICK_INTERVAL_MS` | メインループ間隔（既定 60000）。15m/1h スイング向け。15s〜120s にクランプ。 |
| `BOT_OHLCV_TIMEFRAME` | `15m` / `30m` / `1h` / `4h`（既定 `15m`）。EMA20/50 + スイング SL + RR。 |
| `BOT_BREAK_EVEN_UNREALIZED_FRAC` | 含み益がこの割合以上で SL を建値＋往復手数料へ（例 `0.025`。`0` で無効）。 |
| `BOT_MIN_ADX` | ADX 下限（既定 `22`。`0` で無効）。 |
| `BOT_RSI_LONG_MIN` / `BOT_RSI_LONG_MAX` | ロング許可 RSI 帯（既定 45–70）。 |
| `BOT_RSI_SHORT_MIN` / `BOT_RSI_SHORT_MAX` | ショート許可 RSI 帯（既定 30–55）。 |
| `BOT_MIN_ENTRY_SCORE` | 勢いスコア下限（既定 `55`。`0` で無効）。 |
| `BOT_ALLOW_SHORTS` | ショート新規を許可するか（既定 `false`）。実績で勝率が著しく低かったため既定停止。 |
| `BOT_MAX_EMA20_STRETCH_FRAC` | 確定終値の EMA20 乖離がこの割合以内のみエントリー（既定 `0.008` = 0.8%。`0` で無効）。伸び切った所での飛び乗りを防ぐ。 |
| `BOT_MAX_SIGNAL_AGE_BARS` | パーフェクトオーダー成立からこの本数以内の確定足のみエントリー（既定 `6`。`0` で無効）。トレンド終盤での参加を避ける。 |
| `ETHERSCAN_API_KEY` | ETH オンチェーン監視・CEX 流入ガード用（無料可）。 |
| `BOT_ETH_CEX_INFLOW_GUARD` | ETH ロング時に大口→CEX 流入で見送り（既定 `true`）。 |
| `BOT_ETH_CEX_INFLOW_LOOKBACK_MS` | 流入判定の遡及時間（既定 8 時間 = `28800000`）。 |
| `BOT_ETH_CEX_INFLOW_SUM_ETH` | 期間内の CEX 向け出金合計がこの ETH 以上なら見送り（既定 `500`）。 |
| `BOT_ETH_CEX_INFLOW_SINGLE_ETH` | 単発の CEX 向け出金がこの ETH 以上なら見送り（既定 `200`）。 |
| `BOT_BTC_CEX_INFLOW_GUARD` | BTC ロング時に主要 CEX へのオンチェーン大口流入で見送り（既定 `true`）。mempool.space。 |
| `BOT_BTC_CEX_INFLOW_LOOKBACK_MS` | BTC 流入判定の遡及時間（既定 8 時間 = `28800000`）。 |
| `BOT_BTC_CEX_INFLOW_SUM_BTC` | 期間内の CEX 入金合計がこの BTC 以上なら見送り（既定 `100`）。 |
| `BOT_BTC_CEX_INFLOW_SINGLE_BTC` | 単発の CEX 入金がこの BTC 以上なら見送り（既定 `50`）。 |
| `BTC_CEX_WATCH_LIMIT` | mempool 監視する名簿の優先上位件数（既定 `10`）。名簿再生成: `npx tsx scripts/build-btc-exchange-directory.ts`。 |
| `BOT_MIN_TP_TO_TAKER_FEE_MULT` | 利確粗利 ≥ Taker×この値（Binance 既定 25 → 2.5%）。 |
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
