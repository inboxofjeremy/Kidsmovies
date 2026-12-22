
import fs from "fs";
import path from "path";

// ===============================
// CONFIG
// ===============================
const TMDB_KEY = process.env.TMDB_API_KEY || "944017b839d3c040bdd2574083e4c1bc";
const MAX_PAGES = 500;
const TMDB_CONCURRENCY = 8;
const MIN_VOTE_COUNT = 1;
const MIN_RUNTIME_MINUTES = 40;

// Only scan movies released within the last 5 years
const FIVE_YEARS_AGO = new Date();
FIVE_YEARS_AGO.setFullYear(FIVE_YEARS_AGO.getFullYear() - 5);
const RELEASE_DATE_START = FIVE_YEARS_AGO.toISOString().slice(0, 10);

// Strict Certification Whitelist (Movie + TV)
const ALLOWED_KIDS_CERTIFICATIONS = new Set([
  "G",
  "PG",
  "TV-Y",
  "TV-Y7",
  "TV-Y7-FV",
  "TV-G",
  "TV-PG"
]);

// Excluded adult/mature genres
const EXCLUDED_ADULT_GENRES = [99, 36, 80, 10752, 27, 53];

// ===============================
// DATE HELPERS
// ===============================
function isAllowed(dateStr) {
  if (!dateStr) return false;

  const date = new Date(dateStr).getTime();
  const now = Date.now();
  const TWO_DAYS = 2 * 24 * 60 * 60 * 1000;

  return (
    date >= new Date(RELEASE_DATE_START).getTime() &&
    date <= (now + TWO_DAYS)
  );
}

// ===============================
// FETCH HELPERS
// ===============================
async function fetchJSON(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// For live-action movies, require an additional sign that the story is
// actually aimed at children.
function hasChildAudienceSignal(overview, keywordNames) {
  const text = [overview || "", ...(keywordNames || [])]
    .join(" ")
    .toLowerCase();

  const childAudienceTerms = [
    /\bchildren\b/,
    /\bchildhood\b/,
    /\bkids?\b/,
    /\bteenagers?\b/,
    /\bteens?\b/,
    /\bschool(?:boy|girl|children)?\b/,
    /\bclassmates?\b/,
    /\btoy(?:s)?\b/,
    /\bpuppet(?:s)?\b/,
    /\bfairy tale\b/,
    /\bstorybook\b/,
    /\bprincess\b/,
    /\bprince\b/,
    /\bsanta claus\b/,
    /\bchristmas elf\b/,
    /\bmagical adventure\b/,
    /\banimated(?: film)?\b/,
    /\byoung boy\b/,
    /\byoung girl\b/,
    /\borphan(?:ed)?\b/,
    /\bmiddle school\b/,
    /\belementary school\b/
  ];

  return childAudienceTerms.some((pattern) => pattern.test(text));
}

// ===============================
// RELEASE DATE & CERTIFICATION FETCH
// ===============================
async function fetchMovieDetails(id) {
  const [releaseJson, movieJson, keywordsJson] = await Promise.all([
    fetchJSON(
      `https://api.themoviedb.org/3/movie/${id}/release_dates?api_key=${TMDB_KEY}`
    ),
    fetchJSON(
      `https://api.themoviedb.org/3/movie/${id}?api_key=${TMDB_KEY}&language=en-US`
    ),
    fetchJSON(
      `https://api.themoviedb.org/3/movie/${id}/keywords?api_key=${TMDB_KEY}`
    )
  ]);

  const us = releaseJson?.results?.find(
    (r) => r.iso_3166_1 === "US"
  );

  let targetDate = null;
  let certifications = [];

  if (us?.release_dates?.length) {
    certifications = [
      ...new Set(
        us.release_dates
          .map((d) => (d.certification || "").toUpperCase().trim())
          .filter(Boolean)
      )
    ];

    // Check Digital (4), TV (6), and Theatrical (3)
    const digitalOrTvDates = us.release_dates
      .filter((d) => (d.type === 4 || d.type === 6) && d.release_date)
      .map((d) => d.release_date.slice(0, 10))
      .sort();

    if (digitalOrTvDates.length) {
      targetDate = digitalOrTvDates[0];
    } else {
      const theatricalDates = us.release_dates
        .filter((d) => d.type === 3 && d.release_date)
        .map((d) => d.release_date.slice(0, 10))
        .sort();

      if (theatricalDates.length) {
        targetDate = theatricalDates[0];
      }
    }
  }

  if (!targetDate && movieJson?.release_date) {
    targetDate = movieJson.release_date.slice(0, 10);
  }

  return {
    usDate: targetDate,
    certifications,
    imdb_id: movieJson?.imdb_id || null,
    original_language: movieJson?.original_language || null,
    runtime: movieJson?.runtime || null,
    overview: movieJson?.overview || "",
    keywordNames: keywordsJson?.keywords?.map((k) => k.name) || [],
    genres: movieJson?.genres?.map((g) => g.id) || []
  };
}

// ===============================
// CONCURRENCY MAPPER
// ===============================
async function pMap(list, fn, concurrency = TMDB_CONCURRENCY) {
  const out = new Array(list.length);
  let i = 0;

  const workers = Array(concurrency)
    .fill(0)
    .map(async () => {
      while (true) {
        const idx = i++;
        if (idx >= list.length) break;

        try {
          out[idx] = await fn(list[idx], idx);
        } catch {
          out[idx] = null;
        }
      }
    });

  await Promise.all(workers);
  return out;
}

// ===============================
// FETCH MOVIES
// ===============================
async function fetchMovies() {
  const all = [];

  console.log(`Scanning movies released since ${RELEASE_DATE_START}`);

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url =
      `https://api.themoviedb.org/3/discover/movie?` +
      `api_key=${TMDB_KEY}` +
      `&language=en-US` +
      `&region=US` +
      `&with_original_language=en` +
      `&include_adult=false` +
      `&vote_count.gte=${MIN_VOTE_COUNT}` +
      `&primary_release_date.gte=${RELEASE_DATE_START}` +
      `&primary_release_date.lte=${new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)}` +
      `&sort_by=primary_release_date.desc` +
      `&with_genres=10751` +
      `&without_genres=${EXCLUDED_ADULT_GENRES.join(",")}` +
      `&page=${page}`;

    const j = await fetchJSON(url);

    if (!j?.results?.length) break;

    all.push(...j.results);

    console.log(
      `TMDB page ${page}/${Math.min(j.total_pages, MAX_PAGES)} - ${all.length} movies found`
    );

    if (page >= j.total_pages) break;
    if (page >= MAX_PAGES) break;
  }

  console.log(`Checking details for ${all.length} movies...`);

  const mapped = await pMap(all, async (m) => {
    if (!m?.id) return null;
    if (m.original_language && m.original_language !== "en") return null;

    if (
      m.genre_ids?.some((gId) =>
        EXCLUDED_ADULT_GENRES.includes(gId)
      )
    ) return null;

    const {
      usDate,
      certifications,
      imdb_id,
      original_language,
      genres,
      runtime,
      overview,
      keywordNames
    } = await fetchMovieDetails(m.id);

    // Rated movies must have only approved US certifications.
    const hasOnlyAllowedCertifications =
      certifications.length > 0 &&
      certifications.every((cert) =>
        ALLOWED_KIDS_CERTIFICATIONS.has(cert)
      );

    // Unrated movies are allowed only when both Family and Animation.
    const isUnratedAnimatedFamily =
      certifications.length === 0 &&
      genres.includes(10751) &&
      genres.includes(16);

    // Family is mandatory for every movie.
    if (
      !genres.includes(10751) ||
      (!hasOnlyAllowedCertifications && !isUnratedAnimatedFamily)
    ) return null;

    if (
      genres.some((gId) =>
        EXCLUDED_ADULT_GENRES.includes(gId)
      )
    ) return null;

    if (original_language && original_language !== "en") return null;

    if (!runtime || runtime < MIN_RUNTIME_MINUTES) return null;

    // Animation provides a strong child-audience signal.
    // Live-action movies need child-focused subject matter.
    if (
      !genres.includes(16) &&
      !hasChildAudienceSignal(overview || m.overview, keywordNames)
    ) return null;

    if (!usDate || !isAllowed(usDate)) return null;

    const itemId = imdb_id || `tmdb:${m.id}`;

    return {
      id: itemId,
      type: "movie",
      name: m.title || m.original_title || `Movie ${m.id}`,
      description: m.overview || "",
      poster: m.poster_path
        ? `https://image.tmdb.org/t/p/w500${m.poster_path}`
        : null,
      releaseInfo: usDate
    };
  });

  const seen = new Set();
  const out = [];

  for (const item of mapped) {
    if (!item) continue;
    if (seen.has(item.id)) continue;

    seen.add(item.id);
    out.push(item);
  }

  return out.sort(
    (a, b) =>
      new Date(b.releaseInfo) - new Date(a.releaseInfo)
  );
}

// ===============================
// BUILD EXECUTOR
// ===============================
async function buildMeta(id) {
  const tmdbId = id.startsWith("tmdb:")
    ? id.split(":")[1]
    : null;

  let movie = null;

  if (tmdbId) {
    movie = await fetchJSON(
      `https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${TMDB_KEY}&language=en-US`
    );
  } else {
    const findJson = await fetchJSON(
      `https://api.themoviedb.org/3/find/${id}?api_key=${TMDB_KEY}&external_source=imdb_id`
    );

    const tmdbMovieResult = findJson?.movie_results?.[0];

    if (tmdbMovieResult) {
      movie = await fetchJSON(
        `https://api.themoviedb.org/3/movie/${tmdbMovieResult.id}?api_key=${TMDB_KEY}&language=en-US`
      );
    }
  }

  if (!movie) return null;

  const primaryId = movie.imdb_id || `tmdb:${movie.id}`;

  return {
    meta: {
      id: primaryId,
      type: "movie",
      name: movie.title,
      description: movie.overview || "",
      poster: movie.poster_path
        ? `https://image.tmdb.org/t/p/w500${movie.poster_path}`
        : null,
      background: movie.backdrop_path
        ? `https://image.tmdb.org/t/p/original${movie.backdrop_path}`
        : null,
      released: movie.release_date
        ? movie.release_date.slice(0, 10)
        : null,
      imdb_id: movie.imdb_id || null,
      imdb: movie.imdb_id || null
    }
  };
}

// ===============================
// BUILD
// ===============================
async function build() {
  console.log("Fetching kids & family catalog...");
  console.log(`Five-year cutoff: ${RELEASE_DATE_START}`);

  const movies = await fetchMovies();

  fs.mkdirSync("./catalog/movie", { recursive: true });
  fs.mkdirSync("./meta/movie", { recursive: true });

  fs.writeFileSync(
    "./catalog/movie/kids_new_releases.json",
    JSON.stringify({ metas: movies }, null, 2)
  );

  console.log(`Generating metadata for ${movies.length} movies...`);

  for (const m of movies) {
    const meta = await buildMeta(m.id);
    if (!meta) continue;

    const safeFilename = m.id.includes(":")
      ? m.id.replace(":", "_")
      : m.id;

    fs.writeFileSync(
      `./meta/movie/${safeFilename}.json`,
      JSON.stringify(meta, null, 2)
    );
  }

  console.log(`Done. Saved ${movies.length} kid-friendly movies.`);
}

build();
