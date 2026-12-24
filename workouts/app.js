import { CODES } from "./codes.js";

// Workouts come from workouts.csv. Everything you log stays in this phone's
// browser storage; it leaves only when you save a file or send a workout to Strava.

const app = document.getElementById("app");
const LB_TO_KG = 0.45359237;

// Storage ----
const load = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem("workouts." + key)) ?? fallback; }
  catch { return fallback; }
};
const save = (key, value) => {
  try { localStorage.setItem("workouts." + key, JSON.stringify(value)); return true; }
  catch { toast("This phone's storage is full or blocked, so that wasn't saved."); return false; }
};

let workouts = [], problems = [];       // read from workouts.csv
let history = load("history", []);      // finished sessions, newest first
let active = load("active", null);      // the session in progress, if any
// Strava keys, typed in once on this phone and never part of the site's files.
let strava = load("strava", {});        // { id, secret, access, refresh, expires, name }
let restEnds = 0;
let view = { name: active ? "session" : "home" };
let stravaError = "";                   // shown in settings
let sending = false;

// Small helpers ----
const directSync = () => !!strava.refresh;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const day = ms => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const range = ex => ex.metres || ex.seconds || ex.reps;
const unit = ex => (ex.metres ? "m" : ex.seconds ? "sec" : "reps") + (ex.perSide ? " / side" : "");
const target = ex => `${ex.sets} x ${[...new Set(range(ex))].join("-")}${ex.metres ? " m" : ex.seconds ? " sec" : ""}${ex.perSide ? " / side" : ""}`;
const exercisesOf = s => s.groups.flatMap(g => g.exercises);
// Every set in the order you'd do them: round by round within each superset.
const setsInOrder = s => s.groups.flatMap(g =>
  Array.from({ length: Math.max(...g.exercises.map(e => e.log.length)) }, (_, i) =>
    g.exercises.filter(ex => ex.log[i]).map(ex => ({ ex, log: ex.log[i] }))).flat());
const describe = ex => ex.log.map(l => `${l.weight ? l.weight + " x " : ""}${l.count ?? "?"}${ex.metres ? " m" : ex.seconds ? " sec" : ""}`).join(", ");

function toast(text) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove("show"), 4000);
}

// Exercises and workouts are matched by name, so history follows a name across plans.
const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const sameName = (a, b) => slug(a.name) === slug(b.name);

function lastTime(ex) {
  for (const s of history) {
    const match = exercisesOf(s).find(e => sameName(e, ex));
    if (match) return match;
  }
}

// True once every planned set reached the top of the range last time.
function toppedOut(ex) {
  const last = lastTime(ex);
  return !!last && last.log.length >= ex.sets && last.log.every(l => l.count >= range(ex)[1]);
}

// FIT and Strava codes for an exercise: the row in codes.js sharing the most words.
function codesFor(name) {
  const words = text => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").map(w => w.replace(/s$/, ""));
  const have = new Set(words(name));
  let best = null, most = 0;
  for (const [names, fit, strava] of CODES)
    for (const alias of names) {
      const need = words(alias);
      if (need.length > most && need.every(w => have.has(w))) { best = { fit, strava }; most = need.length; }
    }
  return best || { fit: [65534, null] };
}

// Workouts from CSV ----
// One row per exercise. Only workout, exercise, sets and target are required.
// Tabs work too, so rows can be pasted straight from a spreadsheet.
function splitCsv(text) {
  text = text.replace(/^\uFEFF/, "");
  const separator = text.split(/\r?\n/, 1)[0].includes("\t") ? "\t" : ",";
  const rows = [[""]];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], row = rows.at(-1);
    if (quoted) {
      if (c !== '"') row[row.length - 1] += c;
      else if (text[i + 1] === '"') { row[row.length - 1] += '"'; i++; }
      else quoted = false;
    }
    else if (c === '"' && row.at(-1) === "") quoted = true;
    else if (c === separator) row.push("");
    else if (c === "\n") rows.push([""]);
    else if (c !== "\r") row[row.length - 1] += c;
  }
  return rows.map(r => r.map(cell => cell.trim()));
}

// Returns { workouts, problems }. Problems name the row as a spreadsheet numbers it.
function readCsv(text) {
  const [head, ...rows] = splitCsv(text);
  const columns = head.map(h => h.toLowerCase().replace(/[^a-z]+/g, "_"));
  const missing = ["workout", "exercise", "sets", "target"].filter(c => !columns.includes(c));
  if (missing.length) return { workouts: [], problems: [`The first row needs these column names: ${missing.join(", ")}.`] };

  const found = [], problems = [];
  let previous;
  rows.forEach((cells, n) => {
    if (!cells.some(Boolean)) return;
    const row = Object.fromEntries(columns.map((c, i) => [c, cells[i] || ""]));
    const problem = text => problems.push(`Row ${n + 2}: ${text}`);
    if (!row.exercise) return problem("the exercise name is missing.");

    // A blank workout cell means "same as the row above".
    let w = row.workout ? found.find(f => slug(f.name) === slug(row.workout)) : found.at(-1);
    if (!w) {
      if (!slug(row.workout)) return problem("the workout name is missing.");
      w = { id: slug(row.workout), name: row.workout, groups: [], notes: [], rest: 60 };
      found.push(w);
    }
    for (const field of ["rest", "minutes", "sessions"]) {
      if (!row[field]) continue;
      if (+row[field] > 0) w[field] = Math.round(+row[field]); else problem(`${field} should be a number, not "${row[field]}".`);
    }
    if (w.sessions > 9) { w.sessions = 9; problem("sessions can be 9 at most."); }
    if (row.notes) w.notes.push(...row.notes.split("|").map(t => t.trim()).filter(Boolean));

    const sets = +row.sets;
    if (!Number.isInteger(sets) || sets < 1 || sets > 20) return problem(`sets should be a whole number from 1 to 20, not "${row.sets}".`);
    const t = row.target.toLowerCase().match(/^(\d+)(?:\s*(?:-|\u2013|to)\s*(\d+))?\s*(reps?|sec|secs|seconds?|s|m|metres?|meters?)?$/);
    if (!t) return problem(`"${row.target}" isn't a target I can read. Write it like 8 to 10, 30 sec, or 30 to 40 m. (Spreadsheets can turn 8-10 into a date.)`);
    const kind = !t[3] || t[3].startsWith("r") ? "reps" : t[3].startsWith("s") ? "seconds" : "metres";
    const body = /^body/i.test(row.weight || "");
    if (row.weight && !body && !(+row.weight >= 0)) return problem(`weight should be a number, blank, or "body", not "${row.weight}".`);
    if (row.step && !(+row.step > 0)) return problem(`step should be a number above 0, not "${row.step}".`);

    const ex = {
      name: row.exercise.replace(/^\/\s*/, ""), cue: row.cue || "", sets,
      [kind]: [+t[1], +(t[2] || t[1])].sort((a, b) => a - b),
      perSide: /^(y|yes|true|1|x)$/i.test(row.per_side || ""),
      body, weight: body || !row.weight ? null : +row.weight,
      weightLabel: row.weight_label || "lb", step: +row.step || 5
    };
    // "/ Name" is something to do instead of the exercise in the row above.
    if (row.exercise.startsWith("/")) {
      if (previous) previous.alt = ex; else problem("an alternative needs an exercise in the row above it.");
      return;
    }
    previous = ex;
    // Rows sharing a group are alternated as a superset; no group means straight sets.
    const group = row.group && w.groups.find(g => g.name === row.group);
    if (group) group.exercises.push(ex); else w.groups.push({ name: row.group || "", exercises: [ex] });
  });
  for (const w of found) w.minutes ||= Math.round((5 + exercisesOf(w).reduce((n, e) => n + e.sets, 0) * 2) / 5) * 5;
  const usable = found.filter(w => w.groups.length);
  if (!usable.length && !problems.length) problems.push("There are no exercises under the column names.");
  return { workouts: usable, problems };
}

// Session ----
// Empty sets for an exercise, filled in with what you did last time.
function newLog(ex) {
  const last = lastTime(ex);
  return Array.from({ length: ex.sets }, (_, i) => {
    const prev = last && (last.log[i] || last.log.at(-1));
    return { weight: prev ? prev.weight : ex.weight, count: prev ? prev.count : range(ex)[0], done: false };
  });
}

function start(id) {
  const plan = workouts.find(w => w.id === id);
  active = {
    id: "w" + Date.now(), name: plan.name, started: Date.now(),
    rest: plan.rest, notes: plan.notes,
    groups: plan.groups.map(g => ({
      name: g.name,
      exercises: g.exercises.map(ex => ({ ...ex, log: newLog(ex) }))
    }))
  };
  save("active", active);
  go("session");
  keepAwake();
}

// The next set to do: round by round within a superset, then the next superset.
function nextSet() {
  for (const [g, group] of active.groups.entries()) {
    const rounds = Math.max(...group.exercises.map(e => e.log.length));
    for (let i = 0; i < rounds; i++)
      for (const [e, ex] of group.exercises.entries())
        if (ex.log[i] && !ex.log[i].done) return `${g}.${e}.${i}`;
  }
}

function setAt(path) {
  const [g, e, i] = path.split(".").map(Number);
  const group = active.groups[g], ex = group.exercises[e];
  return { group, ex, i, log: ex.log[i] };
}

function changeSet(path, field, value) {
  const { ex, i } = setAt(path);
  const number = value === "" || !Number.isFinite(+value) ? null : Math.max(0, +value);
  ex.log[i][field] = field === "count" && number != null ? Math.round(number) : number;
  // A new weight carries forward to the sets you haven't done yet.
  if (field === "weight") ex.log.slice(i + 1).forEach(l => { if (!l.done) l.weight = number; });
  save("active", active);
}

// Trades an exercise for its alternative, for the rest of this workout.
function swapExercise(path) {
  const [g, e] = path.split(".").map(Number);
  const { alt, log, ...ex } = active.groups[g].exercises[e];
  active.groups[g].exercises[e] = { ...alt, alt: ex, log: newLog(alt) };
  save("active", active);
}

function toggleSet(path) {
  const { group, i, log } = setAt(path);
  log.done = !log.done;
  log.at = log.done ? Date.now() : null;
  const roundDone = group.exercises.every(e => !e.log[i] || e.log[i].done);
  restEnds = log.done && roundDone && nextSet() ? Date.now() + active.rest * 1000 : 0;
  if (restEnds) unlockSound();
  save("active", active);
}

// Rest clock, sound and screen lock ----
let audio;
function unlockSound() {
  // Phones only allow sound that starts from a tap, so open the channel here.
  try { audio ||= new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {}
}
function beep() {
  try {
    const tone = audio.createOscillator(), vol = audio.createGain();
    vol.gain.value = 0.2; tone.frequency.value = 880;
    tone.connect(vol).connect(audio.destination);
    tone.start(); tone.stop(audio.currentTime + 0.35);
  } catch {}
  navigator.vibrate?.(300);
}
async function keepAwake() {
  if (active && document.visibilityState === "visible")
    try { await navigator.wakeLock?.request("screen"); } catch {}
}
setInterval(() => {
  if (view.name !== "session" || !active) return;
  if (restEnds && Date.now() >= restEnds) {
    if (Date.now() - restEnds < 3000) beep();
    restEnds = 0;
  }
  drawDock();
}, 250);

function drawDock() {
  const dock = document.getElementById("dock");
  if (!dock) return;
  const mode = restEnds ? "rest" : "run";
  if (dock.dataset.mode !== mode) {
    dock.dataset.mode = mode;
    dock.className = "dock" + (restEnds ? " resting" : "");
    dock.innerHTML = restEnds
      ? `<div><div><div class="label">Rest</div><div class="clock"></div></div><div class="actions"><button data-do="more-rest">+30 s</button><button data-do="skip-rest">Skip</button></div></div>`
      : `<div><div><div class="label">Elapsed</div><div class="clock"></div></div><div class="actions"><button class="finish" data-do="finish">Finish</button></div></div>`;
  }
  dock.querySelector(".clock").textContent = clock(restEnds ? Math.ceil((restEnds - Date.now()) / 1000) : (Date.now() - active.started) / 1000);
}

// .fit file ----
// A FIT file is a short header, a run of small binary messages, and a checksum.
// Codes below come from Garmin's FIT profile. Each field is [number, type, value].
const FIT_TYPES = { enum: [0x00, 1], uint8: [0x02, 1], uint16: [0x84, 2], uint32: [0x86, 4], uint32z: [0x8c, 4] };

function fitFile(s) {
  const fitTime = ms => Math.round(ms / 1000) - 631065600;   // FIT counts seconds from Dec 31, 1989
  const begin = fitTime(s.started), end = begin + s.seconds;
  const bytes = [];
  const number = (value, size) => { for (let i = 0; i < size; i++) bytes.push(Math.floor(value / 256 ** i) % 256); };
  const message = (id, fields) => {
    fields = fields.filter(f => f[2] != null);
    bytes.push(0x40, 0, 0); number(id, 2); bytes.push(fields.length);
    for (const [num, type] of fields) bytes.push(num, FIT_TYPES[type][1], FIT_TYPES[type][0]);
    bytes.push(0);
    for (const [, type, value] of fields) number(value, FIT_TYPES[type][1]);
  };
  const strength = (sport, sub) => [[sport, "enum", 10], [sub, "enum", 20]];
  const times = [[253, "uint32", end], [2, "uint32", begin], [7, "uint32", s.seconds * 1000], [8, "uint32", s.seconds * 1000]];

  message(0, [[0, "enum", 4], [1, "uint16", 255], [2, "uint16", 0], [3, "uint32z", begin], [4, "uint32", begin]]);
  setsInOrder(s).forEach(({ ex, log }, i) => {
    const at = Math.min(Math.max(log.at ? fitTime(log.at) : begin, begin), end);
    const [category, exercise] = codesFor(ex.name).fit;
    message(225, [
      [254, "uint32", at], [6, "uint32", at], [5, "uint8", 1], [10, "uint16", i],
      [7, "uint16", category], [8, "uint16", exercise],
      [0, "uint32", ex.seconds && log.count != null ? log.count * 1000 : null],
      [3, "uint16", ex.seconds || ex.metres ? null : log.count],
      [4, "uint16", log.weight > 0 ? Math.round(log.weight * LB_TO_KG * 16) : null],
      [9, "uint16", log.weight > 0 ? 2 : null]                // show the weight in pounds
    ]);
  });
  message(19, [...times, [254, "uint16", 0], [0, "enum", 9], [1, "enum", 1], ...strength(25, 39)]);
  message(18, [...times, [254, "uint16", 0], [0, "enum", 8], [1, "enum", 1], ...strength(5, 6), [25, "uint16", 0], [26, "uint16", 1], [28, "enum", 0]]);
  message(34, [[253, "uint32", end], [0, "uint32", s.seconds * 1000], [1, "uint16", 1], [2, "enum", 0], [3, "enum", 26], [4, "enum", 1],
    [5, "uint32", end - new Date(s.started).getTimezoneOffset() * 60]]);

  const crc = data => data.reduce((c, b) => {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0xa001 : c >> 1;
    return c;
  }, 0);
  const body = bytes.splice(0);
  bytes.push(14, 0x20); number(2100, 2); number(body.length, 4); bytes.push(0x2e, 0x46, 0x49, 0x54);
  number(crc(bytes), 2);
  const file = bytes.concat(body), sum = crc(file);
  return new Uint8Array([...file, sum & 255, sum >> 8]);
}

// Offers the phone's share sheet where it takes the file, otherwise downloads it.
async function saveFile(content, name, type) {
  const file = new File([content], name, { type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === "AbortError") return; }
  }
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(file), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// Direct Strava sync (optional) ----
// Strava's API moves to a new address: it opens January 4, 2027, and this one stops June 1, 2027.
const STRAVA_API = "https://www.strava.com/api/v3";
const STRAVA_OAUTH = "https://www.strava.com/oauth";
const appAddress = () => location.origin + location.pathname;

async function stravaFetch(url, init) {
  let res;
  try { res = await fetch(url, init); }
  catch { throw new Error("Couldn't reach Strava. Check your connection and try again."); }
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

async function getToken(params) {
  const { ok, status, data } = await stravaFetch(STRAVA_OAUTH + "/token", {
    method: "POST", body: new URLSearchParams({ client_id: strava.id, client_secret: strava.secret, ...params })
  });
  if (!ok) throw new Error(status === 400 || status === 401
    ? "Strava didn't accept the connection. Check the client ID and secret in Settings, then connect again."
    : `Strava returned an error (${status}). Try again later.`);
  // Strava can replace the refresh token each time, so always keep the newest.
  strava = { ...strava, access: data.access_token, refresh: data.refresh_token, expires: data.expires_at, name: data.athlete?.firstname || strava.name || "" };
  save("strava", strava);
}

async function stravaApi(path, body) {
  if (!(strava.expires > Date.now() / 1000 + 300)) await getToken({ grant_type: "refresh_token", refresh_token: strava.refresh });
  const { ok, status, data } = await stravaFetch(STRAVA_API + path, {
    method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + strava.access }, body
  });
  if (ok) return data;
  if (status === 401) throw new Error("Strava rejected the connection. Connect again in Settings.");
  if (status === 402 || status === 403) throw new Error("Strava refused access. Its API needs an active Strava subscription.");
  if (status === 429) throw new Error("Strava's request limit was reached. Try again in 15 minutes.");
  throw new Error(`Strava returned an error (${status}): ${data.error || data.message || "no details"}`);
}

function connectStrava() {
  const state = crypto.randomUUID();
  save("oauth", state);
  location.href = `${STRAVA_OAUTH}/authorize?` + new URLSearchParams({
    client_id: strava.id, redirect_uri: appAddress(), response_type: "code", approval_prompt: "auto", scope: "read,activity:write", state
  });
}

// Takes the address Strava sends you back to and swaps its one-time code for a connection.
async function finishConnecting(address) {
  stravaError = "";
  try {
    let q;
    try { q = new URL(address).searchParams; } catch { throw new Error("That isn't the address Strava sent you to."); }
    if (!q.get("state") || q.get("state") !== load("oauth", "")) throw new Error("That link has expired. Tap Connect Strava again.");
    if (q.get("error")) throw new Error("Strava wasn't connected. Tap Connect Strava to try again.");
    if (!(q.get("scope") || "").includes("activity:write")) throw new Error("The app needs permission to upload activities. Connect again and leave that box ticked.");
    save("oauth", "");
    await getToken({ grant_type: "authorization_code", code: q.get("code") });
    toast("Strava is connected.");
  } catch (e) { stravaError = e.message; }
  go("settings");
}

const summaryText = s => exercisesOf(s).map(e => `${e.name}: ${describe(e)}${e.perSide ? " per side" : ""}${e.log.some(l => l.weight) ? ` (${e.weightLabel})` : ""}`).join("\n")
  + (s.note ? `\n\n${s.note}` : "");

async function sendToStrava(id) {
  const s = history.find(h => h.id === id);
  if (!s || sending) return;
  if (!directSync()) { go("settings"); toast("Connect Strava first."); return; }
  sending = true; s.error = ""; render();
  try {
    if (!s.uploadId) {
      const form = new FormData();
      const parts = { data_type: "fit", sport_type: "WeightTraining", name: s.name, description: summaryText(s), external_id: s.id };
      for (const key in parts) form.set(key, parts[key]);
      form.set("file", new File([fitFile(s)], s.id + ".fit"));
      const sent = await stravaApi("/uploads", form);
      s.uploadId = sent.id_str || String(sent.id);
      save("history", history);
    }
    for (let n = 0; n < 15 && !s.activityId; n++) {
      await new Promise(r => setTimeout(r, 1500));
      const st = await stravaApi("/uploads/" + s.uploadId);
      // "Duplicate" means Strava already has this workout, and it names the activity.
      const existing = /duplicate/i.test(st.error || "") && st.error.match(/activities\/(\d+)/);
      if (existing || st.activity_id) s.activityId = existing ? existing[1] : String(st.activity_id);
      else if (st.error) { s.uploadId = null; throw new Error("Strava said: " + st.error.replace(/<[^>]*>/g, "")); }
    }
    if (s.activityId) toast("Sent to Strava.");
    else s.error = "Strava is still processing this. Check again in a minute.";
  } catch (e) { s.error = e.message; }
  sending = false;
  save("history", history);
  render();
}

// Screens ----
function go(name, data) { view = { name, ...data }; render(); scrollTo(0, 0); }

// One plate goes on the bar for each session done in the block.
function barbell(done, total) {
  const colours = ["--blue", "--red", "--yellow", "--green"];
  const plates = Array.from({ length: total }, (_, i) => {
    const h = 92 - i * 8, on = i < done;
    return [150 - i * 19, 194 + i * 19].map(x =>
      `<rect x="${x}" y="${52 - h / 2}" width="15" height="${h}" rx="3" style="fill:${on ? `var(${colours[i % 4]})` : "var(--chalk)"};stroke:${on ? "none" : "var(--line)"};stroke-width:2"/>`).join("");
  }).join("");
  return `<svg class="barbell" viewBox="0 0 360 104" role="img" aria-label="${done} of ${total} sessions done"><rect y="48" width="360" height="8" rx="4" fill="var(--steel)"/>${plates}</svg>`;
}

const screens = {
  home: () => `
    <div class="bar"><h1>Workouts</h1><button class="text" data-do="settings">Settings</button></div>
    ${workouts.map(w => {
      const done = history.filter(h => sameName(h, w)).length;
      const current = !!active && sameName(active, w);
      return `<section class="plan">
        <h2>${esc(w.name)}</h2>
        <p class="muted">About ${w.minutes} minutes, ${w.groups.reduce((n, g) => n + g.exercises.length, 0)} exercise${w.groups.length > 1 ? "s" : ""}</p>
        ${w.sessions ? barbell(Math.min(done, w.sessions), w.sessions) + `<p>${Math.min(done, w.sessions)} of ${w.sessions} sessions done</p>` : ""}
        <button class="button ${w.sessions || current ? "primary" : "secondary"}" data-do="${current ? "resume" : "start"}" data-id="${esc(w.id)}" ${active && !current ? "disabled" : ""}>${current ? "Resume workout" : "Start workout"}</button>
      </section>`;
    }).join("") || `<p class="error">No workouts found. Check your connection and workouts.csv.</p>`}
    ${problems.length ? `<p class="error">workouts.csv: ${problems.map(esc).join(" ")}</p>` : ""}
    ${active && !workouts.some(w => sameName(active, w)) ? `<button class="button primary" data-do="resume">Resume ${esc(active.name)}</button>` : ""}
    <section><h2>History</h2>
      ${history.length ? `<ul class="history">${history.map(s => `<li><button data-do="detail" data-id="${s.id}"><span><strong>${esc(s.name)}</strong><span class="muted">${day(s.started)}, ${Math.round(s.seconds / 60)} min</span></span><span class="muted">${s.activityId ? "On Strava" : ""}</span></button></li>`).join("")}</ul>`
        : `<p class="muted">Finished workouts show up here.</p>`}
    </section>`,

  session: () => {
    const next = nextSet();
    return `
    <div class="bar"><h1>${esc(active.name)}</h1><button class="text" data-do="home">Back</button></div>
    ${active.notes?.length ? `<details class="notes"><summary>Workout notes</summary><ul>${active.notes.map(n => `<li>${esc(n)}</li>`).join("")}</ul></details>` : ""}
    ${active.groups.map((g, gi) => `<section class="group c${gi % 4}">${g.name ? `<h2>${esc(g.name)}</h2>` : ""}
      ${g.exercises.map((ex, ei) => {
        const last = lastTime(ex), topped = toppedOut(ex) && ex.log.every(l => !l.done);
        const up = topped && last.log.every(l => l.weight != null) ? Math.max(...last.log.map(l => l.weight)) + ex.step : null;
        return `<div class="exercise">
          <div class="head"><h3>${esc(ex.name)}${ex.alt && ex.log.every(l => !l.done) ? ` / <button class="swap" data-do="swap" data-path="${gi}.${ei}" aria-label="Do ${esc(ex.alt.name)} instead">${esc(ex.alt.name)}</button>` : ""}</h3><span class="target">${target(ex)}</span></div>
          <p class="muted">${esc(ex.cue)}</p>
          ${last ? `<p class="last">Last time: ${describe(last)}</p>` : ""}
          ${topped && ex.body ? `<p class="hint">You hit the top of the range. Time for a harder version.</p>` : ""}
          ${up != null && ex.log[0].weight < up ? `<button class="raise" data-do="raise" data-path="${gi}.${ei}.0" data-weight="${up}">You hit the top of the range. Go up to ${up} lb</button>` : ""}
          <div class="units"><span>${ex.body ? "" : esc(ex.weightLabel)}</span><span>${unit(ex)}</span><span>Done</span></div>
          ${ex.log.map((l, i) => {
            const path = `${gi}.${ei}.${i}`;
            const stepper = (field, step, name) => `<div class="stepper">
              <button data-do="step" data-path="${path}" data-field="${field}" data-by="${-step}" aria-label="Less ${name}">&minus;</button>
              <input type="number" inputmode="decimal" min="0" value="${l[field] ?? ""}" data-path="${path}" data-field="${field}" aria-label="${esc(ex.name)} set ${i + 1} ${name}">
              <button data-do="step" data-path="${path}" data-field="${field}" data-by="${step}" aria-label="More ${name}">+</button></div>`;
            return `<div class="set ${l.done ? "done" : path === next ? "next" : ""}">
              ${ex.body ? `<span class="muted body">Body weight</span>` : stepper("weight", ex.step, "weight")}${stepper("count", ex.metres || ex.seconds ? 5 : 1, ex.metres ? "metres" : ex.seconds ? "seconds" : "reps")}
              <button class="plate" data-do="toggle" data-path="${path}" aria-pressed="${l.done}" aria-label="${esc(ex.name)} set ${i + 1} done"></button></div>`;
          }).join("")}
        </div>`;
      }).join("")}</section>`).join("")}
    <button class="text danger" data-do="discard">Discard workout</button>
    <div id="dock"></div>`;
  },

  finish: () => {
    const all = exercisesOf(active).flatMap(e => e.log), done = all.filter(l => l.done).length;
    return `
    <div class="bar"><h1>Finish workout</h1><button class="text" data-do="resume">Back</button></div>
    <div class="stack">
      <p>${done} of ${all.length} sets done.${done < all.length ? " Only the sets you ticked are saved." : ""}</p>
      ${done ? `<label>Minutes<input id="minutes" type="number" inputmode="numeric" min="1" value="${Math.max(1, Math.round((view.ended - active.started) / 60000))}"></label>
      <label>Note<textarea id="note" rows="3"></textarea></label>
      ${directSync() ? `<button class="button primary" data-do="save-send">Save and send to Strava</button>` : ""}
      <button class="button ${directSync() ? "secondary" : "primary"}" data-do="save">${directSync() ? "Save only" : "Save workout"}</button>` : `<p class="error">Tick at least one set before saving.</p>`}
    </div>`;
  },

  detail: () => {
    const s = history.find(h => h.id === view.id);
    return `
    <div class="bar"><h1>${esc(s.name)}</h1><button class="text" data-do="home">Back</button></div>
    <p class="muted">${day(s.started)}, ${Math.round(s.seconds / 60)} minutes</p>
    <div class="summary">${exercisesOf(s).map(e => `<div><h3>${esc(e.name)}</h3><p>${describe(e)} <span class="muted">${e.log.some(l => l.weight) ? esc(e.weightLabel) + ", " : ""}${unit(e)}</span></p></div>`).join("")}</div>
    ${s.note ? `<p style="margin-bottom:20px;white-space:pre-wrap">${esc(s.note)}</p>` : ""}
    <div class="stack">
      ${s.error ? `<p class="error">${esc(s.error)}</p>` : ""}
      ${s.activityId ? `<a class="button primary" href="https://www.strava.com/activities/${esc(s.activityId)}" target="_blank" rel="noopener">View on Strava</a>`
        : !directSync() ? "" : `<button class="button primary" data-do="send" data-id="${s.id}" ${sending ? "disabled" : ""}>${sending ? "Sending to Strava" : s.uploadId ? "Check Strava again" : "Send to Strava"}</button>`}
      <button class="button ${directSync() || s.activityId ? "secondary" : "primary"}" data-do="fit" data-id="${s.id}">Save .fit file</button>
      ${directSync() || s.activityId ? "" : `<a class="button secondary" data-do="copy" data-id="${s.id}" href="https://www.strava.com/upload/select" target="_blank" rel="noopener">Copy summary and open Strava</a>`}
      <button class="button secondary" data-do="copy" data-id="${s.id}">Copy summary</button>
      <button class="text danger" data-do="delete" data-id="${s.id}">${view.confirm ? "Tap again to delete from this phone" : "Delete workout"}</button>
    </div>`;
  },

  settings: () => `
    <div class="bar"><h1>Settings</h1><button class="text" data-do="home">Back</button></div>
    <section class="stack"><h2>Strava</h2>
      ${stravaError ? `<p class="error">${esc(stravaError)}</p>` : ""}
      ${directSync() ? `<p>Connected${strava.name ? " as " + esc(strava.name) : ""}. Finished workouts have a Send to Strava button.</p>
      <button class="button secondary" data-do="disconnect">Disconnect</button>` : `
      <p class="muted">Send workouts to Strava with one tap. This needs a Strava subscription.</p>
      <ol class="steps">
        <li>Open <a href="https://www.strava.com/settings/api" target="_blank" rel="noopener">strava.com/settings/api</a> and create an app. For Authorization Callback Domain, enter <strong>${esc(location.hostname)}</strong>.</li>
        <li>Copy its client ID and client secret here. They're saved only on this phone.</li>
        <li>Tap Connect Strava and leave the upload box ticked.</li>
      </ol>
      <label>Client ID<input id="client-id" inputmode="numeric" autocomplete="off" value="${esc(strava.id)}"></label>
      <label>Client secret<input id="client-secret" type="password" autocomplete="off" value="${esc(strava.secret)}"></label>
      <button class="button primary" data-do="connect">Connect Strava</button>
      ${load("oauth", "") ? `<label>If you didn't come back here connected, paste the address Strava sent you to<input id="return-address" type="url" autocapitalize="off" autocorrect="off"></label>
      <button class="button secondary" data-do="finish-connect">Finish connecting</button>` : ""}`}
    </section>
    <section class="stack"><h2>Backup</h2>
      <p class="muted">Your history lives only on this phone. Save a copy now and then.</p>
      <button class="button secondary" data-do="export">Save backup file</button>
      <label class="button secondary">Restore from backup<input id="import" type="file" accept="application/json,.json" hidden></label>
    </section>`,

  // Shown if Strava's sign-in returned to a browser window that doesn't share the app's storage.
  handoff: () => `
    <div class="bar"><h1>Almost connected</h1></div>
    <div class="stack"><p>Copy this address, go back to the Workouts app, and paste it in Settings under Strava.</p>
      <button class="button primary" data-do="copy-address">Copy address</button></div>`
};

function render() {
  app.className = view.name === "session" ? "in-session" : "";
  app.innerHTML = screens[view.name]();
  if (view.name === "session") drawDock();
}

// Actions ----
function finishAndSave(send) {
  const minutes = +document.getElementById("minutes").value;
  if (!(minutes > 0)) { toast("Enter how many minutes it took."); return; }
  const { rest, notes, ...session } = active;
  session.seconds = Math.round(minutes * 60);
  session.note = document.getElementById("note").value.trim();
  session.groups = active.groups
    .map(g => ({ ...g, exercises: g.exercises.map(({ alt, ...e }) => ({ ...e, log: e.log.filter(l => l.done) })).filter(e => e.log.length) }))
    .filter(g => g.exercises.length);
  if (!save("history", [session, ...history])) return;   // keep the workout open if it couldn't be saved
  history = [session, ...history];
  active = null; restEnds = 0; save("active", null);
  go("detail", { id: session.id });
  if (send) sendToStrava(session.id); else toast("Workout saved.");
}

const actions = {
  home: () => go("home"),
  settings: () => go("settings"),
  start: d => start(d.id),
  resume: () => { go("session"); keepAwake(); },
  detail: d => go("detail", { id: d.id }),
  step: d => { const { log } = setAt(d.path); changeSet(d.path, d.field, (log[d.field] ?? 0) + +d.by); render(); },
  swap: d => { swapExercise(d.path); render(); },
  toggle: d => { toggleSet(d.path); render(); },
  raise: d => { const { ex } = setAt(d.path); ex.log.forEach(l => { l.weight = +d.weight; l.count = range(ex)[0]; }); save("active", active); render(); },
  "more-rest": () => { restEnds += 30000; drawDock(); },
  "skip-rest": () => { restEnds = 0; drawDock(); },
  finish: () => go("finish", { ended: Date.now() }),
  save: () => finishAndSave(false),
  "save-send": () => finishAndSave(true),
  discard: (d, el) => {
    if (!el.dataset.sure) { el.dataset.sure = 1; el.textContent = "Tap again to discard everything you logged"; return; }
    active = null; restEnds = 0; save("active", null); go("home");
  },
  send: d => sendToStrava(d.id),
  fit: d => {
    const s = history.find(h => h.id === d.id);
    const date = new Date(s.started), pad = n => String(n).padStart(2, "0");
    saveFile(fitFile(s), `${slug(s.name)}-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.fit`, "application/octet-stream");
  },
  copy: async d => {
    try { await navigator.clipboard.writeText(summaryText(history.find(h => h.id === d.id))); toast("Summary copied. Paste it into the Strava description."); }
    catch { toast("Your browser blocked copying."); }
  },
  delete: d => {
    if (!view.confirm) { view.confirm = true; render(); return; }
    history = history.filter(h => h.id !== d.id); save("history", history); go("home");
  },
  connect: () => {
    strava = { id: document.getElementById("client-id").value.trim(), secret: document.getElementById("client-secret").value.trim() };
    save("strava", strava);
    if (!strava.id || !strava.secret) { toast("Fill in the client ID and client secret."); return; }
    connectStrava();
  },
  "finish-connect": () => finishConnecting(document.getElementById("return-address").value.trim()),
  "copy-address": async () => {
    try { await navigator.clipboard.writeText(view.address); toast("Address copied."); }
    catch { toast("Your browser blocked copying."); }
  },
  disconnect: () => { strava = { id: strava.id, secret: strava.secret }; save("strava", strava); render(); toast("Disconnected on this phone."); },
  export: () => saveFile(JSON.stringify({ history }, null, 2), `workouts-${new Date().toISOString().slice(0, 10)}.json`, "application/json")
};

app.addEventListener("click", e => {
  const el = e.target.closest("[data-do]");
  if (el && !el.disabled) actions[el.dataset.do](el.dataset, el);
});
app.addEventListener("focusin", e => { if (e.target.matches("input[data-field]")) e.target.select(); });
app.addEventListener("change", async e => {
  if (e.target.dataset.field) {
    changeSet(e.target.dataset.path, e.target.dataset.field, e.target.value);
    // Update the other boxes in place, so the tap that ended typing still lands.
    app.querySelectorAll("input[data-field]").forEach(i => { i.value = setAt(i.dataset.path).log[i.dataset.field] ?? ""; });
  }
  if (e.target.id === "import") {
    try {
      const data = JSON.parse(await e.target.files[0].text());
      if (!Array.isArray(data.history) || !data.history.every(s => /^w\d+$/.test(s.id) && s.started && Array.isArray(s.groups))) throw 0;
      const have = new Set(history.map(h => h.id));
      const added = data.history.filter(h => !have.has(h.id));
      history = [...history, ...added].sort((a, b) => b.started - a.started);
      if (save("history", history)) toast(`Restored ${added.length} workout${added.length === 1 ? "" : "s"}.`);
    } catch { toast("That isn't a backup file from this app."); }
  }
});
document.addEventListener("visibilitychange", keepAwake);

// Start up ----
(async () => {
  try {
    const res = await fetch("workouts.csv");
    if (res.ok) ({ workouts, problems } = readCsv(await res.text()));
  } catch {}
  const address = location.href, returned = new URL(address).searchParams;
  if (returned.get("state")) {
    window.history.replaceState(null, "", location.pathname);   // take the one-time code out of the address bar
    if (load("oauth", "")) await finishConnecting(address); else go("handoff", { address });
  } else render();
  keepAwake();
  navigator.storage?.persist?.();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
