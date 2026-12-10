# Takoserver

English: [README.md](README.md)

Takoserver は、OpenTofu の定義から Web アプリ・データベース・ストレージ・バックグラウンド処理をそのまま動かせる、オープンソースの [Takoform](https://takoform.com) ネイティブ PaaS です。ベンダー独自の管理画面や設定ファイルに閉じ込められず、マネージドクラウドでも自分の Linux サーバーや Docker 環境でも、同じ OpenTofu 定義でアプリを運用できます。

このリポジトリでは、AGPL-3.0 で公開しているサーバー本体とセルフホスト向けの動作環境を提供しています。標準の **Takoform v1（`takoform.com/v1`、[仕様](https://takoform.com/spec/v1/)）** と OpenTofu プロバイダー [`takos-inc/edge`](https://github.com/takos-inc/terraform-provider-edge)・[`takos-inc/takoform`](https://github.com/takos-inc/terraform-provider-takoform) に対応しています。

## できること

- **OpenTofu でそのままデプロイできます。** 専用のデプロイ CLI を覚え直す必要はありません。標準の OpenTofu 定義（`takos-inc/edge` / `takos-inc/takoform`）や HTTP API から、計画・適用・更新・削除まで普段どおりの手順で完結します。
- **必要なリソースをまとめて扱えます。** Worker、SQLite データベースとマイグレーション、KV ストア、オブジェクトストレージ、キュー、状態を持つ Actor、永続する Workflow、コンテナを統一された仕様（Form）で管理できます。
- **自分のマシンでも手軽に起動できます。** Bun または Docker があれば、数分で手元のローカル環境に Takoform v1 ホストを立ち上げ、組織の作成・API キーの発行・ローカルストレージや成果物の管理を試せます。
- **対応していない機能は偽装せず安全側に停止します。** 起動中のホストは、実際に動作する Form だけを `GET /takoform/v1/forms` で公開します。未設定の機能を見かけだけ成功させることはありません。
- **単独で完結します。** 運用者自身のサーバーと容量で動作するため、利用者のクラウドアカウント資格情報（BYOC）を預かる必要はありません。[Takosumi](https://takosumi.com) なしでも単体で利用できます。

## 始め方

目的に合わせて 3 つの起動方法から選べます。

| 目的 | 所要時間・前提 | 手順 |
| --- | --- | --- |
| **手元のマシンで Takoform v1 をすぐ試す（Bun）** | 約 2 分 / Bun 1.4.3・`curl`・`jq` | 下の[1. Bun でローカル起動する](#1-bun-でローカル起動する) |
| **Docker / Compose で永続データつきで起動する** | 約 5 分 / Docker + Compose 2.30 以降・`python3`・`curl`・`jq` | 下の[2. Docker で起動する](#2-docker-で起動する) または [Docker セルフホスト手順（英語）](docs/self-host-docker.md) |
| **自分の Linux x86-64 サーバーで Worker を HTTPS 公開する** | Linux x86-64（Ubuntu 24.04 など）・Bun 1.4.3・Go・ドメインとワイルドカード証明書 | 下の[3. Linux x86-64 で Worker を公開する](#3-linux-x86-64-で-worker-を公開する) および [導入手順（英語）](docs/self-host-operations.md#first-install-and-first-use) |

### 1. Bun でローカル起動する

ローカルでの動作確認では、`http://127.0.0.1:8787` をそのまま公開オリジンに使えます。まずリポジトリを取得し、依存パッケージを入れて起動します。

```sh
git clone https://github.com/takos-inc/takoserver
cd takoserver
bun install --frozen-lockfile

export TAKOSERVER_PUBLIC_ORIGIN="http://127.0.0.1:8787"
export TAKOSERVER_TAKOFORM_V1_CONFIG='{"name":"Local Takoserver","publicForms":true,"login":true}'
export TAKOSERVER_TAKOFORM_V1_CURSOR_KEY="$(bun -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))')"
export TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true

bun --no-env-file src/entry-bun.ts
```

別のターミナルから、ディスカバリー情報と有効な Edge Forms `1.0.0` の一覧を確認します。

```sh
curl -sS http://127.0.0.1:8787/.well-known/takoform | jq .
curl -sS http://127.0.0.1:8787/takoform/v1/forms | jq '[.items[].form]'
```

初回起動時に `.takoserver/operator-key.jwk` が自動作成されます。次のコマンドでサインインし、組織と書き込み用の API キーを発行します。

```sh
B="http://127.0.0.1:8787"
ASSERTION=$(TAKOSERVER_OPERATOR_KEY=.takoserver/operator-key.jwk \
  TAKOSERVER_PUBLIC_ORIGIN="$B" \
  bun --no-env-file scripts/operator-key.ts sign-in google operator operator@localhost Operator)
SESSION=$(jq -n --arg assertion "$ASSERTION" \
  '{provider:"google",method:"operator-assertion",$assertion}' |
  curl -sS --fail-with-body -H 'content-type: application/json' --data @- "$B/v1/sessions" | jq -r .sessionToken)
ORG=$(curl -sS --fail-with-body -H "authorization: Bearer $SESSION" \
  -H 'content-type: application/json' --data '{"name":"Local Org"}' \
  "$B/v1/organizations" | jq -r .organization.id)
export TAKOFORM_TOKEN=$(curl -sS --fail-with-body -H "authorization: Bearer $SESSION" \
  -H 'content-type: application/json' \
  --data '{"name":"local-v1","scopes":["resources:read","resources:write"],"expiresInSeconds":86400}' \
  "$B/v1/organizations/$ORG/api-keys" | jq -r .secret)
```

発行した `TAKOFORM_TOKEN` を使って、OpenTofu（`takos-inc/edge`）で KV ストアや SQLite データベースを作成できます。

```hcl
terraform {
  required_version = ">= 1.11.0"
  required_providers {
    edge = {
      source  = "takos-inc/edge"
      version = "~> 1.0"
    }
  }
}

provider "edge" {
  endpoint                = "http://127.0.0.1:8787"
  allow_insecure_loopback = true
  # 認証トークンは環境変数 TAKOFORM_TOKEN から読み込みます。
}

resource "edge_kv_namespace" "cache" {
  name = "app-cache"
}

resource "edge_sqlite_database" "main" {
  name = "app-db"
}
```

OpenTofu を使わず `curl` で直接作成して完了を確認することもできます。

```sh
OP=$(curl -sS --fail-with-body -X POST "$B/takoform/v1/resources" \
  -H "authorization: Bearer $TAKOFORM_TOKEN" \
  -H 'content-type: application/json' \
  -H "idempotency-key: create-app-cache-$(date +%s)" \
  --data '{"form":"https://edge.forms.takoform.com/forms/EdgeKVNamespace/1.0.0/","name":"app-cache","spec":{}}' | jq -er .id)
curl -sS --fail-with-body -H "authorization: Bearer $TAKOFORM_TOKEN" \
  "$B/takoform/v1/operations/$OP" | jq .
```

ループバック以外のホスト名で公開する場合は、必ず Caddy などのリバースプロキシで HTTPS 終端し、`TAKOSERVER_PUBLIC_ORIGIN` に `https://` から始まるオリジンを指定してください。

### 2. Docker で起動する

`Dockerfile` では `TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true` を既定値にしているため、3 つの必須環境変数を設定するだけでローカルの 8 つの Takoform v1 Form がそのまま有効になります。

```sh
git clone https://github.com/takos-inc/takoserver
cd takoserver
docker build -t takoserver-selfhost:local .

export TAKOSERVER_ENV_FILE="$HOME/.config/takoserver/docker.env"
install -d -m 0700 "$(dirname "$TAKOSERVER_ENV_FILE")"
python3 - "$TAKOSERVER_ENV_FILE" <<'PY'
import json, os, secrets, sys
config = {"name": "My Takoserver", "publicForms": True, "login": True}
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as out:
    out.write("TAKOSERVER_PUBLIC_ORIGIN=http://127.0.0.1:8787\n")
    out.write("TAKOSERVER_TAKOFORM_V1_CONFIG=" + json.dumps(config, separators=(",", ":")) + "\n")
    out.write("TAKOSERVER_TAKOFORM_V1_CURSOR_KEY=" + secrets.token_urlsafe(32) + "\n")
PY
printf 'TAKOSERVER_ENV_FILE=%s\n' "$TAKOSERVER_ENV_FILE" > .env
docker compose up -d --no-build
```

起動したら `docker compose ps` が `healthy` になるのを待ち、`curl -sS http://127.0.0.1:8787/.well-known/takoform | jq .` で応答を確認します。本番向けの HTTPS プロキシ設定・更新・バックアップ・復元手順は [Docker セルフホスト手順（英語）](docs/self-host-docker.md) にまとめています。

### 3. Linux x86-64 で Worker を公開する

自分の Linux x86-64 サーバー上で固定バージョンの `workerd` を使い、Worker を独自ドメインの HTTPS で公開する場合は、[導入・初回利用手順（英語）](docs/self-host-operations.md#first-install-and-first-use) の手順 1〜9 に沿ってネイティブ構成でセットアップします（Takoform v1 のネイティブ Worker 構成および既存の Host API v2 構成の両方に対応しています）。

必要な環境は次のとおりです。

- **OS とツール**: Linux x86-64（glibc 2.38 以降、Ubuntu 24.04 など）、Bun 1.4.3、Go ツールチェーン
- **固定バイナリ**: [v2.0.0-rc.1 プレリリース](https://github.com/takos-inc/takoserver/releases/tag/v2.0.0-rc.1) の固定バージョン `workerd` と、ソースからビルドする `workflow-execution-guard`
- **DNS と証明書**: Worker 用のワイルドカード DNS 名と証明書（例: `*.apps.example.com`、TCP 443）、および管理 API 用の HTTPS フロントエンド（Caddy など）

Docker 環境からネイティブ Worker 構成への移行には対応していません。最初から Worker をセルフホストする場合は、ネイティブ手順で新しいデータディレクトリを作成してください。

## 仕組みと構成

### 実行環境ごとの対応 Form 一覧

Takoform の Form は、リソースの意味と仕様をバージョン付き URL で定める共通契約です。Takoserver は設定された実行環境に応じて、実際に動作する Form だけを公開します。

| 構成 | 有効な Edge Forms `1.0.0`（Takoform v1） | 説明 |
| --- | --- | --- |
| **Bun / Docker 最小構成**（成果物取得オフ） | `EdgeKVNamespace`、`ObjectBucket`、`SQLiteDatabase`、`AtLeastOnceQueue`（4 種類） | ローカルの SQLite とファイルシステム（`<dataRoot>/takoform-v1/`）に永続保存します。 |
| **Bun / Docker 標準構成**（`TAKOSERVER_V1_PUBLIC_ARTIFACT_FETCH_ENABLED=true` または `TAKOSERVER_V1_HELD_ARTIFACTS` を設定） | 上記に加えて `WorkerBundle`、`StaticAssetBundle`、`SQLiteMigrationSet`、`SQLiteMigrationApplication`（計 8 種類） | SHA-256 を検証した成果物保管と、ローカル `SQLiteDatabase` への SQL マイグレーション適用が動作します。 |
| **Bun + Docker コンテナ構成**（`TAKOSERVER_SELFHOST_CONTAINER_DOCKER_SOCKET` と `TAKOSERVER_SELFHOST_CONTAINER_NETWORK` を設定） | 上記に加えて `Container`（最大 9 種類） | ダイジェスト固定のコンテナイメージを内部ネットワークで起動します（外部インターネット接続と機密環境変数は未対応として拒否されます）。 |
| **Linux x86-64 `workerd` 構成**（ネイティブまたは `Dockerfile.workers`。`TAKOSERVER_WORKERD_BINARY` と成果物保管・プライベートプレーンを設定。任意で TCP 443 TLS、Actor ホスト、`TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY` + Workflow 起動設定を追加） | 上記に加えて `ModuleWorker`、`WorkerVersion`、`WorkerDeployment`、`WorkerCronTrigger`、さらに設定に応じて `WorkerEndpoint`・`QueueConsumer`・`ActorNamespace`・`DurableWorkflow`（最大 16 種類、`Container` 込み最大 17 種類） | 実際に構成された実行基盤・ガードバイナリ・転送プレーンに対応する Worker 系 Edge Forms `1.0.0`（全 8 種類）のみを厳密に公開します。 |
| **Takoserver クラウド（`takoserver.com`）** | Worker 実行・HTTPS 公開・定期実行・Actor・Workflow を含む Edge Forms `1.0.0` 一式 | Cloudflare Workers for Platforms 上で運用されるマネージド環境で提供されます。 |

セルフホストの Bun / Docker 向け Takoform v1 では、`workerd` を設定しない軽量構成（標準 `Dockerfile` を含む）ではローカルの 4 / 8 / 9 種類の Form のみを公開し、Linux x86-64 上で `TAKOSERVER_WORKERD_BINARY` や必要な実行基盤（TLS・キュー決済プレーン・Actor 転送基盤・`TAKOSERVER_WORKFLOW_EXECUTION_GUARD_BINARY` と Workflow 起動設定等）を設定すると、`DurableWorkflow/1.0.0/` を含む全 8 種類の Worker 系 Edge Forms `1.0.0` がネイティブに有効化されます。コンテナ上でフル Worker 構成を動かす場合は任意の `Dockerfile.workers`（[Docker ガイド（英語）](docs/self-host-docker.md#full-workers-docker-image-dockerfileworkers-linux-x86-64)）を利用できます。既存の Host API v2 Worker 構成（[詳細（英語）](docs/takoform-v2.md)）も引き続き利用できます。

### Takoform・Takosumi との関係

- **Takoform（[takoform.com](https://takoform.com)）**: リソースの仕様と操作手順（[Takoform v1 仕様](https://takoform.com/spec/v1/)）を定めるオープン標準です。Takoserver はその仕様を実装するホストです。
- **Takoserver（このリポジトリ）**: 運用者自身のマシンや容量を使って Form を動かすソフトウェア本体です。利用者のクラウド資格情報を預かりません。
- **Takosumi（[takosumi.com](https://takosumi.com)）**: アプリの導入や利用者自身のクラウド連携を扱う別の OpenTofu 管理基盤です。Takoserver は単体で動作し、Takosumi を前提としません。

### リソースの作成と所有の仕組み

- すべてのリソースは**組織**に属し、組織の API キー（`resources:read` / `resources:write`）またはオーナーのセッションで操作します。API キーをローテーションしてもリソースは維持されます。
- 作成・更新・削除は `Idempotency-Key` を付けて受け付けられ（何度実行しても結果が同じになります）、バックグラウンドの Operation として処理されます。完了状態は `GET /takoform/v1/operations/{id}` で確認します。
- 他のリソースから参照されているリソースは削除できません。削除するときは依存している側から順番に削除します。

### 認証プロバイダー（任意）

- `GOOGLE_CLIENT_ID`: Google OIDC サインインを有効化します。
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`: GitHub OAuth ブラウザサインイン（`/auth/github/start`・`/auth/github/callback`）を有効化します。両方を設定した場合のみ有効になり、HTTPS と認証済みプライマリメールアドレスが必須です。
- `TAKOSERVER_GITHUB_MIN_ACCOUNT_AGE_DAYS`: 任意。GitHub アカウント作成からの最小経過日数（既定 `0`）。

## 開発者向け

- 読み取り専用の完全検証ゲート: `bun run check`
- Takoform v1 セルフホスト E2E テスト: `bun test tests/selfhost-takoform-v1.test.ts`
- Docker セルフホスト結合テスト: `bun run test:selfhost-docker`
- フォーマット修正: `bun run fmt`
- 英語版の全リファレンス・設定詳細: [README.md](README.md)
- セキュリティ設計・脆弱性報告: [Self-host security（英語）](docs/self-host-security.md) / [SECURITY.md](SECURITY.md)
- ライセンス: [GNU Affero General Public License v3.0](LICENSE)
