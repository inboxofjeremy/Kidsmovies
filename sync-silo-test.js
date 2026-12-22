import fs from "node:fs";

const BASE_URL = required("SILO_BASE_URL").replace(/\/+$/, "");
const USERNAME = required("SILO_USERNAME");
const PASSWORD = required("SILO_PASSWORD");
const PROFILE_PIN = process.env.SILO_PROFILE_PIN || "";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing GitHub Actions secret: ${name}`);
  return value;
}

async function api(path, { method = "GET", token, profileId, profileToken, body } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (profileId) headers["X-Profile-Id"] = profileId;
  if (profileToken) headers["X-Profile-Token"] = profileToken;

  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}

  if (!response.ok) {
    const detail = data?.detail || data?.message || data?.title || `HTTP ${response.status}`;
    throw new Error(`${method} ${path} failed: ${detail}`);
  }
  return data;
}

function norm(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function main() {
  console.log("Signing in to Silo (credentials are not printed)...");
  const session = await api("/api/v2/auth/login", {
    method: "POST",
    body: { username: USERNAME, password: PASSWORD }
  });

  if (!session.access_token) throw new Error("Silo login did not return an access token.");
  const token = session.access_token;

  const profiles = await api("/api/v2/profiles", { token });
  const list = profiles.items || [];
  if (!list.length) throw new Error("Silo returned no profiles for this account.");

  let profile = list.find(p => p.is_primary);
  if (!profile && list.length === 1) profile = list[0];
  if (!profile) {
    throw new Error("More than one profile was returned and none was marked primary; refusing to guess.");
  }

  console.log(`Using profile: ${profile.name} (ID ${profile.id})`);
  let profileToken;

  if (profile.has_pin) {
    if (!PROFILE_PIN) throw new Error("This profile requires a PIN. Add SILO_PROFILE_PIN as a GitHub Actions secret.");
    const verified = await api(`/api/v2/profiles/${encodeURIComponent(profile.id)}/verify-pin`, {
      method: "POST",
      token,
      // The profile ID is already in the URL. Do not declare the locked profile
      // in X-Profile-Id until after verification has issued its profile token.
      body: { pin: PROFILE_PIN }
    });
    if (!verified.valid || !verified.profile_token) {
      throw new Error("Silo did not verify the profile PIN. No second attempt was made.");
    }
    profileToken = verified.profile_token;
    console.log("Profile PIN verified.");
  } else {
    console.log("Profile does not require a PIN.");
  }

  const libraries = await api("/api/v2/user/libraries", {
    token,
    profileId: profile.id,
    profileToken
  });

  const movieLibrary = (libraries.items || []).find(l => norm(l.name) === "movieskids");
  const tvLibrary = (libraries.items || []).find(l => norm(l.name) === "tvshowskids");

  if (!movieLibrary || !tvLibrary) {
    console.log("Libraries visible to this profile:");
    for (const lib of libraries.items || []) console.log(`- ${lib.name} (ID ${lib.id}, type ${lib.type})`);
    throw new Error("Could not find both expected kids libraries. Check the exact library names shown above.");
  }

  console.log(`Found Movies-Kids (ID ${movieLibrary.id}, type ${movieLibrary.type}).`);
  console.log(`Found TV Shows - Kids (ID ${tvLibrary.id}, type ${tvLibrary.type}).`);

  async function readLibrary(library) {
    const all = [];
    let cursor;
    let pageNumber = 0;

    do {
      const query = {
        source: "query",
        scope: "library",
        library_id: library.id,
        limit: 100,
        sort: "title",
        order: "asc",
        skip_total: true
      };
      if (cursor) query.cursor = cursor;

      const page = await api("/api/v2/catalog/query", {
        method: "POST",
        token,
        profileId: profile.id,
        profileToken,
        body: query
      });

      all.push(...(page.items || []));
      cursor = page.page?.next_cursor;
      pageNumber++;
      console.log(`${library.name}: read page ${pageNumber} (${page.items?.length || 0} entries)`);

      if (pageNumber > 1000) throw new Error("Pagination safety limit reached.");
    } while (cursor);

    return all;
  }

  const [movies, shows] = await Promise.all([
    readLibrary(movieLibrary),
    readLibrary(tvLibrary)
  ]);

  const movieItems = movies.filter(x => x.type === "movie");
  const seriesItems = shows.filter(x => x.type === "series");

  console.log("");
  console.log("SILO KIDS LIBRARY TEST SUCCEEDED");
  console.log(`Movies-Kids: ${movieItems.length} movie entries`);
  console.log(`TV Shows - Kids: ${seriesItems.length} series entries`);
  console.log(`Other item types returned: ${[...movies, ...shows].filter(x => !["movie", "series"].includes(x.type)).length}`);
  console.log("Sample movies:");
  for (const item of movieItems.slice(0, 5)) console.log(`- ${item.title}`);
  console.log("Sample TV shows:");
  for (const item of seriesItems.slice(0, 5)) console.log(`- ${item.title}`);

  function reportShape(label, items) {
    const sample = items.find(item => item && item.title);
    if (!sample) {
      console.log(`${label} metadata sample: none`);
      return;
    }

    console.log(`${label} available fields: ${Object.keys(sample).sort().join(", ")}`);
    console.log(`${label} sample metadata:`);
    console.log(JSON.stringify({
      title: sample.title || null,
      type: sample.type || null,
      content_id: sample.content_id || null,
      imdb_id: sample.imdb_id || null,
      tmdb_id: sample.tmdb_id || null,
      tvdb_id: sample.tvdb_id || null,
      year: sample.year || null,
      release_date: sample.release_date || null,
      first_air_date: sample.first_air_date || null,
      last_air_date: sample.last_air_date || null,
      content_rating: sample.content_rating || null,
      genres: sample.genres || [],
      overview_length: (sample.overview || "").length,
      has_poster_url: Boolean(sample.poster_url),
      has_backdrop_url: Boolean(sample.backdrop_url)
    }, null, 2));
  }

  function reportIdCoverage(label, items) {
    const count = items.length || 1;
    const withImdb = items.filter(x => x.imdb_id).length;
    const withTmdb = items.filter(x => x.tmdb_id).length;
    const withTvdb = items.filter(x => x.tvdb_id).length;
    const withOverview = items.filter(x => x.overview).length;
    const withPoster = items.filter(x => x.poster_url).length;
    console.log(`${label} metadata coverage: IMDb ${withImdb}/${items.length}, TMDB ${withTmdb}/${items.length}, TVDB ${withTvdb}/${items.length}, descriptions ${withOverview}/${items.length}, posters ${withPoster}/${items.length}`);
  }

  function reportTvAirDates(items) {
    const withDate = items.filter(item => item.last_air_date);
    const validDates = withDate.filter(item => Number.isFinite(Date.parse(item.last_air_date)));
    console.log(`TV last_air_date coverage: ${withDate.length}/${items.length} populated; ${validDates.length} parseable dates`);
    console.log("TV last_air_date examples (newest first):");
    const examples = [...validDates]
      .sort((a, b) => Date.parse(b.last_air_date) - Date.parse(a.last_air_date))
      .slice(0, 10)
      .map(item => ({
        title: item.title,
        last_air_date: item.last_air_date,
        added_at: item.added_at || null,
        content_id: item.content_id || null
      }));
    console.log(JSON.stringify(examples, null, 2));
  }

  reportShape("Movie", movieItems);
  reportShape("TV", seriesItems);
  reportTvAirDates(seriesItems);
  reportIdCoverage("Movies", movieItems);
  reportIdCoverage("TV", seriesItems);
}

main().catch(error => {
  console.error(`Silo kids library test failed: ${error.message}`);
  process.exitCode = 1;
});
