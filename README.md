# ShelfSync

A single-user reading progress sync system for KOReader, backed by Cloudflare Workers + D1 (zero cost on free tier).

## Why ShelfSync?

KOSync matches books by file hash only. The same book from different Calibre libraries produces different hashes, breaking sync. ShelfSync separates **logical books** from **file identities** — multiple hashes can link to the same book, so all your devices sync to the same progress regardless of file source.

## Architecture

**Logical book** = a title + authors grouping. **Identity** = a specific file hash. One book can have many identities. Progress is stored per book (one row), not per device or per hash.

```
books          book_identities       progress
─────          ───────────────       ────────
id             id                    id
title          book_id ──┐           book_id (UNIQUE)
authors        hash      │           progress
               filename  │           percentage
                         │           timestamp
                         ▼
              book_id ──► books.id (CASCADE)
```

**Push**: client sends `{hash, metadata?, progress, percentage}`. Server creates a new book and identity for each new hash, then upserts progress if `percentage >= server_percentage`. If behind (lower %), returns `409` with `server_percentage` so the client can confirm overwriting.

**Pull**: client sends a hash, server resolves it to a book, returns that book's progress row.

To sync the same book across devices with different hashes, move hashes between books via the web dashboard.

### API

| Method | Path | Auth | Body / Params | Description |
|--------|------|------|---------------|-------------|
| PUT | `/sync/progress` | Bearer | `{hash, metadata?, progress, percentage}` | Push progress |
| PUT | `/sync/progress?force=true` | Bearer | `{hash, metadata?, progress, percentage}` | Force-push even if behind |
| GET | `/sync/progress/:hash` | Bearer | — | Pull progress |
| GET | `/books` | Bearer | — | List all books |
| GET | `/books/:id/hashes` | Bearer | — | List hashes for a book |
| POST | `/books/:id/link` | Bearer | `{hash, overwrite_progress?}` | Move a hash to book `:id`; if `overwrite_progress` is true, replaces target book's progress with source book's progress |
| DELETE | `/books/:id` | Bearer | — | Delete a book and its data |
| GET | `/healthcheck` | Bearer | — | Verify API key |

### Web Dashboard

- `/` — Login page (enter API key)
- `/dashboard` — Library view: list books with progress %, expand to see hashes, move hashes between books, delete books

Moving a hash prompts whether to keep the target book's progress or replace it with the source book's progress. If the source book becomes empty after moving its last hash, it is automatically deleted.

All dashboard API calls require the API key (stored in browser localStorage after login).

## Installation

### 1. Deploy the Server (Cloudflare Workers + D1)

Prerequisites: a [Cloudflare account](https://dash.cloudflare.com/) (free tier works).

Install Wrangler and log in:

```bash
npm install -g wrangler
wrangler login
```

Clone the repo and install dependencies:

```bash
git clone https://github.com/YOU/shelfsync.git
cd shelfsync/server
npm install
```

Create the D1 database:

```bash
npx wrangler d1 create shelfsync
```

Copy the `database_id` from the command output into `wrangler.toml` (replace the existing value).

Apply the schema to the remote database:

```bash
npx wrangler d1 migrations apply shelfsync --remote
```

Set your API key (generate one with `openssl rand -hex 32`):

```bash
npx wrangler secret put API_KEY
```

Deploy:

```bash
npx wrangler deploy
```

Your server URL is printed after deploy, e.g. `https://shelfsync.<your-subdomain>.workers.dev`.

### 2. Install the KOReader Plugin

Download `shelfsync.koplugin.zip` from the [Releases](../../releases) page and extract to your device's KOReader plugins directory:

| Platform | Path |
|----------|------|
| Kindle | `/mnt/us/koreader/plugins/` |
| Kobo | `/mnt/onboard/.koreader/plugins/` |
| Android | `/sdcard/koreader/plugins/` |
| Linux | `<install_dir>/lib/koreader/plugins/` |

The result should be a `shelfsync.koplugin/` folder containing `main.lua`, `_meta.lua`, and `ShelfSyncClient.lua`.

Restart KOReader.

### 3. Configure

1. Open a book in KOReader
2. Go to Menu → Tools → ShelfSync (last page)
3. Set **Server URL** (e.g. `https://shelfsync.<your-subdomain>.workers.dev`)
4. Set **API Key** (the same key from `wrangler secret put`)

## Usage

- **Push progress** — sends your current reading position to the server. If the server already has a higher percentage for that book, a confirmation dialog asks whether to overwrite.
- **Pull progress** — fetches the server's progress for the book matching your file hash. If the server has no progress for that hash, you'll see a "No progress found" message.

When you push from a new device with a different file hash, a new book is created. To sync progress across devices reading the same book with different hashes, use the dashboard: expand a book's hashes, click "Move" on a hash, enter the target book ID, and choose whether to keep or replace the target's reading progress.

## Releasing

```bash
git tag v1.0.0
git push origin v1.0.0
```

GitHub Actions packages `client/shelfsync.koplugin/` into a zip and creates a GitHub Release with the attachment.

## Development

### Server

```bash
cd server
npm install
npx vitest run    # run tests
npx wrangler dev  # local dev server
```

### Client

Copy or symlink `client/shelfsync.koplugin/` into your KOReader plugins directory.

## License

MIT