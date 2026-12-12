// Last Man Standing: notification sender, run by GitHub Actions every hour (started by cron-job.org)
// (.github/workflows/reminders.yml).
// 1. Results: when the organiser settles a gameweek, each player gets their own result plus
//    how many were knocked out and how many are still standing. Sent once per gameweek.
// 2. Reminders: when the next gameweek's picks close within 4 hours, players who are still in
//    get a nudge to pick, or (if they've picked) a reminder of their team and that they can still change it.
//    Sent once per gameweek.
// 3. Picks closed: when a gameweek's deadline passes, each player still in is told which team
//    they're on (or that they missed the deadline). Sent once per gameweek.
// 4. Odds: every few hours, bookmaker match odds for the upcoming gameweek are saved onto the
//    gameweek (rounds/{gw}.odds) for the coupon. Needs the ODDS_API_KEY secret (the-odds-api.com).
// Run it by hand with "test" to send a test to everyone who has notifications turned on.

const admin = require("firebase-admin");

const WINDOW_MS = 4 * 60 * 60 * 1000;
const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : typeof t === "string" ? Date.parse(t) : NaN);
const ukTime = (t) => new Date(t).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
const ukDay = (t) => new Date(t).toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "long" });

function connect() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  // Copying on a phone can add line breaks, curly quotes or stray text around the key: undo that.
  let t = raw.replace(/^\uFEFF/, "").replace(/[\u201C\u201D\u201E\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/[\r\n\u2028\u2029]+/g, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  let sa;
  try { sa = JSON.parse(t); } catch (e) {
    // Describe the problem without printing any of the secret (the log is public).
    const checks = [
      `${raw.length} characters long (a full key is about 2,300)`,
      a < 0 ? "no { found" : "starts with {",
      b < 0 ? "no closing } found" : "ends with }",
      /"private_key"/.test(t) ? "has private_key" : "private_key missing",
      /"client_email"/.test(t) ? "has client_email" : "client_email missing",
    ];
    throw new Error(`The FIREBASE_SERVICE_ACCOUNT secret isn't a complete key file. What it looks like: ${checks.join(", ")}. Copy the whole file again, from the first { to the last }, and update the secret.`);
  }
  if (!sa.private_key || !sa.client_email || !sa.project_id) throw new Error("The FIREBASE_SERVICE_ACCOUNT secret is missing parts of the key (private_key, client_email or project_id). Copy the whole file again and update the secret.");
  admin.initializeApp({ credential: admin.credential.cert(sa), projectId: sa.project_id });
  return admin.firestore();
}

// messages: [{ token, title, body }]
async function sendEach(db, messages) {
  let sent = 0, failed = 0;
  for (let i = 0; i < messages.length; i += 500) {
    const chunk = messages.slice(i, i + 500);
    const res = await admin.messaging().sendEach(chunk.map((m) => {
      const webpush = { notification: { title: m.title, body: m.body, tag: m.tag || "lms", renotify: true }, headers: { Urgency: "high", TTL: "21600" } };
      if (m.token.site) { webpush.notification.icon = new URL("icon-192.png", m.token.site).href; webpush.fcmOptions = { link: m.token.site }; }
      return { token: m.token.id, notification: { title: m.title, body: m.body }, data: { title: m.title, body: m.body, link: m.token.site || "" }, webpush };
    }));
    res.responses.forEach((r, j) => {
      if (r.success) { sent++; return; }
      failed++;
      const code = r.error && r.error.code;
      // The phone turned notifications off or the app was removed: forget that token.
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        db.doc(`pushTokens/${chunk[j].token.id}`).delete().catch(() => {});
      } else console.warn("Send failed:", code, r.error && r.error.message);
    });
  }
  return { sent, failed };
}
const send = (db, tokens, title, body, tag) => sendEach(db, tokens.map((token) => ({ token, title, body, tag })));

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function teamName(round, code) {
  const f = (round.fixtures || []).find((x) => x.home === code || x.away === code);
  return f ? (f.home === code ? f.homeName : f.awayName) : code;
}

// After the organiser settles a gameweek: tell each player how they got on.
async function sendResults(db, tokens, cfg) {
  const all = (await db.collection("rounds").get()).docs.map((d) => d.data()).filter((r) => typeof r.gw === "number" && r.processed);
  const r = all.sort((a, b) => b.gw - a.gw)[0];
  if (!r) return;
  if (r.resultsNotified) { console.log(`Results for Gameweek ${r.gw} already sent.`); return; }
  const settled = ms(r.processedAt);
  if (!(settled > Date.now() - 48 * 3600e3)) { console.log(`Gameweek ${r.gw} was settled before results notifications existed (or over 2 days ago): not sending.`); return; }

  const players = Object.fromEntries((await db.collection("players").get()).docs.map((d) => [d.id, d.data()]));
  const counted = Object.entries(players).filter(([, p]) => p.status !== "removed" && p.status !== "unpaid");
  const standing = counted.filter(([, p]) => p.status === "alive").length;
  const out = counted.filter(([, p]) => p.status === "out" && p.outGw === r.gw).length;
  const lives = Math.max(1, Math.min(3, Number(cfg.lives) || 1));
  const winnerId = cfg.winner && cfg.wonGw === r.gw ? cfg.winner : null;
  const summary = r.everyoneSurvived ? `Everyone left went out, so everyone survives. ${plural(standing, "player is", "players are")} still standing.`
    : `${out ? plural(out, "player", "players") + " knocked out" : "Nobody knocked out"}, ${standing} still standing.`;
  const title = `Last Man Standing: Gameweek ${r.gw} results`;

  const messages = tokens.map((token) => {
    const p = players[token.playerId], res = r.results && r.results[token.playerId];
    if (!p) return null;
    if (winnerId) {
      return { token, title: "Last Man Standing: we have a winner!", tag: "lms-result",
        body: token.playerId === winnerId ? `You're the last one standing! You've won Last Man Standing.` : `${players[winnerId] ? players[winnerId].nickname : "Someone"} is the last one standing after Gameweek ${r.gw}.` };
    }
    let body = `Gameweek ${r.gw} is settled. ${summary}`;
    if (res) {
      const team = res.team ? teamName(r, res.team) : null;
      const what = res.res === "D" ? "drew" : res.res === "L" ? "lost" : res.res === "X" ? "didn't play" : "";
      if (p.status === "out" && p.outGw === r.gw) body = `${team ? `${team} ${what}` : "No pick"} in Gameweek ${r.gw}, so you're out. ${summary}`;
      else if (res.lifeLost) { const left = Math.max(0, lives - (Number(p.lost) || 0)); body = `${team ? `${team} ${what}` : "No pick"} in Gameweek ${r.gw}, so you lost a life. ${plural(left, "life", "lives")} left. ${summary}`; }
      else if (p.status === "alive") body = `You're through Gameweek ${r.gw}! ${summary}`;
    }
    return { token, title, body, tag: "lms-result" };
  }).filter(Boolean);

  const sent = await sendEach(db, messages);
  await db.doc(`rounds/${r.gw}`).set({ resultsNotified: true }, { merge: true });
  console.log(`Gameweek ${r.gw} results sent to ${sent.sent} phone(s), ${sent.failed} failed.`);
}

// When a gameweek's picks close: tell each player still in which team they're on.
async function sendClosed(db, tokens, cfg) {
  const now = Date.now(), startGw = Number(cfg.startGw) || 1;
  const r = (await db.collection("rounds").get()).docs.map((d) => d.data())
    .filter((x) => typeof x.gw === "number" && x.gw >= startGw && ms(x.deadline) <= now)
    .sort((a, b) => b.gw - a.gw)[0];
  if (!r || r.closedNotified || r.processed) return;
  // Only for a deadline in the last 12 hours, so old gameweeks never trigger it.
  if (now - ms(r.deadline) > 12 * 3600e3) { await db.doc(`rounds/${r.gw}`).set({ closedNotified: true }, { merge: true }); return; }

  const players = Object.fromEntries((await db.collection("players").get()).docs.map((d) => [d.id, d.data()]));
  const picks = Object.fromEntries((await db.collection(`rounds/${r.gw}/picks`).get()).docs.map((d) => [d.id, d.data()]));
  const lives = Math.max(1, Math.min(3, Number(cfg.lives) || 1));
  const stillIn = Object.values(players).filter((p) => p.status === "alive").length;
  const pickedCount = Object.keys(picks).filter((id) => players[id] && players[id].status === "alive").length;
  const title = `Last Man Standing: Gameweek ${r.gw} picks closed`;

  const messages = tokens.map((token) => {
    const p = players[token.playerId];
    if (!p || p.status !== "alive") return null;
    const pick = picks[token.playerId];
    if (pick && pick.team) {
      const f = (r.fixtures || []).find((x) => x.home === pick.team || x.away === pick.team);
      const team = pick.teamName || teamName(r, pick.team);
      let vs = "";
      if (f) {
        const opp = f.home === pick.team ? `${f.awayName} at home` : `${f.homeName} away`;
        const k = ms(f.kickoff);
        vs = ` against ${opp}${Number.isNaN(k) ? "" : `, ${ukDay(k)} ${ukTime(k)}`}`;
      }
      return { token, title, tag: "lms-closed", body: `You're on ${team}${vs}. They need to win for you to go through. ${pickedCount} of ${stillIn} players picked. Good luck!` };
    }
    const left = lives - (Number(p.lost) || 0);
    const cost = left <= 1 ? "you'll be out" : "you'll lose a life";
    return { token, title, tag: "lms-closed", body: `You didn't pick a team for Gameweek ${r.gw}, so it counts as a defeat (${cost}). Message the organiser straight away if that's a mistake.` };
  }).filter(Boolean);

  const sent = await sendEach(db, messages);
  await db.doc(`rounds/${r.gw}`).set({ closedNotified: true }, { merge: true });
  console.log(`Gameweek ${r.gw} picks-closed message sent to ${sent.sent} phone(s), ${sent.failed} failed.`);
}

// When the organiser starts a new game, tell everyone with notifications on.
async function announceNewGame(db, tokens, cfg) {
  const n = Number(cfg.game) || 1;
  if (n < 2 || cfg.newGameAnnounced === n) return;
  const start = await db.doc(`rounds/${cfg.startGw}`).get();
  const dl = start.exists ? ms(start.data().deadline) : NaN;
  const when = Number.isNaN(dl) ? "" : ` Picks close ${ukDay(dl)} at ${ukTime(dl)}.`;
  const fee = Number(cfg.entryFee) || 0;
  const body = `Game ${n} starts in Gameweek ${cfg.startGw}.${when} Pay the organiser${fee ? ` the £${fee} entry fee` : ""} to join.`;
  const r = await send(db, tokens, "Last Man Standing: new game!", body, "lms-newgame");
  await db.doc("config/game").set({ newGameAnnounced: n }, { merge: true });
  console.log(`New game ${n} announced to ${r.sent} phone(s), ${r.failed} failed.`);
}

// Publish firestore.rules from the repo to Firebase (same as pasting it into the console).
async function publishRules() {
  const src = require("fs").readFileSync(require("path").join(__dirname, "firestore.rules"), "utf8");
  const rs = await admin.securityRules().releaseFirestoreRulesetFromSource(src);
  console.log(`RULES published: ${rs.name}, ${src.length} chars.`);
}

// Health check (no messages sent, no nicknames printed): the game settings and the latest gameweeks.
async function diagnose(db) {
  const show = (v) => (v && typeof v.toDate === "function" ? v.toDate().toISOString() : JSON.stringify(v));
  const cfg = (await db.doc("config/game").get()).data() || {};
  console.log("config/game:", Object.entries(cfg).map(([k, v]) => `${k}=${show(v)} (${v === null ? "null" : typeof v === "object" && v.toDate ? "timestamp" : typeof v})`).join(", "));
  const rs = (await db.collection("rounds").get()).docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.gw - b.gw);
  const now = Date.now();
  for (const r of rs.filter((x) => x.gw >= (Number(cfg.startGw) || 1) - 1 && x.gw <= (Number(cfg.startGw) || 1) + 4 || Math.abs(ms(x.deadline) - now) < 9 * 864e5)) {
    const picks = (await db.collection(`rounds/${r.id}/picks`).get()).size;
    console.log(`round doc "${r.id}": gw=${show(r.gw)} (${typeof r.gw}) deadline=${show(r.deadline)} (${r.deadline && r.deadline.toDate ? "timestamp" : typeof r.deadline}) processed=${show(r.processed)} teams=${(r.teams || []).length} fixtures=${(r.fixtures || []).length} picks=${picks}`);
    console.log("   kickoffs:", (r.fixtures || []).map((f) => `${f.home}-${f.away} ${show(f.kickoff)} ${f.status || ""}${f.result ? " " + f.result : ""}`).join(" | "));
    const fxTeams = new Set((r.fixtures || []).flatMap((f) => [f.home, f.away]));
    const missing = [...fxTeams].filter((t) => !(r.teams || []).includes(t));
    if (missing.length) console.log("   TEAMS MISSING FROM teams LIST:", missing.join(", "));
  }
  for (const r of rs.filter((x) => x.processed).slice(-1)) {
    const t = {}; (await db.collection(`rounds/${r.id}/picks`).get()).forEach((d) => (t[d.data().team] = (t[d.data().team] || 0) + 1));
    console.log(`latest settled GW${r.gw} picks by team:`, JSON.stringify(t), "settled at", show(r.processedAt));
  }
  const ps = (await db.collection("players").get()).docs.map((d) => d.data());
  const by = {}; ps.forEach((p) => (by[p.status] = (by[p.status] || 0) + 1));
  console.log("players by status:", JSON.stringify(by));
  console.log("used lists (alive players):", ps.filter((p) => p.status === "alive").map((p) => JSON.stringify(p.used || [])).join(" "));
  const sess = (await db.collection("sessions").get()).size, adm = (await db.collection("admins").get()).size;
  console.log(`sessions=${sess} admins=${adm}`);
  // Compare the published Firestore rules with firestore.rules in the repo.
  try {
    const live = (await admin.securityRules().getFirestoreRuleset()).source[0].content;
    const repo = require("fs").readFileSync(require("path").join(__dirname, "firestore.rules"), "utf8");
    const norm = (t) => t.replace(/\r/g, "").replace(/[ \t]+$/gm, "").trim();
    console.log(`RULES: published ${live.length} chars, repo ${repo.length} chars, same=${norm(live) === norm(repo)}`);
    if (norm(live) !== norm(repo)) {
      const a = norm(live).split("\n"), b = norm(repo).split("\n");
      let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
      console.log(`RULES first difference at line ${i + 1}:`);
      console.log("  published:", JSON.stringify(a.slice(i, i + 4)));
      console.log("  repo     :", JSON.stringify(b.slice(i, i + 4)));
      console.log(`  published has picks rule: ${/match \/picks\/\{pid\}/.test(live)}, payments rule: ${/payments/.test(live)}, lines ${a.length} vs ${b.length}`);
    }
  } catch (e) { console.log("RULES: couldn't read the published rules:", e.code || "", e.message); }
}

// ----- Match odds (the-odds-api.com free plan: 500 requests a month; one request covers every game).
const ODDS_EVERY_MS = 3 * 3600e3;
const ODDS_NAMES = [
  ["manchester city", "MCI"], ["man city", "MCI"], ["manchester united", "MUN"], ["man united", "MUN"], ["man utd", "MUN"],
  ["nottingham", "NFO"], ["nott'm", "NFO"], ["aston villa", "AVL"], ["crystal palace", "CRY"], ["west ham", "WHU"],
  ["newcastle", "NEW"], ["tottenham", "TOT"], ["spurs", "TOT"], ["brighton", "BHA"], ["bournemouth", "BOU"],
  ["brentford", "BRE"], ["arsenal", "ARS"], ["chelsea", "CHE"], ["everton", "EVE"], ["fulham", "FUL"],
  ["liverpool", "LIV"], ["leeds", "LEE"], ["sunderland", "SUN"], ["coventry", "COV"], ["hull", "HUL"],
  ["ipswich", "IPS"], ["wolverhampton", "WOL"], ["wolves", "WOL"], ["burnley", "BUR"], ["leicester", "LEI"],
  ["southampton", "SOU"], ["middlesbrough", "MID"], ["sheffield united", "SHU"], ["norwich", "NOR"], ["west brom", "WBA"],
];
const oddsCode = (name) => { const n = String(name).toLowerCase(); const hit = ODDS_NAMES.find(([k]) => n.includes(k)); return hit ? hit[1] : null; };
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function updateOdds(db) {
  const key = (process.env.ODDS_API_KEY || "").trim();
  if (!key) return;
  const now = Date.now();
  const due = (await db.collection("rounds").get()).docs.map((d) => d.data())
    .filter((r) => typeof r.gw === "number" && !r.processed && ms(r.deadline) > now && ms(r.deadline) < now + 8 * 864e5);
  if (!due.length || due.every((r) => r.oddsAt && now - ms(r.oddsAt) < ODDS_EVERY_MS)) return;
  let events;
  try {
    const res = await fetch(`https://api.the-odds-api.com/v4/sports/soccer_epl/odds?regions=uk&markets=h2h&oddsFormat=decimal&apiKey=${encodeURIComponent(key)}`);
    if (!res.ok) { console.log(`Odds: the odds service said ${res.status}. ${res.status === 401 ? "Check the ODDS_API_KEY secret." : ""}`); return; }
    console.log(`Odds: ${res.headers.get("x-requests-remaining") || "?"} requests left this month.`);
    events = await res.json();
  } catch (e) { console.log("Odds: couldn't reach the odds service:", e.message); return; }
  const byPair = new Map();
  for (const e of events || []) {
    const h = oddsCode(e.home_team), a = oddsCode(e.away_team);
    if (!h || !a) { console.log(`Odds: don't recognise "${e.home_team}" v "${e.away_team}"`); continue; }
    const prices = { h: [], d: [], a: [] };
    for (const b of e.bookmakers || []) for (const m of b.markets || []) if (m.key === "h2h") for (const o of m.outcomes || []) {
      const k = o.name === e.home_team ? "h" : o.name === e.away_team ? "a" : o.name === "Draw" ? "d" : null;
      if (k && o.price > 1) prices[k].push(o.price);
    }
    if (prices.h.length && prices.d.length && prices.a.length) byPair.set(`${h}|${a}`, { h: +median(prices.h).toFixed(2), d: +median(prices.d).toFixed(2), a: +median(prices.a).toFixed(2), books: Math.min(prices.h.length, prices.a.length) });
  }
  for (const r of due) {
    const odds = {};
    for (const f of r.fixtures || []) { const o = byPair.get(`${f.home}|${f.away}`); if (o) odds[`${f.home}-${f.away}`] = o; }
    await db.doc(`rounds/${r.gw}`).update({ odds, oddsAt: admin.firestore.FieldValue.serverTimestamp() });
    console.log(`Odds: Gameweek ${r.gw}, ${Object.keys(odds).length} of ${(r.fixtures || []).length} games priced.`);
  }
}

async function main() {
  const db = connect();
  if (!db) {
    if (process.env.TEST === "true") throw new Error("The FIREBASE_SERVICE_ACCOUNT secret is missing. Add it in GitHub: Settings > Secrets and variables > Actions.");
    console.log("Reminders aren't set up yet: add the FIREBASE_SERVICE_ACCOUNT secret to start sending them.");
    return;
  }
  if (process.env.PUBLISH_RULES === "true") return publishRules();
  if (process.env.DIAG === "true") return diagnose(db);
  const tokens = (await db.collection("pushTokens").get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  console.log(`${tokens.length} phone(s) have reminders on.`);

  if (process.env.TEST === "true") {
    const r = await send(db, tokens, "Last Man Standing", "Test reminder: notifications are working.", "lms-test");
    console.log(`Test sent to ${r.sent} phone(s), ${r.failed} failed.`);
    return;
  }

  const cfgSnap = await db.doc("config/game").get();
  const cfg = cfgSnap.exists ? cfgSnap.data() : {};
  await updateOdds(db).catch((e) => console.log("Odds: skipped,", e.message));
  await sendResults(db, tokens, cfg);
  await announceNewGame(db, tokens, cfg);
  if (cfg.winner) { console.log("The game is over: no reminders."); return; }
  await sendClosed(db, tokens, cfg);
  const startGw = Number(cfg.startGw) || 1;
  const now = Date.now();
  const rounds = (await db.collection("rounds").get()).docs.map((d) => d.data())
    .filter((r) => typeof r.gw === "number" && r.gw >= startGw && ms(r.deadline) > now)
    .sort((a, b) => a.gw - b.gw);
  const next = rounds[0];
  if (!next) { console.log("No upcoming gameweek."); return; }
  const left = ms(next.deadline) - now;
  console.log(`Next: Gameweek ${next.gw}, picks close in ${Math.round(left / 60000)} minutes.`);
  if (left > WINDOW_MS) { console.log("More than 4 hours to go: nothing to send yet."); return; }
  if (next.reminded2h) { console.log("Already reminded for this gameweek."); return; }

  const players = (await db.collection("players").get()).docs;
  const alive = new Set(players.filter((d) => d.data().status === "alive").map((d) => d.id));
  const picks = Object.fromEntries((await db.collection(`rounds/${next.gw}/picks`).get()).docs.map((d) => [d.id, d.data()]));
  const close = `${ukTime(ms(next.deadline))} ${ukDay(ms(next.deadline))}`;
  // Still to pick: a nudge. Already picked: which team they're on, with a chance to change it.
  const messages = tokens.filter((t) => alive.has(t.playerId)).map((token) => {
    const pick = picks[token.playerId];
    if (!pick || !pick.team) return { token, title: "Last Man Standing: time to pick", tag: "lms-reminder", body: `Picks for Gameweek ${next.gw} close at ${close}. You haven't picked yet.` };
    const f = (next.fixtures || []).find((x) => x.home === pick.team || x.away === pick.team);
    const team = pick.teamName || teamName(next, pick.team);
    const vs = f ? ` against ${f.home === pick.team ? `${f.awayName} at home` : `${f.homeName} away`}` : "";
    return { token, title: `Last Man Standing: you're on ${team}`, tag: "lms-reminder", body: `Your Gameweek ${next.gw} pick is ${team}${vs}. Changed your mind? You can swap until picks close at ${close}.` };
  });
  const r = await sendEach(db, messages);
  await db.doc(`rounds/${next.gw}`).set({ reminded2h: true, remindedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  const missing = [...alive].filter((id) => !picks[id]).length;
  console.log(`${missing} player(s) still to pick, ${alive.size - missing} picked. Reminder sent to ${r.sent} phone(s), ${r.failed} failed.`);
}

main().catch((e) => { console.error("::error::", e.message || e); process.exit(1); });
