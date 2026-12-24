# Selfoss AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [Selfoss](https://selfoss.aditu.de) RSS reader (verified live on 2.19) through its JSON API.
Free core = **8 read-only tools** (`selfoss.*`): server info, feed items (list, search, one), sources (list, one), tags, feed overview.
Marking read, starring, adding / changing / deleting sources, running updates and OPML belong to the Pro package (user confirmation needed there).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Selfoss has ONE account and no read-only credential. The sidecar sends GET only, on a fixed allow-list (`/api/about`, `/items`, `/sources/list`; the only POST is the login): that list is the read-only guarantee. Without a login the sidecar reads as an anonymous visitor (works when Selfoss runs with `public=1`; Selfoss then refuses every write itself; source tools need the login).
- Operator hide-lists: `SELFOSS_HIDDEN_TAGS` (names or globs), `SELFOSS_HIDDEN_SOURCES` (titles, globs or numeric ids), `SELFOSS_HIDDEN_DOMAINS` (host names or globs of feed URL / item link). Selfoss' own private tags (starting with `.`) are hidden by default (`SELFOSS_SHOW_PRIVATE_TAGS=1` shows them). A hidden item or source answers 404 exactly like a missing id; a tag or source filter naming a hidden one = an unknown one.
- Redaction: secret-like URL query parameters (`key`, `token`, `password` ...) and `user:password@` in links and feed URLs are masked; item HTML becomes plain text and lines that mention a credential are replaced; source settings (spout parameters) are never returned.
- No search oracle: a result is kept only when every plain word of the query also appears in the text the agent may see. Counts and top tags are computed from the visible items (Selfoss' own `/stats`, `/tags`, `/sources/stats` include hidden sources).
- Upstream: redirects refused, answers size-capped, timeouts; no tool takes a URL. Never requested: every write route, `/update`, `/opmlexport`, `/sources`; credentials are never put in a URL (Selfoss would accept that).

## Run
```
SELFOSS_URL=https://rss.example.com SELFOSS_USER=... SELFOSS_PASSWORD=... [SELFOSS_HIDDEN_TAGS='private,secret-*'] [SELFOSS_HIDDEN_SOURCES='Diary,7'] [SELFOSS_HIDDEN_DOMAINS='bank.example.com']
SERVIO_PUBLIC_URL=https://your-host/sidecars/selfoss-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
Listens on `127.0.0.1:3383`. `npm test` runs the unit tests against a fake Selfoss.
