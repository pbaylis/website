// Strava relay for the workouts app (Cloudflare Worker).
// Holds the Strava client secret and tokens so they never touch the public site.
//
// Bindings: TOKENS (KV namespace)
// Secrets:  STRAVA_CLIENT_SECRET, APP_KEY (a long random password you make up)
// Text:     STRAVA_CLIENT_ID, APP_ORIGIN (e.g. https://patrickbaylis.com, no trailing slash)
// Optional: STRAVA_API, STRAVA_OAUTH (override if Strava changes its addresses)

const api = env => env.STRAVA_API || "https://www.strava.com/api/v3";
const oauth = env => env.STRAVA_OAUTH || "https://www.strava.com/oauth";

class Problem extends Error { constructor(status, message) { super(message); this.status = status; } }

export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.APP_ORIGIN,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST",
      "Cache-Control": "no-store",
      Vary: "Origin"
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/callback") return await callback(url, env);
      if (!env.APP_KEY || !(await same(request.headers.get("Authorization") || "", "Bearer " + env.APP_KEY)))
        throw new Problem(401, "The app key doesn't match the one saved in the relay.");
      return Response.json(await route(request, url, env), { headers: cors });
    } catch (e) {
      if (!(e instanceof Problem)) console.error(e);
      const message = e instanceof Problem ? e.message : "The relay hit an unexpected error. Check its logs in Cloudflare.";
      return Response.json({ error: message }, { status: e.status || 500, headers: cors });
    }
  }
};

async function route(request, url, env) {
  if (request.method === "POST" && url.pathname === "/connect") {
    const query = new URLSearchParams({
      client_id: env.STRAVA_CLIENT_ID, redirect_uri: url.origin + "/callback", response_type: "code",
      approval_prompt: "auto", scope: "read,activity:write", state: await makeState(env)
    });
    return { url: `${oauth(env)}/authorize?${query}` };
  }

  if (request.method === "GET" && url.pathname === "/me") {
    const saved = await env.TOKENS.get("strava", "json");
    return { connected: !!saved, name: saved?.name || "" };
  }

  if (request.method === "POST" && url.pathname === "/upload") {
    const { id, name, description, file } = await request.json();
    if (!id || !file?.sets?.length) throw new Problem(400, "That workout has no sets to send.");
    const form = new FormData();
    form.set("data_type", "json");
    form.set("sport_type", "WeightTraining");
    form.set("name", name);
    form.set("description", description || "");
    form.set("external_id", id);
    form.set("file", new File([JSON.stringify(file)], id + ".json", { type: "application/json" }));
    const data = await strava(env, "/uploads", { method: "POST", body: form });
    return { upload_id: data.id_str || String(data.id) };
  }

  const check = url.pathname.match(/^\/upload\/(\d+)$/);
  if (request.method === "GET" && check) {
    const data = await strava(env, "/uploads/" + check[1]);
    // If an earlier try got through without us hearing back, Strava calls this a
    // duplicate and names the activity it already has. That counts as sent.
    const existing = /duplicate/i.test(data.error || "") && data.error.match(/activities\/(\d+)/);
    return {
      activity_id: existing ? existing[1] : data.activity_id ? String(data.activity_id) : null,
      error: existing ? null : (data.error || "").replace(/<[^>]*>/g, "") || null
    };
  }
  throw new Problem(404, "Not found.");
}

async function strava(env, path, init = {}) {
  const res = await fetch(api(env) + path, { ...init, headers: { Authorization: "Bearer " + await accessToken(env) } });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 401) throw new Problem(502, "Strava rejected the connection. Reconnect in settings.");
  if (res.status === 429) throw new Problem(502, "Strava's rate limit was reached. Try again in 15 minutes.");
  if (res.status === 402 || res.status === 403) throw new Problem(502, "Strava refused API access. Check that your Strava subscription is active and your API app is in good standing.");
  throw new Problem(502, `Strava returned ${res.status}: ${String(data.error || data.message || "no details").replace(/<[^>]*>/g, "")}`);
}

async function accessToken(env) {
  const saved = await env.TOKENS.get("strava", "json");
  if (!saved) throw new Problem(409, "Strava isn't connected yet. Connect it in settings.");
  if (saved.expires_at > Date.now() / 1000 + 300) return saved.access_token;
  const fresh = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: saved.refresh_token });
  await store(env, fresh, saved.name);   // Strava can replace the refresh token, so always keep the newest
  return fresh.access_token;
}

async function tokenRequest(env, params) {
  const res = await fetch(oauth(env) + "/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: env.STRAVA_CLIENT_ID, client_secret: env.STRAVA_CLIENT_SECRET, ...params })
  });
  if (!res.ok) throw new Problem(502, "Strava wouldn't issue a token. Check the client ID and secret, then reconnect in settings.");
  return res.json();
}

const store = (env, t, name) => env.TOKENS.put("strava", JSON.stringify({
  access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at, name
}));

async function callback(url, env) {
  const page = (text, status = 200) => new Response(
    `<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Strava</title><p style="font:20px system-ui;margin:3em 1.5em">${text}</p>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
  if (!(await validState(env, url.searchParams.get("state") || ""))) return page("This link has expired. Start again from the app's settings.", 400);
  if (url.searchParams.get("error")) return page("Strava wasn't connected. You can try again from the app's settings.");
  if (!(url.searchParams.get("scope") || "").includes("activity:write"))
    return page("The app needs permission to upload activities. Try again and leave that box ticked.", 400);
  const t = await tokenRequest(env, { grant_type: "authorization_code", code: url.searchParams.get("code") || "" });
  await store(env, t, t.athlete?.firstname || "");
  return page("Strava is connected. Close this page and go back to the app.");
}

// The state value proves a sign-in was started from your app within the last 10 minutes.
async function sign(env, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.APP_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function makeState(env) {
  const now = String(Date.now());
  return now + "." + await sign(env, now);
}
async function validState(env, state) {
  const [time, signature = ""] = state.split(".");
  return Date.now() - Number(time) < 600000 && same(signature, await sign(env, time));
}
async function same(a, b) {
  const hash = async s => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  return x.reduce((diff, v, i) => diff | (v ^ y[i]), 0) === 0;
}
