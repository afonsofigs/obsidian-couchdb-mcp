# obsidian-couchdb-mcp

OAuth 2.1 proxy for [obsidian-sync-mcp](https://github.com/es617/obsidian-sync-mcp), making it compatible with [Claude.ai](https://claude.ai) remote connectors and scheduled tasks.

`obsidian-sync-mcp` provides excellent Obsidian vault access via CouchDB/LiveSync, but uses FastMCP with password auth — incompatible with Claude.ai connectors (which require OAuth 2.1). This project wraps it with OAuth 2.1 + Streamable HTTP in a single Docker image.

## Features

- **All obsidian-sync-mcp tools**: `read_note`, `write_note`, `edit_note`, `delete_note`, `move_note`, `list_notes`, `list_folders`, `list_tags`, `get_note_metadata`
- **OAuth 2.1**: Fixed client credentials — works with Claude.ai connectors and scheduled tasks
- **Persistent OAuth tokens**: Issued tokens are written to disk so they survive container/pod restarts (no re-auth in Claude.ai after redeploys)
- **Dynamic tool discovery**: New tools from obsidian-sync-mcp updates appear automatically
- **LiveSync compatible**: Powered by [livesync-commonlib](https://github.com/vrtmrz/livesync-commonlib) (chunks, encryption, soft-deletes)
- **Single Docker image**: Both OAuth proxy and backend in one container

## Quick Start

### Docker

```bash
docker run -d \
  -e COUCHDB_URL=https://your-couchdb.example.com \
  -e COUCHDB_DATABASE=obsidian \
  -e COUCHDB_USER=your_user \
  -e COUCHDB_PASSWORD=your_password \
  -e MCP_SECRET=your_secret_here \
  -e SERVER_URL=https://your-domain.com \
  -p 3000:3000 \
  ghcr.io/afonsofigs/obsidian-couchdb-mcp:latest
```

### Node.js

```bash
git clone https://github.com/afonsofigs/obsidian-couchdb-mcp.git
cd obsidian-couchdb-mcp
npm install
COUCHDB_URL=http://localhost:5984 COUCHDB_DATABASE=obsidian \
COUCHDB_USER=admin COUCHDB_PASSWORD=password \
MCP_SECRET=your_secret SERVER_URL=http://localhost:3000 node server.js
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `COUCHDB_URL` | Yes | CouchDB base URL |
| `MCP_SECRET` | Yes | Secret to derive OAuth credentials (printed on startup) |
| `COUCHDB_DATABASE` | No | Database name (default: `obsidian`) |
| `COUCHDB_USER` | No | CouchDB username |
| `COUCHDB_PASSWORD` | No | CouchDB password |
| `COUCHDB_PASSPHRASE` | No | LiveSync E2E encryption passphrase |
| `SERVER_URL` | Yes | Public HTTPS URL (OAuth issuer) |
| `TOKEN_STORE_PATH` | No | Path for persisted OAuth tokens (default: `/data/oauth-tokens.json`). Mount a writable volume at this directory to survive restarts. |
| `PORT` | No | OAuth proxy port (default: 3000) |
| `BACKEND_PORT` | No | Backend port (default: 8787) |

## Authentication

Same pattern as [telegram-bot-mcp](https://github.com/afonsofigs/telegram-bot-mcp):

- **Fixed client credentials** derived from `MCP_SECRET` via SHA-256. No dynamic client registration (`/register` is neither served nor advertised): the credentials only reach a client by being pasted into its settings.
- **Rotating `MCP_SECRET` revokes everything**: on startup, codes and tokens issued to the previous `client_id` are dropped from the token store, and a bearer token of another client is refused.
- **Revocation**: `POST /revoke` (RFC 7009, client credentials required) revokes an access or refresh token, only when it belongs to the authenticated client.
- **Auto-approve** — no login page; security by fixed credentials
- **PKCE** (S256) mandatory
- **Redirect URIs** limited to `claude.ai` and `claude.com`
- **File-persisted token store** — Authorization codes and bearer/refresh tokens are written to `TOKEN_STORE_PATH` (default `/data/oauth-tokens.json`) on every mutation. Mount a volume at that location so connectors don't have to re-auth after pod restarts. If no volume is mounted, the path falls back to ephemeral container storage.

## Claude.ai Connector Setup

1. Deploy with HTTPS (e.g., behind Cloudflare Tunnel)
2. Check logs for `client_id` and `client_secret`
3. Go to [claude.ai/settings/connectors](https://claude.ai/settings/connectors)
4. Add custom connector: URL `https://your-domain.com/mcp`
5. Open **Advanced settings** and paste the `client_id` and `client_secret` from the logs there. They have to be entered by hand: the server does not support dynamic client registration, so a connector added without them cannot link.

## Architecture

```
Claude.ai / Scheduled Tasks
        |
        v (HTTPS + OAuth 2.1 + Streamable HTTP)
  OAuth proxy :3000 (this project)
        |
        v (HTTP + MCP, localhost)
  obsidian-sync-mcp :8787 (livesync-commonlib)
        |
        v (CouchDB HTTP API)
  CouchDB (LiveSync replication)
        |
        v
  Obsidian Desktop/Mobile
```

## Export for Caderno

`scripts/export-caderno.js` writes every live `.md` note of the vault to zip files that [Caderno](https://github.com/Boathouse-Group/caderno)'s import accepts (one wrapper folder, split at 5000 files or 50 MB), with a Markdown report (files left out, notes over 256 KB, paths Caderno refuses or changes, LiveSync conflicts, case collisions) and a JSON manifest of SHA-256 hashes. It reads through obsidian-sync-mcp's Vault, behind a local read-only guard (`scripts/couchdb-read-guard.js`) that refuses and counts every request that is not a read.

```bash
npm install
kubectl -n obsidian-ns port-forward svc/couchdb 15984:5984 &
COUCHDB_URL=http://127.0.0.1:15984 COUCHDB_DATABASE=obsidian_vault \
COUCHDB_USER=... COUCHDB_PASSWORD=... \
EXPORT_DIR=~/exports/caderno-import node scripts/export-caderno.js
```

Optional: `COUCHDB_PASSPHRASE` and `COUCHDB_OBFUSCATE_PROPERTIES` (as for the server), `EXPORT_NAME` (wrapper folder and file prefix, default `obsidian-vault-<UTC time of the first CouchDB request>`, such as `obsidian-vault-20261130T191502Z`), `PREVIOUS_MANIFEST` (manifest of an earlier export: the report then lists the notes changed, added and removed since it, and the changes in the files left out), `GUARD_LOG` (file that logs rejected requests). The report and manifest give the start and end of the CouchDB read (first and last request through the guard). The script never overwrites: if a zip, report or manifest with the same name exists, it stops before writing. Exit code 2 means a note could not be read or the guard rejected a request.

## Credits

- [obsidian-sync-mcp](https://github.com/es617/obsidian-sync-mcp) — Vault backend and LiveSync integration
- [livesync-commonlib](https://github.com/vrtmrz/livesync-commonlib) — Official LiveSync library
- [telegram-bot-mcp](https://github.com/afonsofigs/telegram-bot-mcp) — OAuth 2.1 pattern

## License

MIT
