# Unified Media Library

A standalone Stremio-compatible addon combining the **Plexy Silo**, **Binge Silo**, and **Void Jellyfin** libraries into exactly two catalogues: Movies and TV Shows.

This repository is independent of `Silo2stremio`, `Kidsmovies`, and `UnifiedJellyfin`. Those repositories are not modified by this project.

## Design

- Cloudflare Worker for the manifest, catalogues, metadata, setup, and playback-link requests.
- Cloudflare D1 for persistent per-source catalogue caches.
- Separate source state for Plexy, Binge, and Void. A failed source refresh never clears its last successful cache.
- Silo native v2 profile catalogue browse with cursor pagination; no administrator-only mirror endpoint.
- Jellyfin REST API pagination for Void.
- External-ID-first deduplication (IMDb, TMDB, TVDB); title/year matching is a conservative fallback only when external IDs are absent.
- Movies sorted by release date, newest first. TV shows sorted by latest known episode air date, newest first.
- Source item IDs and episode IDs are retained so source season numbering and specials are not rewritten.
- Artwork URLs are referenced from the source; this addon does not download artwork or media.
- Playback links point to the original media server. The Worker must not proxy video bytes.
- No Cinemeta dependency.

## Cache safety

A refresh is staged under a new generation. Only after a complete, successful source pass is the generation promoted and older rows pruned. If authentication, pagination, or any page fails, the prior generation remains active. Other sources continue refreshing independently.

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

The scheduled refresh is daily. The first refresh can also be started by POSTing to `/admin/refresh` with `Authorization: Bearer YOUR_REFRESH_TOKEN`. The `/health` endpoint reports each source's last successful refresh and any current error.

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
