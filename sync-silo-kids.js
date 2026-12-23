import fs from "node:fs";
import path from "node:path";

const SILO_BASE_URL = required("SILO_BASE_URL").replace(/\/+$/, "");
const SILO_USERNAME = required("SILO_USERNAME");
const SILO_PASSWORD = required("SILO_PASSWORD");
const SILO_PROFILE_PIN = process.env.SILO_PROFILE_PIN || "";
const TMDB_API_KEY = required("TMDB_API_KEY");
const PAGE_SIZE = 100;
const SILO_PAGE_DELAY_MS = 300;
const TMDB_CONCURRENCY = 3;
const TMDB_DELAY_MS = 200;
const TV_AIR_DATE_CACHE_PATH = "./cache/tmdb-tv-air-dates.json";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing GitHub Actions secret: ${name}`);
  return value;
}

async function siloApi(apiPath, { method = "GET", token, profileId, profileToken, body } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (profileId) headers["X-Profile-Id"] = profileId;
  if (profileToken) headers["X-Profile-Token"] = profileToken;

  const response = await fetch(`${SILO_BASE_URL}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch {}

  if (!response.ok) {
    const detail = data?.detail || data?.message || data?.title || `HTTP ${response.status}`;
    throw new Error(`Silo ${method} ${apiPath} failed: ${detail}`);
  }
  return data;
}

async function tmdbApi(apiPath, attempt = 0) {
  const separator = apiPath.includes("?") ? "&" : "?";
  const url = `https://api.themoviedb.org/3${apiPath}${separator}api_key=${TMDB_API_KEY}&language=en-US`;
  const response = await fetch(url);

  if ((response.status === 429 || response.status >= 500) && attempt < 4) {
    const retryAfter = Number(response.headers.get("retry-after")) || (2 ** attempt);
    await new Promise(resolve => setTimeout(resolve, Math.min(retryAfter * 1000, 15000)));
    return tmdbApi(apiPath, attempt + 1);
  }
  if (!response.ok) return null;
  return response.json();
}

function norm(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function signInToSilo() {
  console.log("Signing in to Silo...");
  const session = await siloApi("/api/v2/auth/login", {
    method: "POST",
    body: { username: SILO_USERNAME, password: SILO_PASSWORD }
  });
  if (!session.access_token) throw new Error("Silo login did not return an access token.");
  const token = session.access_token;

  const profiles = await siloApi("/api/v2/profiles", { token });
  const list = profiles.items || [];
  if (!list.length) throw new Error("Silo returned no profiles for this account.");

  let profile = list.find(p => p.is_primary);
  if (!profile && list.length === 1) profile = list[0];
  if (!profile) throw new Error("Multiple Silo profiles were returned and none was marked primary.");

  let profileToken;
  if (profile.has_pin) {
    if (!SILO_PROFILE_PIN) throw new Error("This profile requires a PIN. Add SILO_PROFILE_PIN to GitHub Actions secrets.");
    const verified = await siloApi(`/api/v2/profiles/${encodeURIComponent(profile.id)}/verify-pin`, {
      method: "POST",
      token,
      body: { pin: SILO_PROFILE_PIN }
    });
    if (!verified.valid || !verified.profile_token) throw new Error("Silo profile PIN verification failed.");
    profileToken = verified.profile_token;
  }

  return { token, profileId: profile.id, profileToken };
}

async function getKidsLibraries(auth) {
  const response = await siloApi("/api/v2/user/libraries", auth);
  const libraries = response.items || [];
  const movies = libraries.find(lib => norm(lib.name) === "movieskids");
  const tv = libraries.find(lib => norm(lib.name) === "tvshowskids");
  if (!movies || !tv) {
    throw new Error("Could not find both Movies-Kids and TV Shows - Kids libraries for this profile.");
  }
  return { movies, tv };
}

async function readLibrary(library, auth) {
  const items = [];
  let cursor;
  let pageNumber = 0;

  do {
    const query = {
      source: "query",
      scope: "library",
      library_id: library.id,
      limit: PAGE_SIZE,
      sort: "title",
      order: "asc",
      skip_total: true
    };
    if (cursor) query.cursor = cursor;

    const page = await siloApi("/api/v2/catalog/query", {
      method: "POST",
      ...auth,
      body: query
    });
    items.push(...(page.items || []));
    cursor = page.page?.next_cursor;
    pageNumber++;
    console.log(`${library.name}: page ${pageNumber}, ${page.items?.length || 0} entries (total ${items.length})`);
    if (pageNumber > 1000) throw new Error("Silo pagination safety limit reached.");
    // Keep requests serial and gently spaced so the catalog sync stays low-impact.
    if (cursor) await new Promise(resolve => setTimeout(resolve, SILO_PAGE_DELAY_MS));
  } while (cursor);

  return items;
}

async function mapConcurrent(items, worker, concurrency = TMDB_CONCURRENCY) {
  const output = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try {
        output[index] = await worker(items[index], index);
      } catch (error) {
        console.warn(`TMDB lookup failed for ${items[index]?.title || "unknown title"}: ${error.message}`);
        output[index] = null;
      }
      await new Promise(resolve => setTimeout(resolve, TMDB_DELAY_MS));
    }
  });
  await Promise.all(workers);
  return output;
}

function tvAirDateCacheKey(item) {
  if (item.tmdb_id) return `tmdb:${item.tmdb_id}`;
  if (item.imdb_id) return `imdb:${item.imdb_id}`;
  if (item.tvdb_id) return `tvdb:${item.tvdb_id}`;
  return null;
}

async function getTmdbTvAirDate(item) {
  // /find returns the matching TV series ID, not the full series details.
  // Fetch /tv/{id} afterward because last_episode_to_air is only available
  // on the TV details response.
  const readDetailsDate = async tmdbId => {
    if (!tmdbId) return null;
    const details = await tmdbApi(`/tv/${encodeURIComponent(tmdbId)}`);
    const date = details?.last_episode_to_air?.air_date;
    return date && Number.isFinite(Date.parse(date)) ? date : null;
  };

  // Try the supplied TMDB ID first, then resolve alternate external IDs.
  const directDate = await readDetailsDate(item.tmdb_id);
  if (directDate) return directDate;

  for (const [externalId, source] of [
    [item.imdb_id, "imdb_id"],
    [item.tvdb_id, "tvdb_id"]
  ]) {
    if (!externalId) continue;
    const found = await tmdbApi(`/find/${encodeURIComponent(externalId)}?external_source=${source}`);
    const match = found?.tv_results?.[0];
    const date = await readDetailsDate(match?.id);
    if (date) return date;
  }

  return null;
}

async function addTmdbFallbackAirDates(shows) {
  let cache = {};
  if (fs.existsSync(TV_AIR_DATE_CACHE_PATH)) {
    try {
      cache = JSON.parse(fs.readFileSync(TV_AIR_DATE_CACHE_PATH, "utf8"));
    } catch {
      console.warn("Could not read TMDB TV air-date cache; missing dates will be looked up again.");
    }
  }

  const missingDates = shows.filter(item => !Number.isFinite(Date.parse(item.last_air_date || "")) && tvAirDateCacheKey(item));
  const now = Date.now();
  const refreshAfterMs = 7 * 24 * 60 * 60 * 1000;
  const uncached = missingDates.filter(item => {
    const entry = cache[tvAirDateCacheKey(item)];
    const checkedAt = typeof entry === "object" ? Date.parse(entry.checked_at || "") : 0;
    return !entry || !entry.date || !Number.isFinite(checkedAt) || now - checkedAt >= refreshAfterMs;
  });
  console.log(`Kids TV TMDB fallback: ${missingDates.length} shows need a fallback date; ${uncached.length} require a TMDB lookup, ${missingDates.length - uncached.length} use cached dates.`);

  const dates = await mapConcurrent(uncached, item => getTmdbTvAirDate(item));
  for (let index = 0; index < uncached.length; index++) {
    const key = tvAirDateCacheKey(uncached[index]);
    if (key && dates[index]) cache[key] = { date: dates[index], checked_at: new Date().toISOString() };
  }

  fs.mkdirSync(path.dirname(TV_AIR_DATE_CACHE_PATH), { recursive: true });
  fs.writeFileSync(TV_AIR_DATE_CACHE_PATH, JSON.stringify(cache, null, 2) + "\n");

  let fallbackCount = 0;
  const unresolved = [];
  for (const item of missingDates) {
    const entry = cache[tvAirDateCacheKey(item)];
    const date = typeof entry === "string" ? entry : entry?.date;
    if (date && Number.isFinite(Date.parse(date))) {
      item._tmdb_last_air_date = date;
      fallbackCount++;
    } else {
      unresolved.push({
        title: item.title || "Untitled",
        tmdb_id: item.tmdb_id || null,
        imdb_id: item.imdb_id || null,
        tvdb_id: item.tvdb_id || null
      });
    }
  }
  console.log(`Kids TV TMDB fallback supplied dates for ${fallbackCount} shows.`);
  if (unresolved.length) {
    console.log("Kids TV shows still missing dates after TMDB fallback:", JSON.stringify(unresolved, null, 2));
  }
}

async function getTmdbArtwork(item, type) {
  let result = null;
  if (item.tmdb_id) {
    result = await tmdbApi(`/${type}/${encodeURIComponent(item.tmdb_id)}`);
  }
  if (!result && item.imdb_id) {
    const found = await tmdbApi(`/find/${encodeURIComponent(item.imdb_id)}?external_source=imdb_id`);
    const matches = type === "movie" ? found?.movie_results : found?.tv_results;
    result = matches?.[0] || null;
  }
  if (!result && item.tvdb_id) {
    const found = await tmdbApi(`/find/${encodeURIComponent(item.tvdb_id)}?external_source=tvdb_id`);
    const matches = type === "movie" ? found?.movie_results : found?.tv_results;
    result = matches?.[0] || null;
  }
  return {
    poster: result?.poster_path ? `https://image.tmdb.org/t/p/w500${result.poster_path}` : null,
    background: result?.backdrop_path ? `https://image.tmdb.org/t/p/original${result.backdrop_path}` : null,
    tmdbId: result?.id || (item.tmdb_id ? Number(item.tmdb_id) : null)
  };
}
async function getTmdbTvEpisodeMetadata(item) {
  let tmdbId = item.tmdb_id ? String(item.tmdb_id) : null;

  // Resolve a missing TMDB ID through the show's exact external IDs.
  if (!tmdbId) {
    for (const [externalId, source] of [
      [item.imdb_id, "imdb_id"],
      [item.tvdb_id, "tvdb_id"]
    ]) {
      if (!externalId) continue;
      const found = await tmdbApi(`/find/${encodeURIComponent(externalId)}?external_source=${source}`);
      const match = found?.tv_results?.[0];
      if (match?.id) {
        tmdbId = String(match.id);
        break;
      }
    }
  }
  if (!tmdbId) return null;

  const details = await tmdbApi(`/tv/${encodeURIComponent(tmdbId)}`);
  if (!details) return null;

  const seasons = Array.isArray(details.seasons) ? details.seasons : [];
  const episodes = [];
  for (const season of seasons) {
    const seasonNumber = Number(season.season_number);
    if (!Number.isFinite(seasonNumber)) continue;
    const seasonData = await tmdbApi(`/tv/${encodeURIComponent(tmdbId)}/season/${seasonNumber}`);
    for (const ep of (seasonData?.episodes || [])) {
      episodes.push({
        id: ep.id || null,
        name: ep.name || "",
        overview: ep.overview || "",
        air_date: ep.air_date || null,
        season_number: Number(ep.season_number ?? seasonNumber),
        episode_number: Number(ep.episode_number),
        runtime: ep.runtime ?? null,
        still_path: ep.still_path || null,
        vote_average: ep.vote_average ?? null
      });
    }
  }

  return {
    tmdb_id: tmdbId,
    seasons: seasons.map(season => ({
      season_number: Number(season.season_number),
      name: season.name || "",
      overview: season.overview || "",
      air_date: season.air_date || null,
      episode_count: Number(season.episode_count || 0),
      poster_path: season.poster_path || null
    })),
    episodes
  };
}

function toStremioVideos(item, episodeMetadata) {
  if (!episodeMetadata || !Array.isArray(episodeMetadata.episodes)) return [];
  const seriesId = stremioId(item);
  return episodeMetadata.episodes
    .filter(ep => Number.isFinite(ep.season_number) && Number.isFinite(ep.episode_number))
    .map(ep => ({
      id: `${seriesId}:${ep.season_number}:${ep.episode_number}`,
      title: ep.name || `Episode ${ep.episode_number}`,
      released: ep.air_date || undefined,
      season: ep.season_number,
      episode: ep.episode_number,
      overview: ep.overview || undefined,
      thumbnail: ep.still_path
        ? `https://image.tmdb.org/t/p/w500${ep.still_path}`
        : undefined,
      runtime: ep.runtime ?? undefined
    }));
}

function stremioId(item) {
  if (item.imdb_id) return item.imdb_id;
  if (item.tmdb_id) return `tmdb:${item.tmdb_id}`;
  if (item.tvdb_id) return `tvdb:${item.tvdb_id}`;
  return item.content_id ? `silo:${item.content_id}` : null;
}

function safeFileName(id) {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, "_");
}

async function buildCatalog(items, type, outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.mkdirSync(`./meta/${type}`, { recursive: true });

  // Reuse artwork from the last successful catalog build. Only new items or
  // items without a cached poster need another TMDB lookup.
  let previousMetas = [];
  if (fs.existsSync(outputPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(outputPath, "utf8"));
      previousMetas = Array.isArray(previous.metas) ? previous.metas : [];
    } catch {
      console.warn(`Could not read previous ${type} catalog cache; artwork will be refreshed.`);
    }
  }
  const cachedById = new Map(previousMetas.map(meta => [meta.id, meta]));
  const lookupItems = items.filter(item => {
    const id = stremioId(item);
    return id && !cachedById.get(id)?.poster;
  });

  console.log(`${type}: ${items.length} entries; ${lookupItems.length} need TMDB artwork lookup, ${items.length - lookupItems.length} can use cached artwork.`);
  const lookedUpArtwork = await mapConcurrent(lookupItems, item => getTmdbArtwork(item, type));
  const lookupById = new Map();
  for (let index = 0; index < lookupItems.length; index++) {
    const id = stremioId(lookupItems[index]);
    if (id) lookupById.set(id, lookedUpArtwork[index]);
  }

  // Store source-independent TMDB season/episode metadata in each series detail file.
  // A seven-day cache prevents thousands of repeat requests on every daily sync.
  const seriesItems = type === "series" ? items : [];
  let episodeCache = {};
  const episodeCachePath = "./cache/tmdb-tv-episodes.json";
  if (type === "series" && fs.existsSync(episodeCachePath)) {
    try {
      episodeCache = JSON.parse(fs.readFileSync(episodeCachePath, "utf8"));
    } catch {
      console.warn("Could not read TMDB TV episode cache; episode metadata will be refreshed.");
    }
  }
  const cacheMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const needsEpisodeLookup = seriesItems.filter(item => {
    const key = item.tmdb_id ? `tmdb:${item.tmdb_id}` : (item.imdb_id ? `imdb:${item.imdb_id}` : (item.tvdb_id ? `tvdb:${item.tvdb_id}` : null));
    const cached = key ? episodeCache[key] : null;
    const checkedAt = Date.parse(cached?.checked_at || "");
    return !cached || !Number.isFinite(checkedAt) || now - checkedAt >= cacheMaxAgeMs;
  });
  console.log(`Kids TV episode metadata: ${needsEpisodeLookup.length} of ${seriesItems.length} shows need a TMDB refresh; the rest use the seven-day cache.`);
  const refreshedEpisodeMetadata = await mapConcurrent(
    needsEpisodeLookup,
    item => getTmdbTvEpisodeMetadata(item),
    3
  );
  for (let index = 0; index < needsEpisodeLookup.length; index++) {
    const item = needsEpisodeLookup[index];
    const key = item.tmdb_id ? `tmdb:${item.tmdb_id}` : (item.imdb_id ? `imdb:${item.imdb_id}` : (item.tvdb_id ? `tvdb:${item.tvdb_id}` : null));
    if (key) {
      episodeCache[key] = {
        checked_at: new Date().toISOString(),
        data: refreshedEpisodeMetadata[index] || null
      };
    }
  }
  if (type === "series") {
    fs.mkdirSync(path.dirname(episodeCachePath), { recursive: true });
    fs.writeFileSync(episodeCachePath, JSON.stringify(episodeCache, null, 2) + "\\n");
  }
  const episodeMetadataById = new Map();
  for (const item of seriesItems) {
    const key = item.tmdb_id ? `tmdb:${item.tmdb_id}` : (item.imdb_id ? `imdb:${item.imdb_id}` : (item.tvdb_id ? `tvdb:${item.tvdb_id}` : null));
    episodeMetadataById.set(item, key ? episodeCache[key]?.data || null : null);
  }
  const withEpisodeMetadata = [...episodeMetadataById.values()].filter(data => data?.episodes?.length).length;
  if (type === "series") {
    console.log(`Kids TV episode metadata: ${withEpisodeMetadata} of ${seriesItems.length} shows have TMDB episode lists.`);
  }

  const metas = [];
  let posterCount = 0;
  let backdropCount = 0;
  let noExternalId = 0;

  for (const item of items) {
    const id = stremioId(item);
    if (!id) continue;
    const cached = cachedById.get(id);
    const fresh = lookupById.get(id);
    const art = {
      poster: cached?.poster || fresh?.poster || null,
      background: cached?.background || fresh?.background || null,
      tmdbId: item.tmdb_id || cached?.tmdb_id || fresh?.tmdbId || null
    };

    if (!item.imdb_id && !item.tmdb_id && !item.tvdb_id) noExternalId++;
    if (art.poster) posterCount++;
    if (art.background) backdropCount++;

    const meta = {
      id,
      type,
      name: item.title || "Untitled",
      description: item.overview || "",
      poster: art.poster,
      background: art.background,
      releaseInfo: item.year ? String(item.year) : (item.release_date || item.first_air_date || ""),
      genres: Array.isArray(item.genres) ? item.genres : [],
      imdb_id: item.imdb_id || null,
      imdb: item.imdb_id || null,
      tmdb_id: item.tmdb_id || art.tmdbId || null,
      tvdb_id: item.tvdb_id || null
    };

    metas.push(meta);

    // Keep detailed season/episode metadata out of the lightweight catalog list.
    // The generic seasons/episodes fields are app-independent; videos is the
    // Stremio-compatible adapter generated from the same TMDB source data.
    const detailMeta = { ...meta };
    if (type === "series") {
      const episodeMetadata = episodeMetadataById.get(item);
      if (episodeMetadata) {
        detailMeta.seasons = episodeMetadata.seasons || [];
        detailMeta.episodes = episodeMetadata.episodes || [];
        const videos = toStremioVideos(item, episodeMetadata);
        if (videos.length) detailMeta.videos = videos;
      }
    }

    fs.writeFileSync(
      `./meta/${type}/${safeFileName(id)}.json`,
      JSON.stringify({ meta: detailMeta }, null, 2)
    );
  }

  // Remove metadata JSON files for titles no longer present in this library.
  // Only files in this generated type folder are considered.
  const metaDirectory = `./meta/${type}`;
  const currentMetaFiles = new Set(metas.map(meta => `${safeFileName(meta.id)}.json`));
  for (const fileName of fs.readdirSync(metaDirectory)) {
    if (fileName.endsWith(".json") && !currentMetaFiles.has(fileName)) {
      fs.unlinkSync(path.join(metaDirectory, fileName));
      console.log(`${type}: removed stale metadata file ${fileName}`);
    }
  }

  fs.writeFileSync(outputPath, JSON.stringify({ metas }, null, 2));
  console.log(`${type}: saved ${metas.length} items; TMDB posters ${posterCount}; backdrops ${backdropCount}; no IMDb/TMDB/TVDB ID ${noExternalId}.`);
}

async function main() {
  const auth = await signInToSilo();
  console.log("Silo sign-in and profile verification succeeded.");

  const libraries = await getKidsLibraries(auth);
  console.log(`Using Silo libraries: ${libraries.movies.name} and ${libraries.tv.name}.`);

  // Read one library at a time: never run Silo catalog pagination in parallel.
  const movieItems = await readLibrary(libraries.movies, auth);
  const tvItems = await readLibrary(libraries.tv, auth);

  const movies = movieItems.filter(item => item.type === "movie");
  const shows = tvItems.filter(item => item.type === "series");

  // Sort newest releases first using the full release date when available.
  // Fall back to the release year; titles without a usable date go last.
  const movieReleaseTime = item => {
    if (item.release_date) {
      const timestamp = Date.parse(item.release_date);
      if (Number.isFinite(timestamp)) return timestamp;
    }
    const year = Number(item.year);
    return Number.isFinite(year) && year > 0
      ? Date.UTC(year, 0, 1)
      : null;
  };

  movies.sort((a, b) => {
    const dateA = movieReleaseTime(a);
    const dateB = movieReleaseTime(b);
    if (dateA === null && dateB === null) return 0;
    if (dateA === null) return 1;
    if (dateB === null) return -1;
    return dateB - dateA;
  });

  // Fill missing Silo episode dates from TMDB, using a committed cache.
  await addTmdbFallbackAirDates(shows);

  // Sort only the generated Kids TV list locally. Use Silo's per-series
  // last_air_date metadata when present, then the TMDB fallback date.
  // This sort is local and never sends a sort preference to Silo.
  const availableEpisodeDate = item => {
    const value = item.last_air_date || item._tmdb_last_air_date || "";
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? timestamp : null;
  };

  shows.sort((a, b) => {
    const dateA = availableEpisodeDate(a);
    const dateB = availableEpisodeDate(b);
    if (dateA === null && dateB === null) return String(a.title || "").localeCompare(String(b.title || ""));
    if (dateA === null) return 1;
    if (dateB === null) return -1;
    return dateB - dateA;
  });

  console.log(`Silo returned ${movies.length} movies and ${shows.length} TV series.`);
  console.log("Kids TV local sort: Silo last_air_date first, TMDB fallback for missing dates; newest first.");
  await Promise.all([
    buildCatalog(movies, "movie", "./catalog/movie/kids_movies.json"),
    buildCatalog(shows, "series", "./catalog/series/kids_tv.json")
  ]);

  // Remove the old generated New Kids Releases catalog so it is no longer published.
  const oldCatalog = "./catalog/movie/kids_new_releases.json";
  if (fs.existsSync(oldCatalog)) fs.unlinkSync(oldCatalog);
  console.log("Silo Kids Movies and Kids TV catalogs generated successfully.");
}

main().catch(error => {
  console.error(`Kids catalog build failed: ${error.message}`);
  process.exitCode = 1;
});
