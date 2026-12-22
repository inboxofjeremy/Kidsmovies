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
}

main().catch(error => {
  console.error(`Silo kids library test failed: ${error.message}`);
  process.exitCode = 1;
});
