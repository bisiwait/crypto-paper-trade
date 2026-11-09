# 出先（ノート PC）で検証・開発を続ける手順

構成:

| 役割 | 場所 |
|------|------|
| ペーパートレードボット（24 時間稼働） | Railway（Docker、`railway.json`） |
| 取引履歴・残高 | Supabase（従来どおり） |
| ダッシュボード | ノート PC で `npx next dev -p 3001` |
| コード | GitHub 非公開リポジトリ `bisiwait/crypto-paper-trade` |

**ボットは必ず 1 か所だけで動かす。** Railway で稼働中は、どの PC でも `npm run bot` を実行しない（同じ Supabase に二重エントリーするため）。

## 1. Railway にボットを載せる（初回のみ）

1. https://railway.com に GitHub アカウントでサインアップし、Hobby プランを有効化。
2. 「New Project」→「Deploy from GitHub repo」→ `bisiwait/crypto-paper-trade` を選択。
3. サービスの **Settings → Region** を **Southeast Asia (Singapore)** か **EU West (Amsterdam)** にする。
   - US リージョンは Binance API が HTTP 451 で遮断されるため不可。
4. **Variables → Raw Editor** に `.env.local` の中身をそのまま貼り付けて保存。
5. デプロイ後、**Deployments → View Logs** で `[BOT ENTRY] ... tradable=SOL/USDT,ETH/USDT` と `[BOT INIT] ... loaded_balance=...` を確認。
6. 確認できたら自宅 PC のローカルボットを停止する。

`railway.json` により、ビルドは `Dockerfile`、クラッシュ時は自動再起動（`ALWAYS`）。
`src/`・`scripts/`・`package.json` などを push したときだけ再デプロイされ、`app/`（ダッシュボード）だけの変更ではボットは再起動しない。

### 設定変更（リスク率・銘柄など）

Railway の **Variables** で値を変更 → 自動で再デプロイされる。
ローカルの `.env.local` も同じ値に揃えておくと混乱しない。

## 1.5 ダッシュボードを Railway で公開（スマホ閲覧用）

同じ Railway プロジェクトに 2 つ目のサービスとして追加する。ダッシュボードの API もサーバー側で Binance に接続するため、リージョンはボットと同じく Singapore / EU。

1. プロジェクト画面右上「+ Add」→「GitHub Repo」→ `bisiwait/crypto-paper-trade`。
2. 新サービスの **Settings**:
   - **Config-as-code → Railway Config File** を `/railway.dashboard.json` にする（未設定だとボット用の `railway.json` = Dockerfile で起動してしまう）。
   - **Region** を Southeast Asia (Singapore)。
   - **Networking → Generate Domain** で公開 URL（`https://xxxx.up.railway.app`）を発行。
3. **Variables → Raw Editor** に `.env.local` の中身を貼り、さらに以下を追加:

```
APP_MODE=dashboard
DASHBOARD_BASIC_AUTH_USER=好きなID
DASHBOARD_BASIC_AUTH_PASSWORD=長いランダムな文字列
```

`Dockerfile` はボットとダッシュボード共用。`APP_MODE=dashboard` または `DASHBOARD_BASIC_AUTH_USER` があるサービスだけダッシュボード（`next build` → `next start`）になり、それ以外はボットになる。
**ボット側サービスにはこれらの変数を入れないこと。ダッシュボード側に入れ忘れると二重ボットになる。**

4. デプロイ完了後、スマホで公開 URL を開き、ID / パスワードを入力して表示を確認。

**重要:** ダッシュボードサービスの **Config File が `railway.json` のまま**だと、`app/` だけの git push では再ビルドされず、画面上のグラフ等が古いまま残る。`app/` や `public/` を変えたのに本番が変わらないときは、Settings → Config-as-code が **`/railway.dashboard.json`** か確認するか、Deployments から **Redeploy** する。

`/equity` では集計行に **グラフ UI: `delta-y-1800-2200-v3`** と出れば最新の縦軸設定が載っている。デルタ欄フッターに **縦軸 $1800–$2200** の表記もある。

`proxy.ts` が上記 2 変数の設定時だけ全ページ・全 API を Basic 認証で保護する（ローカルは未設定なので素通り）。
このサービスはダッシュボード専用。`npm run bot` は起動しない（`startCommand` は `npm start`）。

## 2. ノート PC のセットアップ（初回のみ）

OneDrive 配下ではなく、同期されない場所に clone する（`node_modules` の同期で重く・壊れやすくなるため）。

```powershell
mkdir C:\dev -Force; cd C:\dev
gh auth login          # 未ログインなら
gh repo clone bisiwait/crypto-paper-trade
cd crypto-paper-trade
npm install
```

`.env.local` は git に含まれないので、別途コピーする:

- OneDrive で同期済みなら `OneDrive\デスクトップ\development\crypto-paper-trade\.env.local` からコピー
- それ以外は USB / パスワードマネージャー経由（チャットやメールに貼らない）

## 3. ノート PC での日常作業

```powershell
cd C:\dev\crypto-paper-trade
git pull
npx next dev -p 3001   # ダッシュボード: http://localhost:3001/
```

ボットは起動しない（Railway で稼働中）。

- 稼働確認: ダッシュボードの bot 状態、または Railway のログ
- 分析スクリプト: `npx tsx scripts/summarize-paper-pnl.ts` など（Supabase を読むだけなのでローカルで実行してよい）
- コード修正後: `git add -A; git commit -m "..."; git push` → ボット関連の変更なら Railway が自動で再デプロイ

## 4. 帰宅後に自宅 PC へ戻す場合

1. Railway のサービスを停止（Settings → 「Remove」または Deployments で停止）。
2. 自宅 PC で `git pull` してから `npx next dev -p 3001` と `npm run bot`。
