# Unified Media Library

A standalone Stremio-compatible addon combining the **Plexy Silo**, **Binge Silo**, and **Void Jellyfin** libraries into exactly two catalogues: Movies and TV Shows.

This repository is independent of `Silo2stremio`, `Kidsmovies`, and `UnifiedJellyfin`. Those repositories are not modified by this project.

## Design

- Cloudflare Worker for the manifest, catalogues, metadata, setup, and playback-link requests.
- Cloudflare D1 for persistent per-source catalogue caches.
- Jellio+-style on-demand catalogue reads: each Stremio catalogue request fetches only the pages needed for that window from each source.
- Silo native v2 `/api/v2/catalog` cursor pagination for Plexy and Binge; no administrator-only mirror endpoint.
- Jellyfin `/Items` offset pagination for Void.
- Successfully fetched source pages are cached in D1 for six hours. If a source is unavailable, previously cached pages remain available; no full-library import or scheduled scan runs.
- External-ID-first deduplication (IMDb, TMDB, TVDB); title/year matching is a conservative fallback only when external IDs are absent.
- Movies sorted by release date, newest first. TV shows sorted by latest known episode air date, newest first.
- Source item IDs and episode IDs are retained so source season numbering and specials are not rewritten.
- Artwork URLs are referenced from the source; this addon does not download artwork or media.
- Playback links point to the original media server. The Worker must not proxy video bytes.
- No Cinemeta dependency.

## On-demand page cache

Catalogue pages are requested from each source only when the Stremio catalogue needs them. A page is cached in D1 and reused for six hours. If a source is unavailable, the last cached page is used rather than clearing its data. The Worker does not run a full-library scan on startup, health checks, scheduled triggers, or stream lookups.

## Deployment

The Worker is deployed through the included GitHub Actions workflow. Before the first deployment:

1. Create a Cloudflare D1 database named `unified-media-addon`.
2. Replace `REPLACE_WITH_D1_DATABASE_ID` in `wrangler.toml` with that database ID.
3. Add GitHub repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
4. Add Worker secrets `SOURCES_CONFIG` and `REFRESH_TOKEN` in the Cloudflare Worker settings.

`SOURCES_CONFIG` is a JSON secret. Its structure is:

```json
{
  "plexy": {
    "enabled": true,
    "type": "silo",
    "serverUrl": "https://silo.nimrod.to",
    "username": "YOUR_USERNAME",
    "password": "YOUR_PASSWORD",
    "profileId": "YOUR_PROFILE_ID",
    "pin": "OPTIONAL_PROFILE_PIN"
  },
  "binge": {
    "enabled": true,
    "type": "silo",
    "serverUrl": "https://bmsilo1.appboxmanager.xyz",
    "username": "YOUR_USERNAME",
    "password": "YOUR_PASSWORD",
    "profileId": "YOUR_PROFILE_ID",
    "pin": "OPTIONAL_PROFILE_PIN"
  },
  "void": {
    "enabled": true,
    "type": "jellyfin",
    "serverUrl": "https://jellyfin.voidmedia.co.uk",
    "username": "YOUR_USERNAME",
    "password": "YOUR_PASSWORD"
  }
}
```

Keep the JSON in Cloudflare Worker secrets, not in GitHub files or chat. `REFRESH_TOKEN` is a separate random secret used to authorize manual refresh requests. Source passwords and profile PINs are not stored in D1.

The `/health` endpoint reports source page requests and any connection errors. Catalogue pages populate the cache on demand; there is no manual or scheduled full-library refresh.

The Worker code is an initial implementation and still requires deployment/API verification before it should be treated as production-ready.

## Source servers

| Source | Type | Server |
|---|---|---|
| Plexy | Silo | `https://silo.nimrod.to` |
| Binge | Silo | `https://bmsilo1.appboxmanager.xyz` |
| Void | Jellyfin | `https://jellyfin.voidmedia.co.uk/` |

## Catalogues

- `unified_movies`
- `unified_tv`

The manifest will expose only those two catalogues.
