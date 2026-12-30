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

## Deployment status

This repository is being built for Cloudflare Workers + D1. It is not deployable until:
1. A D1 database named `unified-media-addon` is created.
2. Its database ID is placed in `wrangler.toml`.
3. The Worker encryption secret is configured.
4. The setup flow is deployed and each source is connected.

Do not put server passwords, profile PINs, access tokens, or API keys in this repository. They belong in encrypted configuration storage / Worker secrets only.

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
