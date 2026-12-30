const SOURCES = ["plexy", "binge", "void"];
const PAGE_SIZE = 200;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" }
  });
}

function cleanBase(url) {
  return String(url || "").replace(/\/+$/, "");
}

function normalizeDate(value) {
  if (!value) return null;
  const s = String(value);
  const m = s.match(/^\d{4}-\d{2}-\d{2}/);
  if (m) return m[0];
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function providerIds(item) {
  const p = item.ProviderIds || item.provider_ids || item.providerIds || item.external_ids || {};
  const imdb = item.imdb_id || item.imdb || p.Imdb || p.imdb || p.imdb_id || null;
  const tmdb = item.tmdb_id || item.tmdb || p.Tmdb || p.tmdb || p.tmdb_id || null;
  const tvdb = item.tvdb_id || item.tvdb || p.Tvdb || p.tvdb || p.tvdb_id || null;
  return {
    imdb: imdb ? String(imdb).replace(/^tt/i, "tt") : null,
    tmdb: tmdb ? String(tmdb) : null,
    tvdb: tvdb ? String(tvdb) : null
  };
}

function itemRecord(source, kind, item) {
  const silo = kind === "silo";
  const ids = providerIds(item);
  const typeRaw = String(item.type || item.Type || "").toLowerCase();
  const type = typeRaw === "movie" ? "movie" :
    (typeRaw === "series" || typeRaw === "tv" ? "series" :
    (typeRaw === "episode" ? "episode" : null));
  if (!type) return null;
  const title = item.title || item.Name || item.name || item.episode_title || "";
  if (!title) return null;
  const date = normalizeDate(item.release_date || item.releaseDate || item.PremiereDate || item.air_date || item.first_air_date);
  const poster = item.poster_url || item.poster || item.Poster || null;
  const backdrop = item.backdrop_url || item.backdrop || null;
  return {
    source,
    sourceItemId: String(item.content_id || item.Id || item.id || ""),
    type,
    title,
    year: Number(item.year || item.ProductionYear || (date && date.slice(0, 4))) || null,
    releaseDate: normalizeDate(item.release_date || item.PremiereDate || item.first_air_date),
    airDate: normalizeDate(item.air_date || item.AirDate || (type === "series" ? (item.last_air_date || item.last_episode_air_date) : null) || (type === "episode" ? (item.PremiereDate || item.release_date) : null)),
    seriesId: item.series_id || item.SeriesId || item.series_content_id || null,
    season: Number.isInteger(Number(item.season_number ?? item.ParentIndexNumber)) ? Number(item.season_number ?? item.ParentIndexNumber) : null,
    episode: Number.isInteger(Number(item.episode_number ?? item.IndexNumber)) ? Number(item.episode_number ?? item.IndexNumber) : null,
    ids,
    poster,
    backdrop,
    overview: item.overview || item.Overview || item.summary || "",
    payload: item
  };
}

async function siloLogin(cfg) {
  const base = cleanBase(cfg.serverUrl);
  const r = await fetch(base + "/api/v2/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: cfg.username, password: cfg.password })
  });
  if (!r.ok) throw new Error("Silo login failed (" + r.status + ")");
  const t = await r.json();
  if (!t.access_token || !t.refresh_token) throw new Error("Silo login response was incomplete");

  // If no profile ID was supplied, discover the account's profiles and use
  // its primary profile (falling back to the first available profile).
  let profileId = cfg.profileId || null;
  if (!profileId) {
    const profilesResponse = await fetch(base + "/api/v2/profiles", {
      headers: { authorization: "Bearer " + t.access_token }
    });
    if (!profilesResponse.ok) throw new Error("Silo profile discovery failed (" + profilesResponse.status + ")");
    const profilesData = await profilesResponse.json();
    const profiles = Array.isArray(profilesData.items) ? profilesData.items : [];
    const selected = profiles.find(profile => profile.is_primary) || profiles[0];
    if (!selected?.id) throw new Error("Silo returned no available profiles");
    profileId = selected.id;
  }

  let profileToken = null;
  if (cfg.pin) {
    const p = await fetch(base + "/api/v2/profiles/" + encodeURIComponent(profileId) + "/verify-pin", {
      method: "POST",
      headers: { authorization: "Bearer " + t.access_token, "content-type": "application/json" },
      body: JSON.stringify({ pin: String(cfg.pin) })
    });
    if (!p.ok) throw new Error("Silo profile PIN verification failed (" + p.status + ")");
    const v = await p.json();
    if (!v.valid || !v.profile_token) throw new Error("Silo rejected the profile PIN");
    profileToken = v.profile_token;
  }
  return {
    base,
    headers: {
      authorization: "Bearer " + t.access_token,
      "X-Profile-Id": String(profileId),
      ...(profileToken ? { "X-Profile-Token": profileToken } : {})
    }
  };
}

async function siloGet(session, path, params = {}) {
  const url = new URL(session.base + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const r = await fetch(url, { headers: session.headers });
  if (!r.ok) throw new Error("Silo request failed (" + r.status + ") " + path);
  return r.json();
}

async function refreshSilo(env, source, cfg, kind) {
  const session = await siloLogin(cfg);
  const state = await env.DB.prepare("SELECT refresh_generation FROM source_state WHERE source_id=?").bind(source).first();
  const generation = Number(state?.refresh_generation || 0) + 1;
  let count = 0;
  for (const type of ["movie", "series", "episode"]) {
    let cursor = null;
    let pages = 0;
    do {
      const data = await siloGet(session, "/api/v2/catalog", {
        source: "query", type, limit: PAGE_SIZE, cursor, image_size: "medium"
      });
      const items = Array.isArray(data) ? data : (data.items || []);
      const batch = [];
      for (const raw of items) {
        const row = itemRecord(source, kind, { ...raw, type: raw.type || type });
        if (row?.sourceItemId) batch.push(row);
      }
      await saveRows(env, batch, generation);
      count += batch.length;
      cursor = data.page?.next_cursor || null;
      pages++;
      if (!data.page?.has_more || !cursor) break;
      if (pages > 1000) throw new Error("Silo pagination safety limit reached");
    } while (true);
  }
  await promoteGeneration(env, source, "silo", generation, count);
}

async function jellyfinAuth(cfg) {
  const base = cleanBase(cfg.serverUrl);
  const r = await fetch(base + "/Users/AuthenticateByName", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Emby-Authorization": 'MediaBrowser Client="Unified Media Library", Device="Cloudflare Worker", DeviceId="unified-media-addon", Version="1.0.0"'
    },
    body: JSON.stringify({ Username: cfg.username, Pw: cfg.password })
  });
  if (!r.ok) throw new Error("Jellyfin login failed (" + r.status + ")");
  const data = await r.json();
  if (!data.AccessToken || !data.User?.Id) throw new Error("Jellyfin login response was incomplete");
  return { base, token: data.AccessToken, userId: data.User.Id };
}

async function jellyfinGet(session, path, params = {}) {
  const url = new URL(session.base + path);
  url.searchParams.set("api_key", session.token);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const r = await fetch(url, { headers: { "X-Emby-Token": session.token } });
  if (!r.ok) throw new Error("Jellyfin request failed (" + r.status + ") " + path);
  return r.json();
}

async function refreshJellyfin(env, source, cfg) {
  const session = await jellyfinAuth(cfg);
  const state = await env.DB.prepare("SELECT refresh_generation FROM source_state WHERE source_id=?").bind(source).first();
  const generation = Number(state?.refresh_generation || 0) + 1;
  let count = 0;
  for (const type of ["Movie", "Series"]) {
    let startIndex = 0;
    while (true) {
      const data = await jellyfinGet(session, "/Items", {
        userId: session.userId, includeItemTypes: type, recursive: true,
        fields: "ProviderIds,Overview,PremiereDate,ProductionYear,ParentIndexNumber,IndexNumber,SeriesId,ImageTags,BackdropImageTags",
        startIndex, limit: PAGE_SIZE
      });
      const items = data.Items || [];
      const rows = items.map(item => {
        const row = itemRecord(source, "jellyfin", item);
        if (row) {
          row.poster = item.ImageTags?.Primary ? session.base + "/Items/" + encodeURIComponent(item.Id) + "/Images/Primary?api_key=" + encodeURIComponent(session.token) : null;
          row.backdrop = item.BackdropImageTags?.[0] ? session.base + "/Items/" + encodeURIComponent(item.Id) + "/Images/Backdrop/0?api_key=" + encodeURIComponent(session.token) : null;
        }
        return row;
      }).filter(Boolean);
      await saveRows(env, rows, generation);
      count += rows.length;
      for (const show of items.filter(x => type === "Series")) {
        let epStart = 0;
        while (true) {
          const epData = await jellyfinGet(session, "/Shows/" + encodeURIComponent(show.Id) + "/Episodes", {
            userId: session.userId, fields: "ProviderIds,Overview,PremiereDate,ProductionYear,ParentIndexNumber,IndexNumber,SeriesId,ImageTags",
            startIndex: epStart, limit: PAGE_SIZE
          });
          const eps = (epData.Items || []).map(ep => {
            const row = itemRecord(source, "jellyfin", { ...ep, Type: "Episode", SeriesId: show.Id, series_id: show.Id });
            if (row) row.poster = ep.ImageTags?.Primary ? session.base + "/Items/" + encodeURIComponent(ep.Id) + "/Images/Primary?api_key=" + encodeURIComponent(session.token) : null;
            return row;
          }).filter(Boolean);
          await saveRows(env, eps, generation);
          count += eps.length;
          epStart += (epData.Items || []).length;
          if (!(epData.Items || []).length || (epData.Items || []).length < PAGE_SIZE || epStart >= Number(epData.TotalRecordCount || 0)) break;
        }
      }
      startIndex += items.length;
      if (!items.length || items.length < PAGE_SIZE || startIndex >= Number(data.TotalRecordCount || 0)) break;
    }
  }
  await promoteGeneration(env, source, "jellyfin", generation, count);
}

async function saveRows(env, rows, generation) {
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50).map(row => env.DB.prepare(
      `INSERT INTO source_items
      (source_id,source_item_id,item_type,title,year,release_date,air_date,series_source_item_id,season_number,episode_number,imdb_id,tmdb_id,tvdb_id,poster_url,backdrop_url,overview,payload_json,updated_at,generation)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id,source_item_id,generation) DO UPDATE SET
        item_type=excluded.item_type,title=excluded.title,year=excluded.year,
        release_date=excluded.release_date,air_date=excluded.air_date,
        series_source_item_id=excluded.series_source_item_id,
        season_number=excluded.season_number,episode_number=excluded.episode_number,
        imdb_id=excluded.imdb_id,tmdb_id=excluded.tmdb_id,tvdb_id=excluded.tvdb_id,
        poster_url=excluded.poster_url,backdrop_url=excluded.backdrop_url,
        overview=excluded.overview,payload_json=excluded.payload_json,updated_at=excluded.updated_at
      WHERE source_items.item_type IS NOT excluded.item_type
        OR source_items.title IS NOT excluded.title
        OR source_items.year IS NOT excluded.year
        OR source_items.release_date IS NOT excluded.release_date
        OR source_items.air_date IS NOT excluded.air_date
        OR source_items.series_source_item_id IS NOT excluded.series_source_item_id
        OR source_items.season_number IS NOT excluded.season_number
        OR source_items.episode_number IS NOT excluded.episode_number
        OR source_items.imdb_id IS NOT excluded.imdb_id
        OR source_items.tmdb_id IS NOT excluded.tmdb_id
        OR source_items.tvdb_id IS NOT excluded.tvdb_id
        OR source_items.poster_url IS NOT excluded.poster_url
        OR source_items.backdrop_url IS NOT excluded.backdrop_url
        OR source_items.overview IS NOT excluded.overview
        OR source_items.payload_json IS NOT excluded.payload_json`
    ).bind(
      row.source, row.sourceItemId, row.type, row.title, row.year, row.releaseDate, row.airDate,
      row.seriesId, row.season, row.episode, row.ids.imdb, row.ids.tmdb, row.ids.tvdb,
      row.poster, row.backdrop, row.overview, JSON.stringify(row.payload), new Date().toISOString(), generation
    ));
    await env.DB.batch(batch);
  }
}

async function promoteGeneration(env, source, kind, generation, count) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO source_state(source_id,source_kind,last_success_at,last_attempt_at,last_error,item_count,refresh_generation) VALUES(?,?,datetime('now'),datetime('now'),NULL,?,?) ON CONFLICT(source_id) DO UPDATE SET source_kind=excluded.source_kind,last_success_at=excluded.last_success_at,last_attempt_at=excluded.last_attempt_at,last_error=NULL,item_count=excluded.item_count,refresh_generation=excluded.refresh_generation")
      .bind(source, kind, count, generation),
    env.DB.prepare("DELETE FROM source_items WHERE source_id=? AND generation<>?").bind(source, generation)
  ]);
}

async function refreshOne(env, source, cfg) {
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO source_state(source_id,source_kind,last_attempt_at) VALUES(?,?,?) ON CONFLICT(source_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,last_error=NULL")
    .bind(source, cfg.type, now).run();
  try {
    if (cfg.type === "silo") await refreshSilo(env, source, cfg, "silo");
    else if (cfg.type === "jellyfin") await refreshJellyfin(env, source, cfg);
    else throw new Error("Unsupported source type");
  } catch (error) {
    await env.DB.prepare("UPDATE source_state SET last_attempt_at=?,last_error=? WHERE source_id=?")
      .bind(now, String(error?.message || error).slice(0, 500), source).run();
  }
}

// Full-library background indexing is deliberately disabled.
// The addon is being moved to Jellio+-style on-demand, paginated catalogue
// requests. Do not run the previous full-library scan from health, catalog,
// manual refresh, or the scheduled trigger.
async function refreshAll(_env) {
  return { disabled: true, reason: "On-demand catalogue implementation pending" };
}

function catalogId(row) {
  if (row.imdb_id) return row.imdb_id.startsWith("tt") ? row.imdb_id : "tt" + row.imdb_id;
  if (row.tmdb_id) return "tmdb:" + row.tmdb_id;
  if (row.tvdb_id) return "tvdb:" + row.tvdb_id;
  return "umla:" + row.source_id + ":" + row.source_item_id;
}

function dedupeKey(row) {
  if (row.imdb_id) return "imdb:" + row.imdb_id.replace(/^tt/i, "");
  if (row.tmdb_id) return "tmdb:" + row.tmdb_id;
  if (row.tvdb_id) return "tvdb:" + row.tvdb_id;
  return "title:" + row.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + ":" + (row.year || "");
}

async function readPageCache(env, key) {
  const row = await env.DB.prepare("SELECT value FROM addon_meta WHERE key=?").bind(key).first();
  if (!row?.value) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

async function writePageCache(env, key, value) {
  await env.DB.prepare("INSERT INTO addon_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(key, JSON.stringify(value)).run();
}

async function loadSourceWindow(env, source, cfg, type, targetCount) {
  const pageSize = 100;
  const wantedPages = Math.max(1, Math.ceil(targetCount / pageSize));
  const kind = cfg.type;
  // Do not authenticate to a source just to serve a fresh cached page.
  // A session is created lazily only when a page actually needs refreshing.
  let session = null;
  let loginAttempted = false;
  async function getSession() {
    if (!loginAttempted) {
      loginAttempted = true;
      try {
        session = kind === "silo" ? await siloLogin(cfg) : await jellyfinAuth(cfg);
      } catch (_) {
        session = null;
      }
    }
    return session;
  }

  const loaded = [];
  for (let pageIndex = 0; pageIndex < wantedPages; pageIndex++) {
    const cacheKey = "catalog-page:" + source + ":" + type + ":" + pageIndex;
    let cached = await readPageCache(env, cacheKey);
    const fresh = cached?.fetched_at && Date.now() - Date.parse(cached.fetched_at) < 1 * 60 * 60 * 1000;
    if (!fresh) {
      const activeSession = await getSession();
      if (activeSession) try {
        let session = activeSession;
        let page;
        if (kind === "silo") {
          let cursor = null;
          if (pageIndex > 0) {
            const previous = await readPageCache(env, "catalog-page:" + source + ":" + type + ":" + (pageIndex - 1));
            cursor = previous?.next_cursor || null;
            if (!cursor) break;
          }
          const params = {
            type, limit: pageSize, cursor, image_size: "medium",
            sort: type === "movie" ? "-release_date" : "-last_air_date"
          };
          const data = await siloGet(session, "/api/v2/catalog", params);
          const nextCursor = data.page?.next_cursor || data.next_cursor || null;
          page = {
            items: Array.isArray(data) ? data : (data.items || []),
            next_cursor: nextCursor,
            // A cursor is authoritative evidence that another Silo page exists.
            // Some server versions omit or misreport has_more while still
            // returning next_cursor.
            has_more: Boolean(nextCursor || data.page?.has_more || data.has_more)
          };
        } else {
          const data = await jellyfinGet(session, "/Items", {
            userId: session.userId, includeItemTypes: type === "movie" ? "Movie" : "Series",
            recursive: true, fields: "ProviderIds,Overview,PremiereDate,ProductionYear,DateLastMediaAdded,ImageTags,BackdropImageTags",
            sortBy: type === "movie" ? "PremiereDate" : "DateLastMediaAdded",
            sortOrder: "Descending", startIndex: pageIndex * pageSize, limit: pageSize
          });
          const jellyItems = (data.Items || []).map(raw => ({
            ...raw,
            _unified_poster: raw.ImageTags?.Primary ? session.base + "/Items/" + encodeURIComponent(raw.Id) + "/Images/Primary?api_key=" + encodeURIComponent(session.token) : null,
            _unified_backdrop: raw.BackdropImageTags?.[0] ? session.base + "/Items/" + encodeURIComponent(raw.Id) + "/Images/Backdrop/0?api_key=" + encodeURIComponent(session.token) : null
          }));
          page = { items: jellyItems, has_more: pageIndex * pageSize + jellyItems.length < (data.TotalRecordCount || 0) };
        }
        cached = { ...page, fetched_at: new Date().toISOString() };
        const rows = cached.items.map(raw => {
          const row = itemRecord(source, kind, { ...raw, type: raw.type || (type === "movie" ? "movie" : "series") });
          if (row && kind === "jellyfin") {
            row.poster = raw._unified_poster || (session && raw.ImageTags?.Primary ? session.base + "/Items/" + encodeURIComponent(raw.Id) + "/Images/Primary?api_key=" + encodeURIComponent(session.token) : null);
            row.backdrop = raw._unified_backdrop || (session && raw.BackdropImageTags?.[0] ? session.base + "/Items/" + encodeURIComponent(raw.Id) + "/Images/Backdrop/0?api_key=" + encodeURIComponent(session.token) : null);
            if (type === "series") row.airDate = normalizeDate(raw.LastEpisode?.PremiereDate || raw.DateLastMediaAdded || raw.PremiereDate);
          }
          if (row?.sourceItemId) return row;
          return null;
        }).filter(Boolean);
        // Create the parent row only when a source page is actually fetched.
        await env.DB.prepare("INSERT OR IGNORE INTO source_state(source_id,source_kind,refresh_generation) VALUES(?,?,1)")
          .bind(source, kind).run();
        await saveRows(env, rows, 1);
        cached.saved_to_db = true;
        await writePageCache(env, cacheKey, cached);
        const totalCached = await env.DB.prepare("SELECT COUNT(*) AS count FROM source_items WHERE source_id=? AND generation=1").bind(source).first();
        await env.DB.prepare(
          "INSERT INTO source_state(source_id,source_kind,last_success_at,last_attempt_at,last_error,item_count,refresh_generation) VALUES(?,?,datetime('now'),datetime('now'),NULL,?,1) ON CONFLICT(source_id) DO UPDATE SET source_kind=excluded.source_kind,last_success_at=excluded.last_success_at,last_attempt_at=excluded.last_attempt_at,last_error=NULL,item_count=excluded.item_count,refresh_generation=1"
        ).bind(source, kind, Number(totalCached?.count || 0)).run();
      } catch (error) {
        await env.DB.prepare(
          "INSERT INTO source_state(source_id,source_kind,last_attempt_at,last_error,refresh_generation) VALUES(?,?,datetime('now'),?,1) ON CONFLICT(source_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,last_error=excluded.last_error"
        ).bind(source, kind, String(error?.message || error).slice(0,500)).run();
        if (!cached) break;
      }
    }
    if (!cached) break;
    // Older cached Jellyfin pages were stored before artwork URLs were embedded
    // in the page cache. Recover their already-stored URLs once without logging
    // back into Jellyfin, then persist the enriched cache page.
    if (kind === "jellyfin" && !session && cached.items.some(raw => raw._unified_poster === undefined)) {
      const ids = cached.items.map(raw => String(raw.Id || raw.id || "")).filter(Boolean);
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(",");
        const artwork = await env.DB.prepare(
          "SELECT source_item_id,poster_url,backdrop_url FROM source_items WHERE source_id=? AND generation=1 AND source_item_id IN (" + placeholders + ")"
        ).bind(source, ...ids).all();
        const byId = new Map((artwork.results || []).map(row => [row.source_item_id, row]));
        cached.items = cached.items.map(raw => {
          const saved = byId.get(String(raw.Id || raw.id || ""));
          return { ...raw, _unified_poster: saved?.poster_url || null, _unified_backdrop: saved?.backdrop_url || null };
        });
        await writePageCache(env, cacheKey, cached);
      }
    }
    const rows = cached.items.map(raw => {
      const row = itemRecord(source, kind, { ...raw, type: raw.type || (type === "movie" ? "movie" : "series") });
      if (row && kind === "jellyfin") {
        row.poster = raw._unified_poster || (session && raw.ImageTags?.Primary ? session.base + "/Items/" + encodeURIComponent(raw.Id) + "/Images/Primary?api_key=" + encodeURIComponent(session.token) : row.poster);
        row.backdrop = raw._unified_backdrop || (session && raw.BackdropImageTags?.[0] ? session.base + "/Items/" + encodeURIComponent(raw.Id) + "/Images/Backdrop/0?api_key=" + encodeURIComponent(session.token) : row.backdrop);
        if (type === "series") row.airDate = normalizeDate(raw.LastEpisode?.PremiereDate || raw.DateLastMediaAdded || raw.PremiereDate);
      }
      return row;
    }).filter(row => row?.sourceItemId);
    // Older cache entries may predate the saved marker. Reconcile each such
    // page once, then leave D1 untouched on subsequent cache hits.
    if (!cached.saved_to_db) {
      await saveRows(env, rows, 1);
      cached.saved_to_db = true;
      await writePageCache(env, cacheKey, cached);
    }
    loaded.push(...rows);
    if (!cached.has_more) break;
  }
  return loaded;
}

async function getCatalog(env, type, skip = 0) {
  const configs = JSON.parse(env.SOURCES_CONFIG || "{}");
  const targetCount = Math.max(100, skip + 100);
  await Promise.all(SOURCES.filter(source => configs[source] && configs[source].enabled !== false)
    .map(source => loadSourceWindow(env, source, configs[source], type, targetCount).catch(() => [])));

  const resultCacheKey = "catalog-result:" + type + ":" + Math.floor(skip / 100);
  const cachedResult = await readPageCache(env, resultCacheKey);
  if (cachedResult?.fetched_at && Date.now() - Date.parse(cachedResult.fetched_at) < 5 * 60 * 1000) {
    return cachedResult.metas || [];
  }

  const rows = await env.DB.prepare(
    `WITH episode_dates AS (
      SELECT source_id,series_source_item_id,generation,MAX(air_date) AS latest_episode_date
      FROM source_items
      WHERE item_type='episode' AND generation=1 AND air_date IS NOT NULL
      GROUP BY source_id,series_source_item_id,generation
    ), active AS (
      SELECT i.*,
        CASE
          WHEN i.imdb_id IS NOT NULL AND i.imdb_id<>'' THEN 'imdb:' || lower(i.imdb_id)
          WHEN i.tmdb_id IS NOT NULL AND i.tmdb_id<>'' THEN 'tmdb:' || i.tmdb_id
          WHEN i.tvdb_id IS NOT NULL AND i.tvdb_id<>'' THEN 'tvdb:' || i.tvdb_id
          ELSE 'title:' || lower(trim(i.title)) || ':' || COALESCE(CAST(i.year AS TEXT),'')
        END AS dedupe_key,
        CASE WHEN ?='series' THEN COALESCE(ed.latest_episode_date,i.air_date)
             ELSE i.release_date END AS sort_date
      FROM source_items i
      LEFT JOIN episode_dates ed
        ON ed.source_id=i.source_id AND ed.series_source_item_id=i.source_item_id
       AND ed.generation=i.generation
      WHERE i.item_type=? AND i.generation=1
    ), ranked AS (
      SELECT active.*,
        ROW_NUMBER() OVER (
          PARTITION BY dedupe_key
          ORDER BY CASE source_id WHEN 'plexy' THEN 1 WHEN 'binge' THEN 2 ELSE 3 END,
                   CASE WHEN poster_url IS NOT NULL THEN 0 ELSE 1 END
        ) AS duplicate_rank
      FROM active
    )
    SELECT * FROM ranked WHERE duplicate_rank=1
    ORDER BY sort_date DESC, title COLLATE NOCASE ASC
    LIMIT 100 OFFSET ?`
  ).bind(type, type, Math.max(0, skip)).all();
  const metas = (rows.results || []).map(row => ({
    id: catalogId(row), type: type === "movie" ? "movie" : "series",
    name: row.title, year: row.year ? String(row.year) : undefined,
    poster: row.poster_url || undefined, background: row.backdrop_url || undefined,
    description: row.overview || undefined, releaseInfo: row.year ? String(row.year) : undefined
  }));
  await writePageCache(env, resultCacheKey, { fetched_at: new Date().toISOString(), metas });
  return metas;
}
async function ensureSeriesEpisodes(env, seriesRow, cfg) {
  const cacheKey = "series-episodes:" + seriesRow.source_id + ":" + seriesRow.source_item_id;
  const cached = await readPageCache(env, cacheKey);
  if (cached?.fetched_at && Date.now() - Date.parse(cached.fetched_at) < 24 * 60 * 60 * 1000) return;
  let session;
  if (cfg.type === "jellyfin") {
    session = await jellyfinAuth(cfg);
    const data = await jellyfinGet(session, "/Shows/" + encodeURIComponent(seriesRow.source_item_id) + "/Episodes", {
      userId: session.userId, fields: "ProviderIds,Overview,PremiereDate,ParentIndexNumber,IndexNumber,SeriesId,ImageTags",
      startIndex: 0, limit: 10000
    });
    const episodes = data.Items || [];
    const rows = episodes.map(raw => itemRecord(seriesRow.source_id, "jellyfin", raw)).filter(Boolean);
    await saveRows(env, rows, 1);
    await writePageCache(env, cacheKey, { fetched_at: new Date().toISOString(), count: rows.length });
    return;
  }

  session = await siloLogin(cfg);
  const seasonsData = await siloGet(session, "/api/v2/catalog/series/" + encodeURIComponent(seriesRow.source_item_id) + "/seasons");
  const seasons = Array.isArray(seasonsData) ? seasonsData : (seasonsData.items || seasonsData.seasons || []);
  const seasonNumbers = [...new Set(seasons.map(season => {
    const candidates = [season.season_number, season.seasonNumber, season.number, season.season, season.index, season.name, season.title];
    for (const value of candidates) {
      if (Number.isInteger(Number(value)) && String(value).trim() !== "") return Number(value);
      const match = String(value ?? "").match(/(?:season|series)\s*(\d+)/i);
      if (match) return Number(match[1]);
      if (/^specials?$/i.test(String(value ?? "").trim())) return 0;
    }
    return null;
  }).filter(value => value !== null))].slice(0, 40);
  const rows = [];
  for (const seasonNumber of seasonNumbers) {
    const data = await siloGet(session,
      "/api/v2/catalog/series/" + encodeURIComponent(seriesRow.source_item_id) + "/seasons/" + encodeURIComponent(String(seasonNumber)) + "/episodes");
    const episodes = Array.isArray(data) ? data : (data.items || data.episodes || []);
    for (const raw of episodes) {
      const row = itemRecord(seriesRow.source_id, "silo", {
        ...raw, type: "episode",
        series_id: raw.series_id || raw.series_content_id || seriesRow.source_item_id,
        season_number: raw.season_number ?? seasonNumber
      });
      if (row) rows.push(row);
    }
  }
  await saveRows(env, rows, 1);
  await writePageCache(env, cacheKey, { fetched_at: new Date().toISOString(), count: rows.length });
}

async function getMeta(env, type, id) {
  const local = id.match(/^umla:([^:]+):(.+)$/);
  const field = id.startsWith("tt") ? "imdb_id" : id.startsWith("tmdb:") ? "tmdb_id" : id.startsWith("tvdb:") ? "tvdb_id" : null;
  let rows;
  if (local) {
    rows = await env.DB.prepare("SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.source_id=? AND i.source_item_id=? AND i.item_type=? LIMIT 1").bind(local[1], local[2], type).all();
  } else if (field) {
    const value = id.startsWith("tmdb:") || id.startsWith("tvdb:") ? id.slice(id.indexOf(":") + 1) : id;
    rows = await env.DB.prepare(`SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.item_type=? AND i.${field}=? LIMIT 10`).bind(type, value).all();
  } else return null;
  const row = rows.results?.[0];
  if (!row) return null;
  if (type === "series") {
    const configs = JSON.parse(env.SOURCES_CONFIG || "{}");
    for (const seriesRow of (rows.results || [])) {
      const cfg = configs[seriesRow.source_id];
      if (!cfg) continue;
      try { await ensureSeriesEpisodes(env, seriesRow, cfg); } catch (_) { /* Keep cached episode metadata if a source is offline. */ }
    }
  }
  const meta = {
    id, type, name: row.title, year: row.year ? String(row.year) : undefined,
    poster: row.poster_url || undefined, background: row.backdrop_url || undefined,
    description: row.overview || undefined, releaseInfo: row.year ? String(row.year) : undefined
  };
  if (type === "series") {
    const episodePages = await Promise.all((rows.results || []).map(series =>
      env.DB.prepare(
        "SELECT * FROM source_items WHERE source_id=? AND series_source_item_id=? AND item_type='episode' AND generation=(SELECT refresh_generation FROM source_state WHERE source_id=?) ORDER BY season_number,episode_number"
      ).bind(series.source_id, series.source_item_id, series.source_id).all()
    ));
    const allEpisodes = episodePages.flatMap(page => page.results || []);
    const episodesById = new Map();
    for (const ep of allEpisodes) {
      const episodeId = ep.imdb_id ? "umep:imdb:" + ep.imdb_id :
        ep.tmdb_id ? "umep:tmdb:" + ep.tmdb_id :
        ep.tvdb_id ? "umep:tvdb:" + ep.tvdb_id :
        ep.air_date ? "umep:match:" + encodeURIComponent(ep.title.toLowerCase().trim() + "|" + ep.air_date) :
        "umep:src:" + ep.source_id + ":" + ep.source_item_id;
      if (!episodesById.has(episodeId)) episodesById.set(episodeId, ep);
    }
    meta.videos = [...episodesById.entries()]
      .sort((a,b) => (a[1].season_number ?? 0) - (b[1].season_number ?? 0) || (a[1].episode_number ?? 0) - (b[1].episode_number ?? 0))
      .map(([episodeId, ep]) => ({
        id: episodeId, title: ep.title, season: ep.season_number ?? 0,
        episode: ep.episode_number ?? 0, released: ep.air_date || undefined
      }));
  }
  return meta;
}

async function getStreams(env, type, id) {
  let rows;
  if (type === "series" && id.startsWith("umep:")) {
    const p = id.split(":");
    if (p[1] === "src" && p.length >= 4) {
      rows = await env.DB.prepare("SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.source_id=? AND i.source_item_id=? AND i.item_type='episode' LIMIT 1").bind(p[2], p.slice(3).join(":")).all();
    } else if (p[1] === "match") {
      const parts = decodeURIComponent(p.slice(2).join(":")).split("|");
      if (parts.length !== 2 || !parts[1]) return [];
      rows = await env.DB.prepare("SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.item_type='episode' AND lower(trim(i.title))=? AND i.air_date=? LIMIT 10").bind(parts[0], parts[1]).all();
    } else if (["imdb","tmdb","tvdb"].includes(p[1])) {
      const field = p[1] === "imdb" ? "imdb_id" : p[1] === "tmdb" ? "tmdb_id" : "tvdb_id";
      rows = await env.DB.prepare(`SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.item_type='episode' AND i.${field}=? LIMIT 10`).bind(p.slice(2).join(":")).all();
    } else return [];
  } else {
    const local = id.match(/^umla:([^:]+):(.+)$/);
    const field = id.startsWith("tt") ? "imdb_id" : id.startsWith("tmdb:") ? "tmdb_id" : id.startsWith("tvdb:") ? "tvdb_id" : null;
    if (local) {
      rows = await env.DB.prepare("SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.source_id=? AND i.source_item_id=? AND i.item_type='movie' LIMIT 1").bind(local[1], local[2]).all();
    } else if (field && type === "movie") {
      const value = id.startsWith("tmdb:") || id.startsWith("tvdb:") ? id.slice(id.indexOf(":") + 1) : id;
      rows = await env.DB.prepare(`SELECT i.* FROM source_items i JOIN source_state s ON s.source_id=i.source_id AND s.refresh_generation=i.generation WHERE i.${field}=? AND i.item_type='movie' LIMIT 10`).bind(value).all();
    } else return [];
  }
  const streams = [];
  const configs = JSON.parse(env.SOURCES_CONFIG || "{}");
  for (const row of rows.results || []) {
    const cfg = configs[row.source_id];
    if (!cfg) continue;
    try {
      if (cfg.type === "jellyfin") {
        const session = await jellyfinAuth(cfg);
        const url = new URL(session.base + "/Videos/" + encodeURIComponent(row.source_item_id) + "/stream");
        url.searchParams.set("static", "true");
        url.searchParams.set("api_key", session.token);
        streams.push({ name: row.source_id, title: row.source_id.toUpperCase(), url: url.toString() });
      } else if (cfg.type === "silo") {
        const session = await siloLogin(cfg);
        const detail = await siloGet(session, "/api/v2/catalog/items/" + encodeURIComponent(row.source_item_id));
        const versions = detail.versions || detail.playback_variants?.flatMap(v => (v.parts || []).flatMap(p => p.versions || [])) || [];
        const file = versions.find(v => v.file_id || v.media_file_id);
        const fileId = file?.file_id || file?.media_file_id;
        if (!fileId) continue;
        const linkRes = await fetch(session.base + "/api/v2/direct-download/links", {
          method: "POST", headers: { ...session.headers, "content-type": "application/json" },
          body: JSON.stringify({ file_id: String(fileId) })
        });
        if (!linkRes.ok) continue;
        const link = await linkRes.json();
        if (link.url) streams.push({ name: row.source_id, title: row.source_id.toUpperCase(), url: link.url });
      }
    } catch (_) { /* One source failing must not suppress other sources. */ }
  }
  return streams;
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization" } });
    if (url.pathname === "/manifest.json") return json({
      id: "org.unifiedmedia.library", version: "0.1.0", name: "Unified Media Library",
      description: "Combined Plexy, Binge and Void libraries",
      resources: ["catalog", "meta", "stream"], types: ["movie", "series"],
      catalogs: [
        { type: "movie", id: "unified_movies", name: "Movies", extra: [{ name: "skip", isRequired: false }] },
        { type: "series", id: "unified_tv", name: "TV Shows", extra: [{ name: "skip", isRequired: false }] }
      ],
      idPrefixes: ["tt", "tmdb:", "tvdb:", "umla:", "umep:"]
    });
    if (url.pathname === "/health") {
      let configs = {};
      let configError = null;
      try {
        configs = JSON.parse(env.SOURCES_CONFIG || "{}");
      } catch (error) {
        configError = "SOURCES_CONFIG is not valid JSON";
      }
      const configuredSources = SOURCES.filter(source => configs[source] && configs[source].enabled !== false);
      const states = await env.DB.prepare("SELECT source_id,last_success_at,last_attempt_at,last_error,item_count FROM source_state ORDER BY source_id").all();
      const sourceStates = states.results || [];
      
      return json({
        ok: !configError,
        config_valid: !configError,
        configured_sources: configuredSources,
        config_error: configError,
        refresh_started: false,
        sources: sourceStates
      });
    }
    if (url.pathname === "/admin/refresh" && request.method === "POST") {
      if (!env.REFRESH_TOKEN || request.headers.get("authorization") !== "Bearer " + env.REFRESH_TOKEN) return json({ error: "Unauthorized" }, 401);
      return json({ error: "Full-library refresh is disabled. Catalogue pages are fetched on demand." }, 410);
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "catalog" && parts.length >= 3) {
      const type = parts[2].replace(/\.json$/, "") === "unified_movies" ? "movie" : parts[2].replace(/\.json$/, "") === "unified_tv" ? "series" : null;
      if (!type) return json({ metas: [] });
      // Stremio sends catalog extras in the path (for example
      // /catalog/movie/unified_movies/skip=100.json), not as query params.
      // Accept both forms for compatibility with other clients.
      const extraSegment = parts[3] ? parts[3].replace(/\.json$/, "") : "";
      const pathExtras = new URLSearchParams(extraSegment);
      const skipValue = url.searchParams.get("skip") ?? pathExtras.get("skip") ?? "0";
      const parsedSkip = Number(skipValue);
      const skip = Number.isFinite(parsedSkip) && parsedSkip > 0 ? Math.floor(parsedSkip) : 0;
      const metas = await getCatalog(env, type, skip);
      
      return json({ metas });
    }
    if (parts[0] === "meta" && parts.length >= 3) {
      const type = parts[1] === "movie" ? "movie" : "series";
      const meta = await getMeta(env, type, decodeURIComponent(parts[2].replace(/\.json$/, "")));
      return json({ meta: meta || undefined });
    }
    if (parts[0] === "stream" && parts.length >= 3) {
      const type = parts[1] === "movie" ? "movie" : "series";
      const id = decodeURIComponent(parts[2].replace(/\.json$/, ""));
      return json({ streams: await getStreams(env, type, id) });
    }
    return json({ error: "Not found" }, 404);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(refreshAll(env));
  }
};
