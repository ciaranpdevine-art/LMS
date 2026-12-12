import * as CFG from "./firebase-config.js";
const { firebaseConfig } = CFG;

/* ---------------------------------------------------------------- setup */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Until Firebase settings are pasted into firebase-config.js, run with sample data on this phone.
const PREVIEW = !firebaseConfig || String(firebaseConfig.apiKey || "").startsWith("PASTE");
const FB = "https://www.gstatic.com/firebasejs/10.14.1/";
const F = PREVIEW
  ? await import("./preview.js")
  : Object.assign({}, ...(await Promise.all(["firebase-app", "firebase-auth", "firebase-firestore", "firebase-functions"].map((m) => import(FB + m + ".js")))));
const {
  initializeApp, getAuth, signInAnonymously, onAuthStateChanged, signOut,
  getFirestore, doc, collection, onSnapshot, setDoc, updateDoc, deleteDoc, serverTimestamp,
  getFunctions, httpsCallable, getDoc, getDocs, writeBatch,
} = F;

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const fns = getFunctions(app, "europe-west2");
if (!PREVIEW && (location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
  F.connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  F.connectFirestoreEmulator(db, "127.0.0.1", 8080);
  F.connectFunctionsEmulator(fns, "127.0.0.1", 5001);
}
if (PREVIEW) {
  const bar = document.createElement("div");
  bar.className = "preview";
  bar.innerHTML = `<p><b>Preview mode.</b> The players, fixtures and results are samples, and nothing you do leaves this phone. To join as a new player, use code <b>DEMO-0001</b> with any nickname. To see a player with history, use <b>DEMO-0002</b> with the nickname <b>Big Dave</b>. The organiser passcode is <b>demo</b>.</p><button class="btn small ghost" type="button" id="resetPreview">Start again</button>`;
  document.querySelector(".wrap").prepend(bar);
  $("#resetPreview").onclick = () => F.resetPreview();
  // Fill in the preview passcode.
  const pass = $("#orgPass");
  pass.value = "demo";
}
// Preview: stand-in server in preview.js. Real game: write straight to the database,
// where the security rules (firestore.rules) do the checking.
const call = (name) => (PREVIEW ? httpsCallable(fns, name) : async (data) => ({ data: await REAL[name](data || {}) }));
const oops = (message) => Object.assign(new Error(message), { code: "app/friendly" });
const REAL = {
  async login({ code, nickname }) {
    const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const nick = String(nickname || "").trim().replace(/\s+/g, " ");
    if (c.length !== 8) throw oops("Codes are 8 characters, like ABCD-2345.");
    if (!nick) throw oops("Enter a nickname.");
    let snap;
    try { snap = await getDoc(doc(db, "codes", c)); } catch { throw oops("Couldn't check your code. Check your connection and try again."); }
    if (!snap.exists()) throw oops("That code isn't recognised. Check it with the organiser.");
    const rec = snap.data(), session = { playerId: rec.playerId, code: c, at: serverTimestamp() };
    if (!rec.claimed) {
      if (!/^[A-Za-z0-9][A-Za-z0-9 ._'-]{1,19}$/.test(nick)) throw oops("Nicknames are 2 to 20 characters, using letters, numbers, spaces and . _ - ' only.");
      const start = S.rounds.find((r) => r.gw === startGw());
      if (start && ms(start.deadline) < Date.now()) throw oops("This game has already kicked off, so new players can't join. Ask the organiser about the next one.");
      const lower = nick.toLowerCase();
      if ((await getDoc(doc(db, "nicknames", lower))).exists()) throw oops("Someone already has that nickname. Try another.");
      const b = writeBatch(db);
      b.set(doc(db, "sessions", S.uid), session);
      b.set(doc(db, "players", rec.playerId), { nickname: nick, nicknameLower: lower, status: "alive", used: [], joinedAt: serverTimestamp() });
      b.set(doc(db, "nicknames", lower), { playerId: rec.playerId });
      b.update(doc(db, "codes", c), { claimed: true, nickname: nick, claimedAt: serverTimestamp() });
      try { await b.commit(); } catch { throw oops("Couldn't join with that code. Try again, and if it keeps happening ask the organiser for a new code."); }
    } else {
      const ps = await getDoc(doc(db, "players", rec.playerId));
      const p = ps.exists() ? ps.data() : null;
      if (!p || p.status === "removed") throw oops("This code has been switched off. Speak to the organiser.");
      if (p.nicknameLower !== nick.toLowerCase()) throw oops("That code is already in use. Enter the nickname you chose with it.");
      try { await setDoc(doc(db, "sessions", S.uid), session); } catch { throw oops("Couldn't sign you in. Try again."); }
    }
    return { playerId: rec.playerId };
  },
  async adminLogin({ passcode }) {
    const pass = String(passcode || "").trim();
    if (!S.uid) throw oops("Still connecting. Wait a moment and try again.");
    try { await setDoc(doc(db, "admins", S.uid), { pass, at: serverTimestamp() }); }
    catch (e) {
      await new Promise((r) => setTimeout(r, 800));
      if (String(e?.code || "").includes("permission-denied")) throw oops("That passcode isn't right. It must match the pass field in Firebase exactly, including capital letters.");
      throw oops(`Couldn't check the passcode (${e?.code || e?.message || "unknown error"}). Check your connection and try again.`);
    }
    return { ok: true };
  },
  async makePick({ gw, team }) {
    const pid = myId();
    if (!pid) throw oops("Enter your code first.");
    const r = S.rounds.find((x) => x.gw === gw);
    if (!r || ms(r.deadline) <= Date.now()) throw oops("Picks for that gameweek have closed.");
    const f = (r.fixtures || []).find((x) => x.home === team || x.away === team);
    if (!f) throw oops("That team doesn't play this gameweek.");
    const name = f.home === team ? f.homeName : f.awayName;
    if (usedTeams(pid, gw).has(team)) throw oops(`You've already used ${name}.`);
    try { await setDoc(doc(db, "rounds", String(gw), "picks", pid), { team, teamName: name, at: serverTimestamp() }); }
    catch { throw oops("Your pick didn't save. Check your connection and try again."); }
    return { gw, team, teamName: name };
  },
  async syncNow() {
    throw oops("Results update by themselves every hour.");
  },
};


const S = {
  uid: null, session: null, config: null, sync: null,
  players: {}, rounds: [], codes: {},
  picksByGw: {},      // gw -> {playerId: {team, teamName}} for rounds past their deadline
  myOpenPick: null,   // {gw, team, teamName} for the open round
  loaded: { config: false, players: false, rounds: false, session: false },
  view: "game", editingGw: null, lastShare: null,
};
const subs = { picks: {}, myPick: null, myPickGw: null, codes: null, session: null, admin: null };
const amAdmin = () => !!(S.session?.admin || S.adminOk);

/* ---------------------------------------------------------------- utils */
const ms = (t) => (t == null ? NaN : t instanceof Date ? t.getTime() : typeof t.toMillis === "function" ? t.toMillis() : typeof t === "string" ? Date.parse(t) : t.seconds * 1000);
const fmtWhen = (t) => {
  const d = new Date(ms(t));
  return {
    day: d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" }),
    time: d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }),
  };
};
function untilText(t) {
  const left = ms(t) - Date.now();
  if (!(left > 0)) return "Closed";
  const m = Math.floor(left / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return d ? `${d}d ${h}h` : h ? `${h}h ${mm}m` : `${mm}m`;
}
const RESCHEDULE_GRACE_MS = 4 * 24 * 3600 * 1000;
function effStatus(f, dl) {
  if (f.status === "finished" || f.status === "postponed") return f.status;
  if (dl && ms(f.kickoff) - dl > RESCHEDULE_GRACE_MS) return "postponed";
  return f.status;
}
function outcome(r, team) {
  if (!team) return "N";
  const f = (r.fixtures || []).find((x) => x.home === team || x.away === team);
  if (!f) return "X";
  const s = effStatus(f, ms(r.deadline));
  if (s === "postponed") return "P";
  if (s === "finished" && f.result) return f.result === "D" ? "D" : (f.result === "H") === (f.home === team) ? "W" : "L";
  if (s !== "finished" || f.hg == null || f.ag == null) return "?";
  const gf = f.home === team ? f.hg : f.ag, ga = f.home === team ? f.ag : f.hg;
  return gf > ga ? "W" : gf === ga ? "D" : "L";
}
const RES_WORD = { W: "won", D: "drew", L: "lost", P: "postponed", N: "no pick", X: "didn't play", "?": "to play" };
function teamName(r, code) {
  const f = (r?.fixtures || []).find((x) => x.home === code || x.away === code);
  return f ? (f.home === code ? f.homeName : f.awayName) : code || "—";
}
function errText(e, fallback) {
  if (!e || !e.message || String(e.code || "").includes("internal") || String(e.code || "").includes("unavailable")) return fallback;
  return String(e.message);
}
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); if (btn) { const o = btn.textContent; btn.textContent = "Copied"; setTimeout(() => (btn.textContent = o), 1500); } }
  catch {
    const t = document.createElement("textarea"); t.value = text; t.setAttribute("readonly", ""); t.style.cssText = "position:fixed;opacity:0;top:0"; document.body.appendChild(t); t.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch {} t.remove();
    if (btn) { const o = btn.textContent; btn.textContent = ok ? "Copied" : "Press and hold to copy"; setTimeout(() => (btn.textContent = o), 2000); }
  }
}

/* ---------------------------------------------------------------- game state */
function cfg() { return S.config || {}; }
const livesEach = () => Math.max(1, Math.min(3, Number(cfg().lives) || 1));
const livesLeft = (p) => Math.max(0, livesEach() - (Number(p?.lost) || 0));
const hearts = (p) => livesEach() > 1 ? `<span class="hearts" aria-label="${livesLeft(p)} of ${livesEach()} lives left">${"♥".repeat(livesLeft(p))}<i>${"♥".repeat(livesEach() - livesLeft(p))}</i></span>` : "";
const gameStarted = () => { const r = S.rounds.find((x) => x.gw === startGw()); return !!r && ms(r.deadline) <= Date.now(); };
function startGw() { return Number(cfg().startGw) || 1; }
function rounds() { return S.rounds.filter((r) => r.gw >= startGw()).sort((a, b) => a.gw - b.gw); }
function openRound() { const now = Date.now(); return rounds().find((r) => ms(r.deadline) > now) || null; }
function inPlayRound() { const now = Date.now(); return rounds().filter((r) => ms(r.deadline) <= now && !r.processed).pop() || null; }
// In this game: not switched off, and paid up for it ("unpaid" = carried over from the last game, not paid yet).
const inGame = (p) => !!p && p.status !== "removed" && p.status !== "unpaid";
function countedPlayers() { return Object.entries(S.players).filter(([, p]) => inGame(p)); }
function myId() { return S.session?.playerId || null; }
function me() { return myId() ? S.players[myId()] : null; }
function pickOf(gw, pid) {
  if (S.picksByGw[gw]?.[pid]) return S.picksByGw[gw][pid];
  if (pid === myId() && S.myOpenPick?.gw === gw) return S.myOpenPick;
  return null;
}
function resultOf(r, pid) {
  if (r.processed && r.results?.[pid]) return r.results[pid].res;
  const p = pickOf(r.gw, pid);
  return outcome(r, p?.team);
}
function usedTeams(pid, beforeGw) {
  const s = new Map();
  for (const r of rounds()) if (r.gw < beforeGw) { const p = pickOf(r.gw, pid); if (p?.team) s.set(p.team, r.gw); }
  return s;
}

/* ---------------------------------------------------------------- subscriptions */
function subscribePublic() {
  watchGames();
  onSnapshot(doc(db, "config", "game"), (s) => { S.config = s.exists() ? s.data() : null; S.loaded.config = true; render(); }, showLoadError);
  onSnapshot(collection(db, "players"), (s) => { const o = {}; s.forEach((d) => (o[d.id] = d.data())); S.players = o; S.loaded.players = true; render(); }, showLoadError);
  onSnapshot(collection(db, "rounds"), (s) => {
    // Remember whether the server has confirmed the list (an offline cache can look empty).
    if (!(s.metadata && s.metadata.fromCache) || s.docs.length) S.roundsConfirmed = true;
    S.rounds = s.docs.map((d) => d.data()).filter((r) => typeof r.gw === "number");
    S.loaded.rounds = true; syncPickSubs(); render();
  }, showLoadError);
}
function showLoadError() {
  $("#bootPanel").hidden = false;
  $("#bootPanel").innerHTML = `<h2>Can't reach the game</h2><p class="sub">Check your connection and reload. If it keeps happening, tell the organiser.</p>`;
}
// Subscribe to everyone's picks for rounds whose deadline has passed, and to my own pick for the open round.
function syncPickSubs() {
  const now = Date.now();
  for (const r of rounds()) {
    if (ms(r.deadline) <= now && !subs.picks[r.gw]) {
      subs.picks[r.gw] = onSnapshot(collection(db, "rounds", String(r.gw), "picks"), (s) => {
        const o = {}; s.forEach((d) => (o[d.id] = d.data())); S.picksByGw[r.gw] = o; render();
      }, () => {});
    }
  }
  const o = openRound(), pid = myId();
  const want = o && pid ? `${o.gw}/${pid}` : null;
  if (want !== subs.myPickGw) {
    if (subs.myPick) subs.myPick();
    subs.myPick = null; subs.myPickGw = want; S.myOpenPick = null;
    if (want) {
      subs.myPick = onSnapshot(doc(db, "rounds", String(o.gw), "picks", pid), (s) => {
        S.myOpenPick = s.exists() ? { gw: o.gw, ...s.data() } : null; render();
      }, () => {});
    }
  }
}
// Organiser only: who has picked in the open gameweek. Only the player ids are kept, never the teams.
function watchOpenPicks() {
  if (!amAdmin()) return;
  const o = openRound(), gw = o ? o.gw : null;
  if (subs.openPicksGw === gw) return;
  if (subs.openPicks) subs.openPicks();
  subs.openPicks = null; subs.openPicksGw = gw; S.openPicked = null;
  if (gw == null) return;
  subs.openPicks = onSnapshot(collection(db, "rounds", String(gw), "picks"), (c) => {
    const ids = new Set(); c.forEach((d) => ids.add(d.id)); S.openPicked = { gw, ids }; renderOrg();
  }, () => { subs.openPicks = null; subs.openPicksGw = undefined; });
}
function renderPickStatus() {
  const el = $("#pickStatus"); if (!el) return;
  const o = openRound();
  if (!o) { el.innerHTML = `<h2>Who's picked</h2><p class="note">No gameweek is open for picks right now.</p>`; return; }
  const alive = countedPlayers().filter(([, p]) => p.status === "alive").sort((a, b) => a[1].nickname.localeCompare(b[1].nickname));
  const w = fmtWhen(o.deadline);
  if (!S.openPicked || S.openPicked.gw !== o.gw) { el.innerHTML = `<h2>Who's picked</h2><p class="note">Loading Gameweek ${o.gw}…</p>`; return; }
  const ids = S.openPicked.ids;
  const notifOn = new Set(Object.values(S.tokens || {}).map((t) => t.playerId));
  const todo = alive.filter(([id]) => !ids.has(id)), done = alive.filter(([id]) => ids.has(id));
  const name = ([id, p], cls) => `<span class="ps-name ${cls}">${esc(p.nickname)}${cls === "todo" && !PREVIEW && CFG.vapidKey && !notifOn.has(id) ? `<small>no reminders</small>` : ""}</span>`;
  el.innerHTML = `<h2>Who's picked</h2>
    <p class="note">Gameweek ${o.gw} · picks close ${esc(w.day)} ${esc(w.time)}. Teams stay hidden until then.</p>
    <div class="ps-count"><b>${done.length}</b> of ${alive.length} picked</div>
    ${todo.length ? `<h4 class="ps-h">Still to pick (${todo.length})</h4><div class="ps-list">${todo.map((x) => name(x, "todo")).join("")}</div>` : `<p class="ps-all">Everyone still in has picked.</p>`}
    ${done.length ? `<h4 class="ps-h">Picked (${done.length})</h4><div class="ps-list">${done.map((x) => name(x, "done")).join("")}</div>` : ""}`;
}
function watchTokens() {
  if (PREVIEW || !amAdmin() || subs.tokens) return;
  subs.tokens = onSnapshot(collection(db, "pushTokens"), (c) => { const o = {}; c.forEach((d) => (o[d.id] = d.data())); S.tokens = o; renderOrg(); }, () => { subs.tokens = null; });
}
// Organiser only: who has paid this game and how. Stored in payments/g{game}_{playerId}.
function watchPayments() {
  if (PREVIEW && !S.payments) S.payments = {};
  if (PREVIEW || !amAdmin() || subs.payments) return;
  subs.payments = onSnapshot(collection(db, "payments"), (c) => { const o = {}; c.forEach((d) => (o[d.id] = d.data())); S.payments = o; renderOrg(); }, () => { subs.payments = null; });
}
const payKey = (pid) => `g${Number(cfg().game) || 1}_${pid}`;
const PAY_METHODS = [["paypal", "PayPal"], ["monzo", "Monzo"], ["cash", "Cash"]];
async function savePayment(pid, data) {
  const key = payKey(pid), next = { ...(S.payments?.[key] || {}), ...data, playerId: pid, game: Number(cfg().game) || 1, at: serverTimestamp() };
  if (PREVIEW) { S.payments[key] = next; renderMoney(); return; }
  try { await setDoc(doc(db, "payments", key), next); }
  catch { const m = $("#moneyMsg"); if (m) { m.className = "msg err"; m.textContent = "That didn't save. If this keeps happening, the Firebase rules need updating."; } }
}
function renderMoney() {
  const el = $("#moneyBox"); if (!el) return;
  watchPayments();
  if (!S.payments) { el.innerHTML = `<p class="note">Loading…</p>`; return; }
  const fee = Number(cfg().entryFee) || 0, money = (n) => `£${n.toLocaleString("en-GB", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
  const list = countedPlayers().sort((a, b) => a[1].nickname.localeCompare(b[1].nickname));
  const pots = Object.fromEntries(PAY_METHODS.map(([k]) => [k, 0]));
  let paid = 0, noMethod = 0;
  list.forEach(([id]) => { const r = S.payments[payKey(id)]; if (r?.paid) { paid++; if (pots[r.method] != null) pots[r.method]++; else noMethod++; } });
  const owed = list.length - paid;
  const pot = (label, n, cls = "") => `<div class="pot ${cls}"><span>${label}</span><b>${money(n * fee)}</b><small>${n} player${n === 1 ? "" : "s"}</small></div>`;
  el.innerHTML = `
    <div class="pots">${PAY_METHODS.map(([k, l]) => pot(l, pots[k])).join("")}${noMethod ? pot("Method not set", noMethod) : ""}${pot("Total in", paid, "total")}${pot("Still owed", owed, owed ? "owed" : "")}</div>
    ${fee ? "" : `<p class="note">Set the entry fee on the Game tab to see amounts.</p>`}
    <div class="list paylist">${list.map(([id, p]) => {
      const r = S.payments[payKey(id)] || {};
      return `<div class="item payrow${r.paid ? " is-paid" : ""}"><label class="paytick"><input type="checkbox" data-paid-for="${esc(id)}"${r.paid ? " checked" : ""}><span class="nm">${esc(p.nickname)}</span></label>
        <select data-method-for="${esc(id)}" aria-label="How ${esc(p.nickname)} paid"><option value="">Method…</option>${PAY_METHODS.map(([k, l]) => `<option value="${k}"${r.method === k ? " selected" : ""}>${l}</option>`).join("")}</select></div>`;
    }).join("") || `<div class="empty">No players in this game yet.</div>`}</div>`;
  el.querySelectorAll("[data-paid-for]").forEach((c) => (c.onchange = () => savePayment(c.dataset.paidFor, { paid: c.checked })));
  el.querySelectorAll("[data-method-for]").forEach((sel) => (sel.onchange = () => savePayment(sel.dataset.methodFor, sel.value ? { method: sel.value, paid: true } : { method: "" })));
}
function watchCodes() {
  if (!amAdmin() || subs.codes) return;
  subs.codes = onSnapshot(collection(db, "codes"), (c) => { const o = {}; c.forEach((d) => (o[d.id] = d.data())); S.codes = o; renderOrg(); }, () => { subs.codes = null; });
}
function subscribeSession(uid) {
  if (subs.session) subs.session();
  subs.session = onSnapshot(doc(db, "sessions", uid), (s) => {
    S.session = s.exists() ? s.data() : {};
    S.loaded.session = true;
    watchCodes(); syncPickSubs(); render();
    if (S.session.playerId && S.session.playerId !== REM.for) { REM.for = S.session.playerId; checkReminders().then(renderReminders); }
  }, () => { S.session = {}; S.loaded.session = true; render(); });
  if (!PREVIEW) {
    if (subs.admin) subs.admin();
    subs.admin = onSnapshot(doc(db, "admins", uid), (s) => { S.adminOk = s.exists(); watchCodes(); render(); }, () => {});
  }
}

/* ---------------------------------------------------------------- render */
function ready() { return Object.values(S.loaded).every(Boolean); }

function render() {
  if (!ready()) return;
  $("#bootPanel").hidden = true;
  renderBoard();
  renderWinner();
  const inOrg = S.view === "org";
  $("#orgArea").hidden = !inOrg;
  $("#orgLink").hidden = inOrg;
  $("#backLink").hidden = !inOrg;
  $("#signOutBtn").hidden = !(S.session?.playerId || amAdmin());
  const p = me();
  $("#whoBtn").hidden = !p;
  if (p) $("#whoBtn").textContent = p.nickname;
  if (inOrg) { $("#joinPanel").hidden = true; $("#gameArea").hidden = true; renderOrg(); return; }
  if (!p) { $("#joinPanel").hidden = false; $("#gameArea").hidden = true; return; }
  $("#joinPanel").hidden = true; $("#gameArea").hidden = false;
  renderStatus(); renderRules(); renderRound(); renderTable(); renderHistory(); renderPlan(); renderReminders();
}

function renderBoard() {
  const c = cfg(), n = countedPlayers().length, alive = countedPlayers().filter(([, p]) => p.status === "alive").length;
  $("#season").textContent = c.season ? `Premier League survivor game · ${c.season}` : "Premier League survivor game";
  $("#sLeft").textContent = n ? `${alive}/${n}` : "0";
  $("#sPot").textContent = "£" + ((Number(c.entryFee) || 0) * n).toLocaleString("en-GB");
  const fee = Number(c.entryFee) || 0;
  $("#joinFee").textContent = fee ? ` (£${fee.toLocaleString("en-GB")})` : "";
  const o = openRound();
  $("#sRound").textContent = o ? `GW${o.gw}` : "—";
  $("#sClock").textContent = o ? untilText(o.deadline) : "—";
  const clock = document.querySelector("[data-clock]");
  if (clock && o) clock.textContent = untilText(o.deadline) === "Closed" ? "Picks closed" : untilText(o.deadline) + " to go";
}

function renderWinner() {
  const b = $("#winnerBanner"), w = cfg().winner;
  if (!w) { b.hidden = true; return; }
  const n = countedPlayers().length;
  b.hidden = false; b.className = "banner";
  b.innerHTML = `<span class="hand">${esc(S.players[w]?.nickname || "Someone")}</span><h2>Last one standing</h2><p class="sub">Takes the £${((Number(cfg().entryFee) || 0) * n).toLocaleString("en-GB")} pot after Gameweek ${esc(cfg().wonGw)}.</p>`;
}

function renderRules() {
  const n = livesEach(), el = $("#ruleLives");
  if (!el) return;
  el.innerHTML = n > 1
    ? `<b>Win and you're through.</b> A draw, a defeat or a missed pick costs you a life. Everyone starts with ${n} lives; lose them all and you're out.`
    : `<b>Win and you're through.</b> A draw or a defeat and you're out. Forget to pick and you're out too.`;
}
function renderStatus() {
  const p = me(), sp = $("#statusPanel"), w = cfg().winner;
  const others = countedPlayers().filter(([id, x]) => x.status === "alive" && id !== myId()).length;
  const survived = rounds().filter((r) => r.processed && ["W", "P"].includes(r.results?.[myId()]?.res)).length;
  let stamp, head, line;
  if (w === myId()) { stamp = `<div class="stamp won">WINNER</div>`; head = "You've won it"; line = "Last one standing. Go and collect the pot."; }
  else if (p.status === "unpaid") {
    const st = S.rounds.find((r) => r.gw === startGw()), fee = Number(cfg().entryFee) || 0;
    stamp = `<div class="stamp warn">NEW<br>GAME</div>`; head = "A new game is starting";
    line = `${cfg().game ? `Game ${esc(cfg().game)}` : "The new game"} starts in Gameweek ${startGw()}${st ? `, and picks close ${esc(fmtWhen(st.deadline).day)} ${esc(fmtWhen(st.deadline).time)}` : ""}. Pay the organiser${fee ? ` the £${fee} entry fee` : ""} to join, and they'll switch you in.`;
  }
  else if (p.status === "removed") { stamp = `<div class="stamp out">OFF</div>`; head = "Your entry's switched off"; line = "Speak to the organiser if that's a mistake."; }
  else if (p.status === "out") {
    const o = p.outResult || {}, r = S.rounds.find((x) => x.gw === p.outGw);
    stamp = `<div class="stamp out">OUT<small>GW${esc(p.outGw)}</small></div>`;
    head = "You're out";
    line = o.team ? `${esc(teamName(r, o.team))} ${o.res === "D" ? "drew" : o.res === "L" ? "lost" : RES_WORD[o.res] || ""} in Gameweek ${esc(p.outGw)}.` : `No pick in Gameweek ${esc(p.outGw)}.`;
    line += " You can still follow the table.";
  } else if (w) { stamp = `<div class="stamp">IN</div>`; head = "Game over"; line = `${esc(S.players[w]?.nickname || "Someone")} won this one.`; }
  else {
    stamp = `<div class="stamp">STILL<br>IN</div>`;
    head = survived ? `Survived ${survived} round${survived > 1 ? "s" : ""}` : "You're in";
    line = `${others} other${others === 1 ? "" : "s"} still in.`;
    if (livesEach() > 1) {
      const left = livesLeft(p);
      const last = rounds().filter((r) => r.processed && r.results?.[myId()]?.lifeLost).pop();
      const lostNote = last ? (() => { const x = last.results[myId()]; return x.team ? `${esc(teamName(last, x.team))} ${x.res === "D" ? "drew" : "lost"} in Gameweek ${last.gw}, so you lost a life. ` : `No pick in Gameweek ${last.gw}, so you lost a life. `; })() : "";
      line = `${lostNote}${hearts(p)} ${left} of ${livesEach()} lives left. ${line}`;
      if (left === 1 && livesEach() > 1) stamp = `<div class="stamp warn">LAST<br>LIFE</div>`;
    }
  }
  sp.innerHTML = `<div class="status"><div class="say"><div class="name">${esc(p.nickname)}</div><h2>${head}</h2><p>${line}</p></div>${stamp}</div>`;
}

const X_SVG = `<svg viewBox="0 0 42 42" aria-hidden="true"><path d="M9 10 C17 18 24 25 33 33"/><path d="M33 9 C25 17 18 25 8 34"/></svg>`;
let freshPick = null;

// Decimal odds -> the nearest usual UK fraction (2.0 -> "Evs", 1.67 -> "4/6").
const FRACS = ["1/10","1/8","1/7","1/6","1/5","2/9","1/4","2/7","3/10","1/3","4/11","2/5","4/9","1/2","8/15","4/7","8/13","4/6","8/11","4/5","5/6","10/11","1/1","11/10","6/5","5/4","11/8","6/4","13/8","7/4","15/8","2/1","9/4","5/2","11/4","3/1","10/3","7/2","4/1","9/2","5/1","11/2","6/1","13/2","7/1","15/2","8/1","9/1","10/1","11/1","12/1","14/1","16/1","18/1","20/1","25/1","33/1","40/1","50/1","66/1","100/1"]
  .map((f) => { const [a, b] = f.split("/").map(Number); return [f, a / b]; });
function frac(dec) {
  const x = Number(dec) - 1; if (!(x > 0)) return "";
  const best = FRACS.reduce((m, f) => (Math.abs(Math.log(f[1] / x)) < Math.abs(Math.log(m[1] / x)) ? f : m));
  return best[0] === "1/1" ? "Evs" : best[0];
}

// Each team's last few recorded results, oldest first: [{r:"W", vs:"Chelsea (h)", when}]
function formGuide(n = 3) {
  const res = (f) => f.result || (f.hg != null && f.ag != null ? (f.hg > f.ag ? "H" : f.hg === f.ag ? "D" : "A") : null);
  const games = S.rounds.flatMap((r) => (r.fixtures || []).filter((f) => f.status === "finished" && res(f)).map((f) => ({ ...f, result: res(f) })))
    .sort((a, b) => ms(b.kickoff) - ms(a.kickoff));
  const out = {};
  for (const f of games) {
    for (const [code, home] of [[f.home, true], [f.away, false]]) {
      const list = out[code] || (out[code] = []);
      if (list.length >= n) continue;
      const r = f.result === "D" ? "D" : (f.result === "H") === home ? "W" : "L";
      list.push({ r, vs: `${home ? f.awayName : f.homeName} (${home ? "h" : "a"})` });
    }
  }
  for (const k in out) out[k].reverse();
  return out;
}
const formHtml = (list) => (list && list.length ? `<span class="form" aria-label="Last ${list.length}: ${list.map((x) => ({ W: "won", D: "drew", L: "lost" }[x.r]) + " v " + x.vs).join(", ")}">${list.map((x) => `<i class="f${x.r}" title="${esc(x.vs)}">${x.r}</i>`).join("")}</span>` : "");

function renderRound() {
  const rp = $("#roundPanel"), o = openRound(), live = inPlayRound(), pid = myId(), p = me();
  let h = "";
  if (live) {
    const pk = pickOf(live.gw, pid), res = pk ? outcome(live, pk.team) : "N";
    const f = pk && (live.fixtures || []).find((x) => x.home === pk.team || x.away === pk.team);
    const score = f && (f.status === "finished" || f.status === "live") && f.hg != null && f.ag != null ? `${f.hg}–${f.ag}` : "";
    const vs = f ? ` v ${esc(f.home === pk.team ? f.awayName : f.homeName)}` : "";
    h += `<div class="inplay"><div class="what"><b>Gameweek ${live.gw} is under way</b><span>${pk ? `You went with ${esc(pk.teamName || teamName(live, pk.team))}${vs}${score ? `, ${score}` : ""}` : "You didn't pick this round"}</span></div>${pk ? `<span class="res ${res === "?" ? "q" : res}">${res === "?" ? (f?.status === "live" ? "Live" : "To play") : ({ W: "Won", D: "Drew", L: "Lost", P: "Postponed" }[res] || esc(RES_WORD[res]))}</span>` : ""}</div>`;
  }
  if (!o) {
    rp.innerHTML = h + `<div class="sheet"><h2>Next round</h2><div class="empty">The next gameweek's fixtures appear here once they're confirmed.</div></div>`;
    return;
  }
  const waiting = false;
  const canPick = p.status === "alive" && !cfg().winner && !waiting;
  const myPick = S.myOpenPick?.gw === o.gw ? S.myOpenPick : null;
  const used = usedTeams(pid, o.gw);
  const k = fmtWhen(o.deadline);
  const say = waiting && p.status === "alive" ? "Picks for this gameweek open within the hour."
    : !canPick ? "You're not picking any more, but here are this week's games."
    : myPick ? `You've gone with <span class="hand">${esc(myPick.teamName || teamName(o, myPick.team))}</span>. Tap another team to change your mind.`
    : (() => { const pl = getPlan()[o.gw]; return pl ? `You pencilled in <span class="hand">${esc(teamName(o, pl))}</span> for this week. Tap it to make it your pick.` : "Tap the team you think will win."; })();
  h += `<div class="coupon${canPick ? "" : " closed"}"><div class="coupon-head"><h2>Gameweek ${o.gw}</h2><div class="closes">Picks close<b>${esc(k.day)}, ${esc(k.time)}</b><span data-clock>${untilText(o.deadline)} to go</span></div></div><div class="coupon-say">${say}</div>`;
  const form = formGuide(3);
  const side = (code, name, cls, price) => {
    const picked = myPick?.team === code, u = used.has(code) && !picked;
    const fresh = picked && freshPick === code ? " fresh" : "";
    const label = picked ? `${name}, your pick` : u ? `${name}, used in gameweek ${used.get(code)}` : `Pick ${name}`;
    return `<button class="pick ${cls}${picked ? " picked" : ""}${u ? " used" : ""}${fresh}" data-pick="${esc(code)}" ${!canPick || u ? "disabled" : ""} aria-pressed="${picked}" aria-label="${esc(label)}"><span class="box">${picked ? X_SVG : u ? `<span class="gw">${used.get(code)}</span>` : ""}</span><span class="tn">${esc(name)}${form[code] || price ? `<span class="meta">${formHtml(form[code])}${price ? `<small class="odds">${esc(frac(price))}</small>` : ""}</span>` : ""}</span></button>`;
  };
  const odds = o.odds || {};
  let priced = 0;
  [...(o.fixtures || [])].sort((a, b) => ms(a.kickoff) - ms(b.kickoff)).forEach((f, i) => {
    const t = fmtWhen(f.kickoff);
    const od = f.status === "postponed" ? null : odds[`${f.home}-${f.away}`];
    if (od) priced++;
    const mid = f.status === "postponed" ? `P–P<small>postponed</small>` : `${esc(t.time)}<small>${esc(t.day)}</small>${od ? `<small class="odds">Draw ${esc(frac(od.d))}</small>` : ""}`;
    h += `<div class="line"><span class="no">${i + 1}</span>${side(f.home, f.homeName, "home", od?.h)}<div class="ko">${mid}</div>${side(f.away, f.awayName, "away", od?.a)}</div>`;
  });
  if (Object.keys(form).length) h += `<p class="odds-note">Form: each team's last 3 results, most recent on the right (W win, D draw, L loss).</p>`;
  if (priced) h += `<p class="odds-note">Odds are the average across UK bookmakers, updated every few hours${o.oddsAt ? ` (last ${esc(fmtWhen(o.oddsAt).time)} ${esc(fmtWhen(o.oddsAt).day)})` : ""}. A guide only: shorter odds mean more likely to win.</p>`;
  h += `<div class="coupon-foot msg" id="pickMsg" role="status"></div></div>`;
  rp.innerHTML = h;
  freshPick = null;
  rp.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => makePick(o.gw, b.dataset.pick, b)));
}

async function makePick(gw, team, btn) {
  document.querySelectorAll("[data-pick]").forEach((b) => (b.disabled = true));
  const m = () => $("#pickMsg");
  if (m()) { m().className = "coupon-foot msg"; m().textContent = "Marking your coupon…"; }
  try {
    const r = await call("makePick")({ gw, team });
    S.myOpenPick = { gw, team, teamName: r.data.teamName };
    freshPick = team;
    render();
    if (m()) { m().className = "coupon-foot msg"; m().textContent = `${r.data.teamName} it is. Good luck.`; }
  } catch (e) {
    render();
    if (m()) { m().className = "coupon-foot msg err"; m().textContent = errText(e, "Your pick didn't save. Try again."); }
  }
}

// Picks list for one player. Other players' picks only appear once each deadline has passed.
function historyItems(pid) {
  const p = S.players[pid];
  if (!p) return [];
  const now = Date.now(), o = openRound(), self = pid === myId();
  const rs = rounds().filter((r) => ms(r.deadline) <= now || (self && o && r.gw === o.gw));
  const rows = [];
  for (const r of [...rs].reverse()) {
    if (r.processed && r.results && !r.results[pid]) continue; // joined after this round
    if (p.status === "out" && r.gw > p.outGw) continue;
    const pk = pickOf(r.gw, pid), open = o && r.gw === o.gw;
    if (!pk) {
      rows.push(`<li><span class="gwk">GW${r.gw}</span><div class="mp"><b>${open ? "No pick yet" : "No pick"}</b><span>${open ? `Picks close ${esc(fmtWhen(r.deadline).day)}, ${esc(fmtWhen(r.deadline).time)}` : "Missed the deadline"}</span></div>${open ? "" : `<span class="res N">Out</span>`}</li>`);
      continue;
    }
    const f = (r.fixtures || []).find((x) => x.home === pk.team || x.away === pk.team);
    const home = f && f.home === pk.team;
    const opp = f ? `${home ? "v" : "at"} ${esc(home ? f.awayName : f.homeName)}` : "";
    const res = open ? "?" : resultOf(r, pid);
    const played = f && (f.status === "finished" || f.status === "live") && f.hg != null;
    const score = played ? (home ? `${f.hg}–${f.ag}` : `${f.ag}–${f.hg}`) : "";
    const when = f ? `${fmtWhen(f.kickoff).day}, ${fmtWhen(f.kickoff).time}` : "";
    const badge = open ? `<span class="res q">Can change</span>`
      : res === "?" ? `<span class="res q">${f?.status === "live" ? "Live" : "To play"}</span>`
      : `<span class="res ${res}">${res === "W" ? "Won" : res === "D" ? "Drew" : res === "L" ? "Lost" : res === "P" ? "Postponed" : esc(RES_WORD[res])}</span>`;
    rows.push(`<li><span class="gwk">GW${r.gw}</span><div class="mp"><b class="hand">${esc(pk.teamName || teamName(r, pk.team))}</b><span>${opp}${score ? `, ${score}` : when ? `, ${esc(when)}` : ""}${pk.byOrganiser ? " · added by organiser" : ""}</span></div>${badge}</li>`);
  }
  return rows;
}
// Every team that appears in the fixtures, A to Z.
function allTeams() {
  const all = new Map();
  for (const r of S.rounds) for (const f of r.fixtures || []) { all.set(f.home, f.homeName); all.set(f.away, f.awayName); }
  return [...all.entries()].sort((a, b) => a[1].localeCompare(b[1]));
}

function renderHistory() {
  const pid = myId(), p = me(), el = $("#historyBody"), left = $("#teamsLeft");
  if (!pid || !p) return;
  const o = openRound();
  const rows = historyItems(pid);
  el.innerHTML = rows.length ? `<ul class="mine">${rows.join("")}</ul>` : `<div class="empty">Your picks will build up here, week by week. Make your first one on the Coupon tab.</div>`;
  const used = usedTeams(pid, o ? o.gw : Infinity);
  const current = o && S.myOpenPick?.gw === o.gw ? S.myOpenPick.team : null;
  const teams = allTeams();
  const avail = teams.filter(([c]) => !used.has(c)).length;
  const planned = new Map(Object.entries(getPlan()).map(([g, t]) => [t, g]));
  left.innerHTML = `<p class="note">${avail} of ${teams.length} still available.${planned.size ? ` ${planned.size} pencilled in on your plan.` : ""}</p><div class="chips">${teams.map(([c, n]) => {
    const u = used.has(c), pl = !u && c !== current && planned.get(c);
    return `<span class="chip-t${u ? " gone" : ""}${c === current ? " now" : ""}${pl ? " planned" : ""}">${esc(n)}${u ? `<small>GW${used.get(c)}</small>` : c === current ? "<small>this week</small>" : pl ? `<small>plan GW${pl}</small>` : ""}</span>`;
  }).join("")}</div>`;
}

// Tap a player on the table to see their picks and the teams they've got left.
function playerDetail(pid) {
  const p = S.players[pid], o = openRound(), mine = myId(), self = pid === mine;
  const rows = historyItems(pid);
  const used = usedTeams(pid, Infinity);
  const teams = allTeams();
  const left = teams.filter(([c]) => !used.has(c));
  const myUsed = mine ? usedTeams(mine, o ? o.gw : Infinity) : null;
  const meAlive = me()?.status === "alive";
  const both = !self && meAlive && p.status === "alive" && myUsed ? left.filter(([c]) => !myUsed.has(c)) : null;
  const chips = teams.map(([c, n]) => {
    const u = used.has(c), shared = both && both.length <= 10 && both.some(([x]) => x === c);
    return `<span class="chip-t${u ? " gone" : ""}${shared ? " shared" : ""}">${esc(n)}${u ? `<small>GW${used.get(c)}</small>` : ""}</span>`;
  }).join("");
  return `<div class="pdetail">
    <h4>${self ? "Your picks" : `${esc(p.nickname)}'s picks`}</h4>
    ${rows.length ? `<ul class="mine">${rows.join("")}</ul>` : `<p class="note">No picks to show yet. Picks appear once each deadline passes.</p>`}
    <h4>Teams left <span class="note">${left.length} of ${teams.length}</span></h4>
    <div class="chips">${chips}</div>
    ${both ? `<p class="note both">${!both.length ? "You don't have any teams left in common." : both.length > 10 ? `You both still have ${both.length} of the same teams left.` : `<b>You both still have ${both.length}:</b> ${esc(both.map(([, n]) => n).join(", "))}. They're outlined in blue.`}</p>` : ""}
    ${!self && o ? `<p class="note">${esc(p.nickname)}'s Gameweek ${o.gw} pick stays hidden until picks close.</p>` : ""}
  </div>`;
}

function renderTable() {
  const el = $("#tableBody"), list = countedPlayers();
  if (!list.length) { el.innerHTML = `<div class="empty">Nobody's joined yet.</div>`; return; }
  const now = Date.now(), shown = rounds().filter((r) => ms(r.deadline) <= now), w = cfg().winner;
  list.sort(([, pa], [, pb]) => {
    const oa = pa.status === "alive" ? 999 : pa.outGw || 0, ob = pb.status === "alive" ? 999 : pb.outGw || 0;
    return ob - oa || pa.nickname.localeCompare(pb.nickname);
  });
  const rows = list.map(([id, p]) => {
    const out = p.status === "out", cls = w === id ? "winner" : out ? "out" : "", open = S.openPlayer === id;
    const tag = w === id ? "Winner" : out ? `Out GW${esc(p.outGw)}` : livesEach() > 1 ? `${hearts(p)} Standing` : "Standing";
    const hist = shown.map((r) => {
      if (out && r.gw > p.outGw) return "";
      if (r.processed && r.results && !r.results[id]) return "";
      const pk = pickOf(r.gw, id), res = resultOf(r, id);
      if (!pk) return `<span class="res N" title="Gameweek ${r.gw}: no pick">GW${r.gw} –</span>`;
      return `<span class="res ${res === "?" ? "q" : res}" title="Gameweek ${r.gw}: ${esc(pk.teamName || pk.team)}, ${esc(RES_WORD[res])}">${esc(pk.team)}</span>`;
    }).join("");
    return `<li class="${cls}${open ? " open" : ""}"><button class="prow" type="button" data-player="${esc(id)}" aria-expanded="${open}"><span class="nm">${esc(p.nickname)}${id === myId() ? `<span class="you">you</span>` : ""}</span><span class="tag">${tag}</span><span class="chev" aria-hidden="true"></span></button>${hist ? `<div class="hist">${hist}</div>` : ""}${open ? playerDetail(id) : ""}</li>`;
  }).join("");
  const notes = shown.filter((r) => r.everyoneSurvived).map((r) => `<p class="board-note">Gameweek ${r.gw}: everyone left went out, so everyone survived.</p>`).join("");
  el.innerHTML = `${pickChart(shown[shown.length - 1], list)}<ul class="board">${rows}</ul>${notes}`;
  el.querySelectorAll("[data-chartteam]").forEach((b) => (b.onclick = () => { const t = b.dataset.chartteam; S.chartTeam = S.chartTeam?.team === t ? null : { gw: shown[shown.length - 1].gw, team: t }; renderTable(); }));
  el.querySelectorAll("[data-player]").forEach((b) => (b.onclick = () => { S.openPlayer = S.openPlayer === b.dataset.player ? null : b.dataset.player; renderTable(); }));
}

// Small bar chart of who picked what in the latest gameweek whose picks are public.
// Tap a bar to see who picked that team.
function pickChart(r, list) {
  if (!r) return "";
  const counts = {}, NONE = "__none";
  let total = 0;
  list.forEach(([id, p]) => {
    if (p.status === "out" && p.outGw < r.gw) return;
    if (r.processed && r.results && !r.results[id]) return;
    const pk = pickOf(r.gw, id), key = pk ? pk.team : NONE;
    const c = counts[key] || (counts[key] = { n: 0, who: [], name: pk ? pk.teamName || teamName(r, pk.team) : "No pick", res: pk ? resultOf(r, id) : "N" });
    c.n++; c.who.push(p.nickname); total++;
  });
  const bars = Object.entries(counts).filter(([k]) => k !== NONE).sort((a, b) => b[1].n - a[1].n || a[1].name.localeCompare(b[1].name));
  if (counts[NONE]) bars.push([NONE, counts[NONE]]);
  if (!bars.length) return "";
  const max = Math.max(...bars.map(([, c]) => c.n));
  if (S.chartTeam && (S.chartTeam.gw !== r.gw || !counts[S.chartTeam.team])) S.chartTeam = null;
  const sel = S.chartTeam?.team;
  const rowsHtml = bars.map(([key, c]) => {
    const cls = c.res === "?" ? "q" : c.res, on = sel === key;
    const row = `<button type="button" class="pc-row${on ? " on" : ""}" data-chartteam="${esc(key)}" aria-expanded="${on}"><span class="pc-team">${esc(key === NONE ? "None" : key)}</span><span class="pc-track"><span class="pc-bar ${cls}" style="width:${Math.max(6, (c.n / max) * 100)}%"></span></span><span class="pc-n">${c.n}</span></button>`;
    if (!on) return row;
    const word = key === NONE ? "" : c.res === "?" ? "to play" : RES_WORD[c.res] || "";
    const who = [...c.who].sort((a, b) => a.localeCompare(b));
    return row + `<div class="pc-who"><div class="pc-who-h"><b>${esc(c.name)}</b>${word ? `<span class="res ${cls}">${esc(word[0].toUpperCase() + word.slice(1))}</span>` : ""}</div><div class="pc-names">${who.map((n) => `<span>${esc(n)}</span>`).join("")}</div></div>`;
  }).join("");
  return `<div class="pickchart"><h3><span class="pc-title">Gameweek ${r.gw} picks</span><span class="pc-count">${total} player${total === 1 ? "" : "s"}</span></h3>${rowsHtml}<p class="pc-hint">Tap a team to see who picked it.</p></div>`;
}

/* ---------------------------------------------------------------- plan ahead (saved on this phone) */
const planKey = () => `lms-plan-${myId()}`;
function getPlan() { try { return JSON.parse(localStorage.getItem(planKey())) || {}; } catch { return {}; } }
function setPlan(p) { try { localStorage.setItem(planKey(), JSON.stringify(p)); } catch {} }
const planOpen = new Set();

function renderPlan() {
  const pid = myId(), p = me(), box = $("#planRounds"), sum = $("#planSummary");
  if (!pid || !p) return;
  const o = openRound(), now = Date.now();
  const future = rounds().filter((r) => ms(r.deadline) > now && (!o || r.gw > o.gw));
  const plan = getPlan();
  // forget plans for weeks that have arrived or teams already used
  const used = usedTeams(pid, o ? o.gw : Infinity);
  const current = o && S.myOpenPick?.gw === o.gw ? S.myOpenPick.team : null;
  let tidy = false;
  for (const gw of Object.keys(plan)) {
    if (!future.some((r) => r.gw === Number(gw)) || used.has(plan[gw])) { delete plan[gw]; tidy = true; }
  }
  if (tidy) setPlan(plan);
  const plannedAt = new Map(Object.entries(plan).map(([gw, t]) => [t, Number(gw)]));
  const nameOf = (r, c) => teamName(r, c);

  if (p.status !== "alive" || cfg().winner) {
    sum.innerHTML = `<p class="note">You're not in the game any more, but you can still look at what's coming up.</p>`;
  } else {
    const n = Object.keys(plan).length;
    const chips = future.slice(0, 8).map((r) => `<button class="pchip${plan[r.gw] ? " set" : ""}" data-jump="${r.gw}" type="button"><small>GW${r.gw}</small>${plan[r.gw] ? esc(nameOf(r, plan[r.gw])) : "?"}</button>`).join("");
    sum.innerHTML = `<div class="pnow">${o ? `This week (GW${o.gw}): ${current ? `<b class="hand">${esc(S.myOpenPick.teamName || nameOf(o, current))}</b>` : "<b>not picked yet</b>"}` : ""}</div>
      <div class="pchips">${chips}</div>
      <div class="row center"><span class="note">${n ? `${n} week${n === 1 ? "" : "s"} pencilled in.` : "Nothing pencilled in yet. Open a gameweek below and tap a team."}</span>${n ? `<button class="btn small ghost" id="planClear" type="button">Rub it all out</button>` : ""}</div>`;
    sum.querySelectorAll("[data-jump]").forEach((b) => (b.onclick = () => {
      planOpen.add(Number(b.dataset.jump)); renderPlan();
      document.querySelector(`[data-plan-gw="${b.dataset.jump}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }));
    const clr = $("#planClear");
    if (clr) clr.onclick = () => twoTap(clr, () => { setPlan({}); renderPlan(); renderHistory(); });
  }

  if (!future.length) { box.innerHTML = `<div class="sheet"><div class="empty">Fixtures for later gameweeks will appear here once they're published.</div></div>`; return; }
  const canPlan = p.status === "alive" && !cfg().winner;
  box.innerHTML = future.map((r) => {
    const first = fmtWhen(r.deadline), mine = plan[r.gw];
    const lines = [...(r.fixtures || [])].sort((a, b) => ms(a.kickoff) - ms(b.kickoff)).map((f) => {
      const t = fmtWhen(f.kickoff);
      const side = (code, name, cls) => {
        const u = used.has(code), cur = code === current, here = mine === code, other = plannedAt.has(code) && !here ? plannedAt.get(code) : null;
        const tag = u ? `used GW${used.get(code)}` : cur ? "this week" : other ? `GW${other}` : "";
        const dis = !canPlan || u || cur;
        return `<button class="pteam ${cls}${here ? " here" : ""}${u || cur ? " gone" : ""}${other ? " elsewhere" : ""}" data-plan="${r.gw}:${esc(code)}" type="button" ${dis ? "disabled" : ""} aria-pressed="${here}"><span class="tn">${esc(name)}</span>${tag ? `<small>${tag}</small>` : ""}</button>`;
      };
      return `<div class="pline">${side(f.home, f.homeName, "home")}<span class="pko">${esc(t.time)}<small>${esc(t.day)}</small></span>${side(f.away, f.awayName, "away")}</div>`;
    }).join("");
    return `<details class="plan-gw" data-plan-gw="${r.gw}" ${planOpen.has(r.gw) ? "open" : ""}><summary><b>GW${r.gw}</b><span class="pd">${esc(first.day)}</span><span class="pp${mine ? " set" : ""}">${mine ? esc(nameOf(r, mine)) : "not planned"}</span></summary><div class="plines">${lines}</div></details>`;
  }).join("") + `<p class="plan-foot">Kick-off times further ahead are provisional and often move for TV.</p>`;

  box.querySelectorAll("details").forEach((d) => d.addEventListener("toggle", () => { const g = Number(d.dataset.planGw); d.open ? planOpen.add(g) : planOpen.delete(g); }));
  box.querySelectorAll("[data-plan]").forEach((b) => (b.onclick = () => {
    const [gw, team] = b.dataset.plan.split(":"), pl = getPlan();
    if (pl[gw] === team) delete pl[gw];
    else { for (const g of Object.keys(pl)) if (pl[g] === team) delete pl[g]; pl[gw] = team; }
    setPlan(pl); renderPlan(); renderHistory();
  }));
}

/* ---------------------------------------------------------------- organiser */
function renderOrg() {
  if (S.view !== "org" || !ready()) return;
  const isAdmin = amAdmin();
  $("#orgLogin").hidden = isAdmin; $("#orgTools").hidden = !isAdmin;
  if (!isAdmin) return;

  // codes
  const codes = Object.entries(S.codes).sort((a, b) => ms(b[1].createdAt) - ms(a[1].createdAt));
  $("#codeList").innerHTML = codes.length ? `<div class="list">${codes.map(([code, c]) => {
    const p = c.playerId && S.players[c.playerId];
    const state = c.claimed ? `joined as ${esc(p?.nickname || c.nickname)}${p?.status === "removed" ? " (switched off)" : ""}` : "not used yet";
    return `<div class="item"><div class="who-l"><b class="mono">${fmtCode(code)}</b><span class="note">${esc(c.label)} · ${state}</span></div><div class="row">${c.claimed ? "" : `<button class="btn small ghost" data-copymsg="${esc(code)}">Copy message</button><button class="btn small ghost" data-copylink="1">Copy link</button><button class="btn small ghost" data-delcode="${esc(code)}">Delete</button>`}</div></div>`;
  }).join("")}</div>` : `<div class="empty">No codes yet. Create one above when someone pays.</div>`;
  wireShare($("#codeList"));
  $("#codeList").querySelectorAll("[data-delcode]").forEach((b) => (b.onclick = () => twoTap(b, () => deleteDoc(doc(db, "codes", b.dataset.delcode)))));

  // players
  const ps = Object.entries(S.players).sort((a, b) => (a[1].status === "unpaid" ? 0 : 1) - (b[1].status === "unpaid" ? 0 : 1) || a[1].nickname.localeCompare(b[1].nickname));
  const n = countedPlayers().length;
  $("#playerList").innerHTML = ps.length ? `<p class="note">${n} paid player${n === 1 ? "" : "s"} · pot £${((Number(cfg().entryFee) || 0) * n).toLocaleString("en-GB")}</p><div class="list">${ps.map(([id, p]) => {
    const st = p.status === "unpaid" ? "Not paid for this game yet" : p.status === "removed" ? "Switched off" : p.status === "out" ? `Out GW${p.outGw}` : "Standing";
    const action = p.status === "unpaid" ? `<button class="btn small go" data-paid="${id}" type="button">Mark as paid</button>`
      : p.status === "removed" ? `<button class="btn small ghost" data-restore="${id}">Switch back on</button>` : `<button class="btn small ghost" data-remove="${id}">Switch off</button>`;
    const fix = overrideRounds(id).length ? `<button class="btn small ghost" data-override="${id}" type="button">Add missed pick</button>` : "";
    return `<div class="item"><div class="who-l"><b>${esc(p.nickname)}</b><span class="note">${hearts(p)} ${st}</span></div><div class="row">${fix}${action}</div></div>`;
  }).join("")}</div>` : `<div class="empty">Players appear here once they enter their code.</div>`;
  $("#playerList").querySelectorAll("[data-remove]").forEach((b) => (b.onclick = () => twoTap(b, () => updateDoc(doc(db, "players", b.dataset.remove), { status: "removed", prevStatus: S.players[b.dataset.remove].status }))));
  $("#playerList").querySelectorAll("[data-restore]").forEach((b) => (b.onclick = () => updateDoc(doc(db, "players", b.dataset.restore), { status: S.players[b.dataset.restore].prevStatus || "alive" })));
  $("#playerList").querySelectorAll("[data-override]").forEach((b) => (b.onclick = () => openOverride(b.dataset.override)));
  $("#playerList").querySelectorAll("[data-paid]").forEach((b) => (b.onclick = () => updateDoc(doc(db, "players", b.dataset.paid), { status: "alive" })));
  renderNewGame();
  renderOrgBadges();
  watchTokens();
  watchOpenPicks();
  renderPickStatus();
  renderMoney();
  const rc = $("#remindCount");
  if (rc) {
    const on = new Set(Object.values(S.tokens || {}).map((t) => t.playerId).filter((id) => inGame(S.players[id])));
    rc.textContent = PREVIEW || !CFG.vapidKey ? "" : `Reminders: ${on.size} of ${countedPlayers().length} player${countedPlayers().length === 1 ? " has" : "s have"} turned them on.`;
  }

  // sync info

  if (S.editingGw == null) renderRoundAdmin();

  // settings (fill once, don't overwrite while typing)
  const lv = $("#setLives");
  if (document.activeElement !== lv && !lv.dataset.touched) lv.value = String(livesEach());
  lv.disabled = gameStarted();
  $("#livesNote").textContent = gameStarted() ? "Lives are locked now the game has started." : "Choose before the first kick-off. 1 means straight knock-out.";
  for (const [id, key] of [["#setSeason", "season"], ["#setStart", "startGw"], ["#setFee", "entryFee"]]) {
    const el = $(id); if (document.activeElement !== el && !el.dataset.touched) el.value = cfg()[key] ?? (key === "startGw" ? "" : "");
  }
}
function twoTap(btn, fn) {
  if (btn.dataset.confirm) { fn(); return; }
  btn.dataset.confirm = "1"; const o = btn.textContent; btn.textContent = "Tap again to confirm";
  setTimeout(() => { if (btn.isConnected) { btn.textContent = o; delete btn.dataset.confirm; } }, 4000);
}
const fmtCode = (c) => (c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c);
function shareText(code) {
  return `You're in Last Man Standing, our Premier League last-one-standing game.\n\nYour code: ${fmtCode(code)}\n\nOpen the game here:\n${siteLink()}\n\nEnter the code and choose a nickname. Then pick a team each week. Keep the code to yourself: it's your login.`;
}
const siteLink = () => location.origin + location.pathname;
function shareButtons(code) {
  const link = siteLink();
  return `<div class="sharelink"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(link)}</a></div>
  <div class="row" style="margin-top:8px">${navigator.share ? `<button class="btn small" type="button" data-sendmsg="${esc(code)}">Send…</button>` : ""}<button class="btn small${navigator.share ? " ghost" : ""}" type="button" data-copymsg="${esc(code)}">Copy message</button><button class="btn small ghost" type="button" data-copylink="1">Copy link</button></div>`;
}
function wireShare(root) {
  root.querySelectorAll("[data-copymsg]").forEach((b) => (b.onclick = () => copyText(shareText(b.dataset.copymsg), b)));
  root.querySelectorAll("[data-copylink]").forEach((b) => (b.onclick = () => copyText(siteLink(), b)));
  root.querySelectorAll("[data-sendmsg]").forEach((b) => (b.onclick = () => navigator.share({ text: shareText(b.dataset.sendmsg) }).catch(() => {})));
}
function newCode() {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", r = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(r, (x) => a[x % a.length]).join("");
}
function newId() {
  const r = crypto.getRandomValues(new Uint8Array(15));
  return Array.from(r, (x) => x.toString(16).padStart(2, "0")).join("");
}
/* ---------------------------------------------------------------- organiser: fixtures and results */
const NAME2CODE = {
  "Arsenal": "ARS", "Aston Villa": "AVL", "Bournemouth": "BOU", "Brentford": "BRE", "Brighton": "BHA",
  "Chelsea": "CHE", "Coventry": "COV", "Crystal Palace": "CRY", "Everton": "EVE", "Fulham": "FUL",
  "Hull": "HUL", "Ipswich": "IPS", "Leeds": "LEE", "Liverpool": "LIV", "Man City": "MCI",
  "Man United": "MUN", "Newcastle": "NEW", "Nott'm Forest": "NFO", "Sunderland": "SUN", "Tottenham": "TOT",
};
// UK clock time <-> exact moment, allowing for British Summer Time.
function londonOffset(t) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(t));
  const g = (k) => Number(p.find((x) => x.type === k).value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - Math.floor(t / 60000) * 60000;
}
function londonToIso(local) {
  const [d, tm] = String(local).split("T"), [y, mo, da] = d.split("-").map(Number), [h, mi] = tm.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, da, h, mi);
  let t = wall;
  for (let i = 0; i < 3; i++) t = wall - londonOffset(t);
  return new Date(t).toISOString();
}
function isoToLondon(iso) {
  const t = ms(iso); if (Number.isNaN(t)) return "";
  return new Date(t + londonOffset(t)).toISOString().slice(0, 16);
}
const resolved = (f) => ["finished", "postponed"].includes(f.status);
const firstKick = (fx) => { const live = fx.filter((f) => f.status !== "postponed"); const t = (live.length ? live : fx).map((f) => ms(f.kickoff)); return new Date(Math.min(...t)); };

async function loadSeason(btn) {
  const m = $("#syncMsg");
  btn.disabled = true; m.className = "msg"; m.textContent = "Loading fixtures…";
  try {
    const { FIXTURES, SEASON } = await import("./fixtures.js?v=9");
    const byGw = new Map();
    for (const [gw, when, home, away] of FIXTURES) {
      if (!NAME2CODE[home] || !NAME2CODE[away]) throw oops(`Unknown team in the fixture list: ${!NAME2CODE[home] ? home : away}.`);
      if (!byGw.has(gw)) byGw.set(gw, []);
      byGw.get(gw).push({ id: `${gw}-${byGw.get(gw).length + 1}`, home: NAME2CODE[home], homeName: home, away: NAME2CODE[away], awayName: away, kickoff: londonToIso(when), status: "scheduled", hg: null, ag: null, result: null });
    }
    // Without the confirmed list of gameweeks, existing ones could be reloaded and their results wiped.
    if (!S.roundsConfirmed) throw oops("Can't reach the game right now. Check your connection and try again.");
    const now = Date.now(), have = new Set(S.rounds.map((r) => r.gw));
    let start = Number(cfg().startGw) || 0;
    if (!start) start = [...byGw.entries()].filter(([, fx]) => firstKick(fx).getTime() > now).map(([g]) => g).sort((a, b) => a - b)[0];
    if (!start) throw oops("Every gameweek in the fixture list has already started.");
    const b = writeBatch(db);
    let n = 0;
    for (const [gw, fx] of byGw) {
      if (gw < start || have.has(gw)) continue;
      fx.sort((a, z) => ms(a.kickoff) - ms(z.kickoff));
      b.set(doc(db, "rounds", String(gw)), { gw, fixtures: fx, deadline: firstKick(fx), teams: [...new Set(fx.flatMap((f) => [f.home, f.away]))], processed: false });
      n++;
    }
    b.set(doc(db, "config", "game"), { startGw: start, season: cfg().season || SEASON, entryFee: Number(cfg().entryFee) || 0 }, { merge: true });
    await b.commit();
    m.textContent = n ? `Loaded ${n} gameweeks, from Gameweek ${start} to the end of the season.` : "All the fixtures were already loaded.";
  } catch (e) { m.className = "msg err"; m.textContent = errText(e, "Couldn't load the fixtures. Check you're signed in as organiser and try again."); }
  finally { btn.disabled = false; }
}

// Copy kick-off times from fixtures.js onto gameweeks already in the game. Only touches matches
// with no result yet, and only moves the deadline of gameweeks whose picks haven't closed.
async function updateTimes(btn) {
  const m = $("#syncMsg");
  btn.disabled = true; m.className = "msg"; m.textContent = "Checking kick-off times…";
  try {
    const { FIXTURES } = await import("./fixtures.js?v=9");
    const when = new Map(FIXTURES.map(([gw, t, h, a]) => [`${gw}|${NAME2CODE[h]}|${NAME2CODE[a]}`, londonToIso(t)]));
    const now = Date.now(), b = writeBatch(db), changed = [];
    let moved = 0;
    for (const r of rounds()) {
      if (r.processed) continue;
      const open = ms(r.deadline) > now;
      let n = 0;
      const fx = (r.fixtures || []).map((f) => {
        const t = when.get(`${r.gw}|${f.home}|${f.away}`);
        if (!t || f.result || f.status === "postponed" || ms(t) === ms(f.kickoff)) return f;
        // Never move a match that has already kicked off, or move one into the past.
        if (ms(f.kickoff) <= now || ms(t) <= now) return f;
        n++; return { ...f, kickoff: t };
      });
      if (!n) continue;
      const upd = { fixtures: fx };
      if (open) upd.deadline = firstKick(fx);
      b.update(doc(db, "rounds", String(r.gw)), upd);
      changed.push(r.gw); moved += n;
    }
    if (!changed.length) { m.textContent = "All kick-off times are already up to date."; return; }
    await b.commit();
    m.textContent = `Updated ${moved} kick-off time${moved === 1 ? "" : "s"} in Gameweek${changed.length === 1 ? "" : "s"} ${changed.join(", ")}. Deadlines follow the first kick-off.`;
  } catch (e) { m.className = "msg err"; m.textContent = errText(e, "Couldn't update the times. Check you're signed in as organiser and try again."); }
  finally { btn.disabled = false; }
}

function renderRoundAdmin() {
  const el = $("#roundAdmin"), now = Date.now();
  if (!S.rounds.length) {
    el.innerHTML = `<div class="empty">No fixtures yet. Load the season to add every gameweek from the next one to Gameweek 38.<div class="row" style="justify-content:center"><button class="btn go" type="button" id="loadSeason">Load season fixtures</button></div></div>`;
    $("#loadSeason").onclick = (e) => loadSeason(e.currentTarget);
    return;
  }
  const all = rounds();
  const todo = all.filter((r) => !r.processed && ms(r.deadline) <= now);
  const upcoming = all.filter((r) => ms(r.deadline) > now);
  const settled = all.filter((r) => r.processed).slice(-4).reverse();
  const row = (r) => {
    const fx = r.fixtures || [], fin = fx.filter(resolved).length;
    const picks = S.picksByGw[r.gw] ? Object.keys(S.picksByGw[r.gw]).length : null;
    const k = fmtWhen(r.deadline);
    const state = r.processed ? "Settled" : ms(r.deadline) > now ? `Picks close ${k.day} ${k.time}` : `${fin} of ${fx.length} results in`;
    const btn = r.processed ? `<button class="btn small ghost" data-edit="${r.gw}" type="button">Correct results</button>` : ms(r.deadline) > now ? `<button class="btn small ghost" data-edit="${r.gw}" type="button">Change times</button>` : `<button class="btn small go" data-edit="${r.gw}" type="button">Enter results</button>`;
    return `<div class="item"><div class="who-l"><b>GW${r.gw}</b><span class="note">${state}${picks != null ? ` · ${picks} pick${picks === 1 ? "" : "s"}` : ""}</span></div>${btn}</div>`;
  };
  const showAll = S.showAllRounds;
  el.innerHTML = (todo.length ? `<h3>Waiting for results</h3><div class="list">${todo.map(row).join("")}</div>` : "")
    + `<h3>Coming up</h3><div class="list">${(showAll ? upcoming : upcoming.slice(0, 3)).map(row).join("") || `<div class="empty">No more gameweeks.</div>`}</div>`
    + (upcoming.length > 3 ? `<div class="row"><button class="btn small ghost" id="toggleRounds" type="button">${showAll ? "Show fewer" : `Show all ${upcoming.length} gameweeks`}</button></div>` : "")
    + (settled.length ? `<h3>Settled</h3><div class="list">${settled.map(row).join("")}</div>` : "")
    + `<div class="row" style="margin-top:14px"><button class="btn small ghost" id="updateTimes" type="button">Update kick-off times</button></div><p class="note">Brings in TV kick-off times from the latest fixture list. Results and closed deadlines aren't changed.</p>`;
  $("#updateTimes").onclick = (e) => updateTimes(e.currentTarget);
  el.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => editRound(Number(b.dataset.edit))));
  const tg = $("#toggleRounds"); if (tg) tg.onclick = () => { S.showAllRounds = !showAll; renderRoundAdmin(); };
}

function editRound(gw) {
  S.editingGw = gw;
  const r = S.rounds.find((x) => x.gw === gw), el = $("#roundAdmin");
  const started = ms(r.deadline) <= Date.now(), fixing = !!r.processed;
  // In a settled gameweek, a match someone picked is locked: changing it would change who went out.
  const pickedTeams = new Set(Object.values(r.results || {}).map((x) => x && x.team).filter(Boolean));
  const locked = (f) => fixing && (pickedTeams.has(f.home) || pickedTeams.has(f.away));
  const fx = [...(r.fixtures || [])].sort((a, b) => ms(a.kickoff) - ms(b.kickoff));
  const cur = (f) => (f.status === "postponed" ? "P" : f.result || (f.status === "finished" && f.hg != null ? (f.hg > f.ag ? "H" : f.hg === f.ag ? "D" : "A") : ""));
  el.innerHTML = `<h3>Gameweek ${gw}${fixing ? ": correct results" : ""}</h3><p class="note">${fixing ? "This gameweek is settled. Correcting a result here fixes the record and the form guide only. Matches that a player picked are locked, because changing them would change who went out." : started ? "Pick the result of each match once it's finished. When every match has a result, players are knocked out automatically. If the first kick-off was set too early by mistake, change it back to the right time and save to reopen picks." : "Picks close at the first kick-off. Change a time here if a match moves."}</p>
    <div class="list">${fx.map((f) => `
      <div class="item res-item${locked(f) ? " locked" : ""}" data-id="${esc(f.id)}"><div class="who-l"><b>${esc(f.homeName)} v ${esc(f.awayName)}</b>
        ${fixing ? `<span class="note">${locked(f) ? "Locked: a player picked this match" : esc(`${fmtWhen(f.kickoff).day} ${fmtWhen(f.kickoff).time}`)}</span>` : `<label class="kick">Kick-off (UK time)<input type="datetime-local" data-k="${esc(f.id)}" value="${esc(isoToLondon(f.kickoff))}"></label>`}</div>
        <div class="seg" role="radiogroup" aria-label="Result of ${esc(f.homeName)} v ${esc(f.awayName)}">
          ${[["H", f.homeName], ["D", "Draw"], ["A", f.awayName], ["P", "Postponed"], ["", "Not played"]].map(([v, t]) => `<button type="button" role="radio" data-r="${esc(f.id)}" data-v="${v}" aria-checked="${cur(f) === v}" ${(!started && v && v !== "P") || locked(f) || (fixing && !v) ? "disabled" : ""}>${esc(v === "H" || v === "A" ? `${t} win` : t)}</button>`).join("")}
        </div></div>`).join("")}</div>
    <div class="row"><button class="btn go" id="saveRes" type="button">Save</button><button class="btn ghost" id="cancelRes" type="button">Cancel</button></div><div class="msg" id="resMsg" role="status"></div>`;
  el.querySelectorAll("[data-r]").forEach((b) => (b.onclick = () => {
    el.querySelectorAll(`[data-r="${CSS.escape(b.dataset.r)}"]`).forEach((x) => x.setAttribute("aria-checked", String(x === b)));
  }));
  $("#cancelRes").onclick = () => { S.editingGw = null; renderOrg(); };
  $("#saveRes").onclick = async () => {
    const msg = $("#resMsg"), save = $("#saveRes");
    if (fixing) {
      let changed = 0;
      const fixtures = (r.fixtures || []).map((f) => {
        if (locked(f)) return f;
        const v = el.querySelector(`[data-r="${CSS.escape(f.id)}"][aria-checked="true"]`)?.dataset.v ?? "";
        if (!v || v === cur(f)) return f;
        changed++;
        return v === "P" ? { ...f, status: "postponed", result: null, hg: null, ag: null } : { ...f, status: "finished", result: v, hg: null, ag: null };
      });
      if (!changed) { S.editingGw = null; renderOrg(); return; }
      save.disabled = true; msg.className = "msg"; msg.textContent = "Saving…";
      try {
        await updateDoc(doc(db, "rounds", String(gw)), { fixtures });
        S.editingGw = null; renderOrg();
        $("#syncMsg").className = "msg"; $("#syncMsg").textContent = `Gameweek ${gw}: ${changed} result${changed === 1 ? "" : "s"} corrected. Nobody's game was affected.`;
      } catch (e) { msg.className = "msg err"; msg.textContent = errText(e, "Couldn't save. Check your connection and try again."); save.disabled = false; }
      return;
    }
    const fixtures = (r.fixtures || []).map((f) => {
      const pick = el.querySelector(`[data-r="${CSS.escape(f.id)}"][aria-checked="true"]`)?.dataset.v ?? "";
      const k = el.querySelector(`[data-k="${CSS.escape(f.id)}"]`)?.value;
      const kickoff = k ? londonToIso(k) : f.kickoff;
      const status = pick === "P" ? "postponed" : pick ? "finished" : "scheduled";
      return { ...f, kickoff, status, result: pick && pick !== "P" ? pick : null, hg: null, ag: null };
    });
    const upd = { fixtures };
    // The deadline follows the first kick-off. Once it has passed it stays put, unless the organiser
    // moves every kick-off back into the future before any result is in, which reopens picks.
    const newDl = firstKick(fixtures);
    const reopen = started && newDl.getTime() > Date.now() && !fixtures.some((f) => f.status === "finished");
    if (!started || reopen) upd.deadline = newDl;
    save.disabled = true; msg.className = "msg"; msg.textContent = "Saving…";
    try {
      await updateDoc(doc(db, "rounds", String(gw)), upd);
      const fresh = { ...r, ...upd };
      let note = "Saved.";
      if (reopen) note = `Saved. Picks for Gameweek ${gw} are open again until ${fmtWhen(newDl).day} ${fmtWhen(newDl).time}.`;
      else if (started && fixtures.every(resolved)) note = await settleRound(fresh);
      else if (started) note = `Saved. ${fixtures.filter((f) => !resolved(f)).length} match${fixtures.filter((f) => !resolved(f)).length === 1 ? "" : "es"} still to go before anyone is knocked out.`;
      S.editingGw = null; renderOrg();
      $("#syncMsg").className = "msg"; $("#syncMsg").textContent = note;
    } catch (e) { msg.className = "msg err"; msg.textContent = errText(e, "Couldn't save. Check your connection and try again."); save.disabled = false; }
  };
}

// Every match has a result: record used teams, knock players out, find a winner.
async function settleRound(r) {
  const earlier = rounds().filter((x) => x.gw < r.gw && !x.processed);
  if (earlier.length) return `Saved. Gameweek ${r.gw} will be settled once Gameweek ${earlier[0].gw} has all its results.`;
  const picksSnap = await getDocs(collection(db, "rounds", String(r.gw), "picks"));
  const picks = {};
  picksSnap.forEach((d) => (picks[d.id] = d.data().team));
  const counted = Object.entries(S.players).filter(([, p]) => inGame(p));
  const alive = counted.filter(([, p]) => p.status === "alive").map(([id]) => id);
  const results = {}, fallen = [];
  const lives = livesEach();
  for (const id of alive) {
    const team = picks[id] || null, res = outcome(r, team);
    results[id] = { team, res };
    if (!(res === "W" || res === "P")) fallen.push(id);
  }
  // Players on their last life go out. If that would knock out everyone left, nobody loses anything.
  const lastLife = fallen.filter((id) => (Number(S.players[id]?.lost) || 0) + 1 >= lives);
  const everyone = alive.length > 0 && lastLife.length === alive.length;
  const out = everyone ? [] : lastLife;
  const lifeLost = everyone ? [] : fallen;
  lifeLost.forEach((id) => (results[id].lifeLost = true));
  const b = writeBatch(db);
  for (const [id, p] of counted) {
    const upd = {};
    if (picks[id]) upd.used = [...new Set([...(p.used || []), picks[id]])];
    if (lifeLost.includes(id)) upd.lost = (Number(p.lost) || 0) + 1;
    if (out.includes(id)) Object.assign(upd, { status: "out", outGw: r.gw, outResult: results[id] });
    if (Object.keys(upd).length) b.update(doc(db, "players", id), upd);
  }
  b.update(doc(db, "rounds", String(r.gw)), { processed: true, processedAt: serverTimestamp(), results, everyoneSurvived: everyone });
  const left = alive.filter((id) => !out.includes(id));
  if (left.length === 1 && counted.length > 1) b.set(doc(db, "config", "game"), { winner: left[0], wonGw: r.gw }, { merge: true });
  await b.commit();
  if (left.length === 1 && counted.length > 1) return `Gameweek ${r.gw} settled. ${S.players[left[0]]?.nickname || "Someone"} is the last one standing!`;
  if (everyone) return `Gameweek ${r.gw} settled. Everyone left went out, so they all survive to the next round.`;
  const lostOnly = lifeLost.length - out.length;
  const koText = out.length ? `${out.length} player${out.length === 1 ? "" : "s"} knocked out` : "Nobody knocked out";
  return `Gameweek ${r.gw} settled. ${koText}${lostOnly ? `, ${lostOnly} lost a life` : ""}, ${left.length} still standing.`;
}

/* ---------------------------------------------------------------- organiser: missed-pick override */
// Gameweeks where the organiser can put in a pick for a player after the deadline:
// any kicked-off gameweek that isn't settled yet, or the latest settled one if they missed it.
function overrideRounds(pid) {
  const p = S.players[pid];
  if (!inGame(p)) return [];
  const now = Date.now(), all = rounds();
  const open = p.status === "alive" ? all.filter((r) => !r.processed && ms(r.deadline) <= now) : [];
  const last = all.filter((r) => r.processed).pop();
  const missed = last && last.results?.[pid]?.res === "N" && (p.status === "alive" || (p.status === "out" && p.outGw === last.gw)) ? [last] : [];
  return [...missed, ...open];
}
function openOverride(pid) {
  const box = $("#overrideBox"), p = S.players[pid], opts = overrideRounds(pid);
  if (!opts.length) { box.innerHTML = ""; return; }
  const teamsFor = (gw) => {
    const r = S.rounds.find((x) => x.gw === gw), used = usedTeams(pid, gw), cur = pickOf(gw, pid)?.team;
    return [...(r.fixtures || [])].sort((a, b) => ms(a.kickoff) - ms(b.kickoff)).flatMap((f) => [[f.home, f.homeName, f.awayName, "v"], [f.away, f.awayName, f.homeName, "at"]])
      .filter(([c]) => !used.has(c))
      .map(([c, n, opp, ha]) => `<option value="${esc(c)}" ${c === cur ? "selected" : ""}>${esc(n)} (${ha} ${esc(opp)})</option>`).join("");
  };
  const draw = (gw) => {
    const r = S.rounds.find((x) => x.gw === gw), cur = pickOf(gw, pid);
    box.innerHTML = `<div class="override">
      <h3>Missed pick for ${esc(p.nickname)}</h3>
      <p class="note">${r.processed ? `Gameweek ${gw} is already settled. If the team you choose won, ${esc(p.nickname)} is put back in the game.` : `The pick goes in as if they'd made it before the deadline.`}${cur ? ` Their current pick is ${esc(cur.teamName || cur.team)}.` : ""}</p>
      <div class="row">
        <div class="field"><label for="ovGw">Gameweek</label><select id="ovGw">${opts.map((x) => `<option value="${x.gw}" ${x.gw === gw ? "selected" : ""}>Gameweek ${x.gw}${x.processed ? " (settled)" : ""}</option>`).join("")}</select></div>
        <div class="field"><label for="ovTeam">Team</label><select id="ovTeam">${teamsFor(gw)}</select></div>
      </div>
      <div class="row"><button class="btn go" id="ovSave" type="button">Save pick</button><button class="btn ghost" id="ovCancel" type="button">Cancel</button></div>
      <div class="msg" id="ovMsg" role="status"></div></div>`;
    $("#ovGw").onchange = (e) => draw(Number(e.target.value));
    $("#ovCancel").onclick = () => (box.innerHTML = "");
    $("#ovSave").onclick = async () => {
      const team = $("#ovTeam").value, m = $("#ovMsg");
      if (!team) { m.className = "msg err"; m.textContent = "Choose a team."; return; }
      $("#ovSave").disabled = true;
      try { m.className = "msg"; m.textContent = await savePickOverride(pid, gw, team); $("#ovSave").textContent = "Saved"; }
      catch (e) { m.className = "msg err"; m.textContent = errText(e, "Couldn't save the pick. Check you're signed in as organiser and that the latest rules are published."); $("#ovSave").disabled = false; }
    };
  };
  draw(opts[0].gw);
  box.scrollIntoView({ behavior: "smooth", block: "start" });
}
async function savePickOverride(pid, gw, team) {
  const r = S.rounds.find((x) => x.gw === gw), p = S.players[pid];
  const f = (r.fixtures || []).find((x) => x.home === team || x.away === team);
  const teamName_ = f.home === team ? f.homeName : f.awayName;
  const pick = { team, teamName: teamName_, at: serverTimestamp(), byOrganiser: true };
  if (!r.processed) {
    await setDoc(doc(db, "rounds", String(gw), "picks", pid), pick);
    return `${teamName_} added for ${p.nickname} in Gameweek ${gw}. It counts when you settle the gameweek.`;
  }
  // Already settled: re-score this player for that gameweek.
  const res = outcome(r, team), ok = res === "W" || res === "P", prev = r.results?.[pid] || {};
  const b = writeBatch(db);
  b.set(doc(db, "rounds", String(gw), "picks", pid), pick);
  b.update(doc(db, "rounds", String(gw)), { results: { ...(r.results || {}), [pid]: { team, res, overridden: true, lifeLost: ok ? false : !!prev.lifeLost } } });
  const upd = { used: [...new Set([...(p.used || []), team])] };
  let back = false;
  if (ok) {
    if (prev.lifeLost) upd.lost = Math.max(0, (Number(p.lost) || 0) - 1);
    if (p.status === "out" && p.outGw === gw) { Object.assign(upd, { status: "alive", outGw: null, outResult: null }); back = true; }
  }
  b.update(doc(db, "players", pid), upd);
  if (ok && cfg().winner && cfg().wonGw === gw) b.set(doc(db, "config", "game"), { winner: null, wonGw: null }, { merge: true });
  await b.commit();
  if (!ok) return `${teamName_} recorded for ${p.nickname}, but they ${res === "D" ? "drew" : "lost"}, so ${p.nickname} stays ${p.status === "out" ? "out" : "as they were"}.`;
  return back ? `${teamName_} won, so ${p.nickname} is back in the game.` : `${teamName_} won, so ${p.nickname}'s lost life has been given back.`;
}

/* ---------------------------------------------------------------- organiser: start a new game */
// Saves the finished game to the past-winners list, then starts a fresh game from a gameweek
// that hasn't kicked off. Everyone keeps their code and nickname but is marked "not paid"
// until the organiser marks them as paid.
function renderNewGame() {
  const el = $("#newGame");
  if (!el || el.dataset.open === "1") return;
  const now = Date.now(), future = S.rounds.filter((r) => ms(r.deadline) > now && !r.processed).sort((a, b) => a.gw - b.gw);
  const over = !!cfg().winner;
  el.innerHTML = `<p class="sub">${over ? `This game is over. Start the next one when you're ready.` : `Ends this game early and starts a new one. Only do this if you mean to.`}</p>
    <div class="row"><button class="btn ${over ? "go" : "ghost"}" type="button" id="ngOpen" ${future.length ? "" : "disabled"}>Start a new game</button></div>
    ${future.length ? "" : `<p class="note">There are no gameweeks left to start from. Load next season's fixtures first.</p>`}`;
  const b = $("#ngOpen"); if (b) b.onclick = () => openNewGame(future);
}
function openNewGame(future) {
  const el = $("#newGame"); el.dataset.open = "1";
  const c = cfg(), n = (Number(c.game) || 1) + 1, carried = Object.values(S.players).filter((p) => p.status !== "removed").length;
  el.innerHTML = `<div class="override"><h3>Game ${n}</h3>
    <div class="row">
      <div class="field"><label for="ngStart">First gameweek</label><select id="ngStart">${future.map((r) => `<option value="${r.gw}">Gameweek ${r.gw} (picks close ${esc(fmtWhen(r.deadline).day)} ${esc(fmtWhen(r.deadline).time)})</option>`).join("")}</select></div>
      <div class="field"><label for="ngFee">Entry fee (£)</label><input id="ngFee" type="number" min="0" step="1" value="${Number(c.entryFee) || 0}"></div>
      <div class="field"><label for="ngLives">Lives each</label><select id="ngLives"><option value="1">1 (straight knock-out)</option><option value="2">2</option><option value="3">3</option></select></div>
    </div>
    <p class="note">${carried} player${carried === 1 ? "" : "s"} carry over, marked as not paid. Tap <b>Mark as paid</b> next to each one as they pay. New people join with a new code as usual.${c.winner ? ` ${esc(S.players[c.winner]?.nickname || "The winner")} goes on the past winners list.` : ""}</p>
    <div class="row"><button class="btn go" type="button" id="ngGo">Start Game ${n}</button><button class="btn ghost" type="button" id="ngCancel">Cancel</button></div>
    <div class="msg" id="ngMsg" role="status"></div></div>`;
  $("#ngLives").value = String(livesEach());
  $("#ngCancel").onclick = () => { el.dataset.open = ""; renderNewGame(); };
  $("#ngGo").onclick = (e) => twoTap(e.currentTarget, async () => {
    const m = $("#ngMsg"), go = $("#ngGo");
    go.disabled = true; m.className = "msg"; m.textContent = "Starting the new game…";
    try { m.textContent = await startNewGame(n, Number($("#ngStart").value), Number($("#ngFee").value) || 0, Number($("#ngLives").value) || 1); go.textContent = "Started"; el.dataset.open = ""; setTimeout(renderNewGame, 4000); }
    catch (err) { m.className = "msg err"; m.textContent = errText(err, "Couldn't start the new game. Check your signal and that the latest rules are published."); go.disabled = false; }
  });
}
async function startNewGame(n, start, fee, lives) {
  const c = cfg(), b = writeBatch(db);
  const played = rounds().filter((r) => r.processed);
  const counted = countedPlayers();
  b.set(doc(db, "games", String(n - 1)), {
    game: n - 1, season: c.season || "", startGw: startGw(), endGw: c.wonGw || (played.length ? played[played.length - 1].gw : startGw()),
    winner: c.winner ? (S.players[c.winner]?.nickname || "") : "", players: counted.length, pot: (Number(c.entryFee) || 0) * counted.length, endedAt: serverTimestamp(),
  });
  for (const [id, p] of Object.entries(S.players)) {
    if (p.status === "removed") continue;
    b.update(doc(db, "players", id), { status: "unpaid", used: [], lost: 0, outGw: null, outResult: null });
  }
  b.set(doc(db, "config", "game"), { game: n, startGw: start, entryFee: fee, lives, winner: null, wonGw: null, newGameAnnounced: null }, { merge: true });
  await b.commit();
  return `Game ${n} is set up and starts in Gameweek ${start}. Mark players as paid in the list above as their entry fees come in.`;
}

/* ---------------------------------------------------------------- past winners */
function watchGames() {
  if (subs.games) return;
  subs.games = onSnapshot(collection(db, "games"), (c) => { const o = []; c.forEach((d) => o.push(d.data())); S.games = o.sort((a, b) => b.game - a.game); renderPastGames(); }, () => {});
}
function renderPastGames() {
  const el = $("#pastGames"); if (!el) return;
  const g = S.games || [];
  el.hidden = !g.length;
  el.innerHTML = g.length ? `<h3>Past winners</h3><ul class="past">${g.map((x) => `<li><span class="gwk">Game ${esc(x.game)}</span><div class="mp"><b class="hand">${esc(x.winner || "No winner")}</b><span>Gameweeks ${esc(x.startGw)} to ${esc(x.endGw)}${x.season ? `, ${esc(x.season)}` : ""} · ${esc(x.players)} players${x.pot ? ` · £${Number(x.pot).toLocaleString("en-GB")} pot` : ""}</span></div></li>`).join("")}</ul>` : "";
}

/* ---------------------------------------------------------------- forms */
$("#joinForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const m = $("#joinMsg"), btn = $("#joinBtn");
  const code = $("#joinCode").value.trim(), nickname = $("#joinName").value.trim();
  if (!code || !nickname) { m.className = "msg err"; m.textContent = "Enter your code and a nickname."; return; }
  btn.disabled = true; m.className = "msg"; m.textContent = "Checking your code…";
  try { await call("login")({ code, nickname }); m.textContent = ""; }
  catch (e) { m.className = "msg err"; m.textContent = errText(e, "Something went wrong. Try again."); }
  finally { btn.disabled = false; }
});
$("#joinCode").addEventListener("input", (e) => {
  let v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  if (v.length > 4) v = v.slice(0, 4) + "-" + v.slice(4);
  e.target.value = v;
});
$("#orgForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const m = $("#orgMsg"), btn = $("#orgBtn");
  btn.disabled = true; m.className = "msg"; m.textContent = "Checking…";
  try { await call("adminLogin")({ passcode: $("#orgPass").value }); $("#orgPass").value = ""; m.textContent = ""; }
  catch (e) { m.className = "msg err"; m.textContent = errText(e, "That passcode isn't right."); }
  finally { btn.disabled = false; }
});
$("#codeForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const label = $("#codeLabel").value.trim(), m = $("#codeMsg");
  if (!label) return;
  const code = newCode();
  try {
    await setDoc(doc(db, "codes", code), { label, playerId: newId(), claimed: false, createdAt: serverTimestamp() });
    $("#codeLabel").value = ""; m.className = "msg"; m.textContent = `Code for ${label}: ${fmtCode(code)}. Send them this:`;
    $("#codeShare").innerHTML = `<div class="share" id="shareBox">${esc(shareText(code))}</div>${shareButtons(code)}`;
    wireShare($("#codeShare"));
  } catch (e) { m.className = "msg err"; m.textContent = "That code didn't save. Check you're still signed in as organiser."; }
});
$("#setForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const m = $("#setMsg"), startGw_ = Number($("#setStart").value), entryFee = Number($("#setFee").value), season = $("#setSeason").value.trim();
  if (!(startGw_ >= 1 && startGw_ <= 38)) { m.className = "msg err"; m.textContent = "First gameweek must be between 1 and 38."; return; }
  if (!(entryFee >= 0)) { m.className = "msg err"; m.textContent = "Entry fee must be a number."; return; }
  try {
    const upd = { startGw: startGw_, entryFee, season };
    if (!gameStarted()) upd.lives = Number($("#setLives").value) || 1;
    await setDoc(doc(db, "config", "game"), upd, { merge: true });
    m.className = "msg"; m.textContent = "Saved.";
    ["#setSeason", "#setStart", "#setFee", "#setLives"].forEach((s) => delete $(s).dataset.touched);
  } catch (e) { m.className = "msg err"; m.textContent = "Settings didn't save. Try again."; }
});
["#setSeason", "#setStart", "#setFee", "#setLives"].forEach((s) => $(s).addEventListener("input", (e) => (e.target.dataset.touched = "1")));
/* ---------------------------------------------------------------- reminders (push notifications) */
// Players can ask for a notification 4 hours before picks close. The phone gets a token from
// Firebase, the app saves it under pushTokens, and the GitHub job (reminders.js) sends the
// reminder to players who are still in and haven't picked.
const REM = { state: "unknown", busy: false, msg: "" };
const remKey = () => `lms-remind-${myId()}`;
const remSkipKey = () => `lms-remind-skip-${myId()}`;
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
let MSG = null;
async function messagingMod() { if (!MSG) MSG = await import(FB + "firebase-messaging.js"); return MSG; }
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isInstalled = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;

async function checkReminders() {
  if (PREVIEW || !CFG.vapidKey || !myId()) { REM.state = "off"; return; }
  if (!("serviceWorker" in navigator) || !("Notification" in window) || !("PushManager" in window)) {
    REM.state = isIOS() && !isInstalled() ? "ios-install" : "unsupported"; return;
  }
  try { if (!(await (await messagingMod()).isSupported())) { REM.state = "unsupported"; return; } }
  catch { REM.state = "unsupported"; return; }
  if (Notification.permission === "denied") { REM.state = "blocked"; return; }
  REM.state = lsGet(remKey()) && Notification.permission === "granted" ? "on" : "available";
  if (REM.state === "on") refreshToken().catch(() => {});
}
async function pushToken() {
  const reg = await navigator.serviceWorker.register("./sw.js");
  await navigator.serviceWorker.ready;
  const M = await messagingMod(), messaging = M.getMessaging(app);
  const token = await M.getToken(messaging, { vapidKey: CFG.vapidKey, serviceWorkerRegistration: reg });
  if (!REM.listening) {
    REM.listening = true;
    // With the app open, show the reminder ourselves (the phone only shows it when the app is closed).
    M.onMessage(messaging, (m) => {
      const n = m.notification || {};
      reg.showNotification(n.title || "Last Man Standing", { body: n.body || "", icon: "icon-192.png", tag: "lms-reminder" }).catch(() => {});
    });
  }
  return token;
}
async function saveToken(token) {
  await setDoc(doc(db, "pushTokens", token), { playerId: myId(), site: location.origin + location.pathname, at: serverTimestamp(), ua: navigator.userAgent.slice(0, 120) });
  lsSet(remKey(), token);
}
async function refreshToken() {
  const token = await pushToken(), old = lsGet(remKey());
  if (token !== old) { if (old) deleteDoc(doc(db, "pushTokens", old)).catch(() => {}); await saveToken(token); }
}
async function remindersOn() {
  REM.busy = true; REM.msg = ""; renderReminders();
  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { REM.state = perm === "denied" ? "blocked" : "available"; REM.msg = perm === "denied" ? "" : "Reminders weren't turned on. Tap the button again and choose Allow."; return; }
    await saveToken(await pushToken());
    REM.state = "on"; REM.msg = "";
  } catch (e) {
    REM.msg = "Couldn't turn on reminders. Check your signal and try again.";
  } finally { REM.busy = false; renderReminders(); }
}
async function remindersOff() {
  REM.busy = true; renderReminders();
  const token = lsGet(remKey());
  try {
    if (token) await deleteDoc(doc(db, "pushTokens", token)).catch(() => {});
    try { const M = await messagingMod(); await M.deleteToken(M.getMessaging(app)); } catch {}
    lsSet(remKey(), null); REM.state = "available"; REM.msg = "Reminders are off.";
  } finally { REM.busy = false; renderReminders(); }
}
function remindersHTML(where) {
  const st = REM.state;
  if (st === "off" || st === "unknown") return "";
  const btn = (id, text, cls = "") => `<button class="btn small ${cls}" type="button" data-rem="${id}" ${REM.busy ? "disabled" : ""}>${text}</button>`;
  const msg = REM.msg ? `<p class="note rem-msg">${esc(REM.msg)}</p>` : "";
  if (st === "on") return `<p class="rem-line"><b>Notifications are on.</b> About 4 hours before picks close you'll get a nudge to pick, or a reminder of your team so you can still change it. You'll also hear your team when picks close, and your result when each gameweek is settled.</p><div class="row">${btn("off", "Turn off reminders", "ghost")}</div>${where === "rules" ? msg : ""}`;
  if (st === "available") return `<p class="rem-line"><b>Get notifications:</b> a reminder about 4 hours before picks close (or of the team you've picked, so you can still change it), your team when picks close, and your result when each gameweek is settled.</p><div class="row">${btn("on", "Turn on reminders", "go")}${where === "coupon" ? btn("skip", "Not now", "ghost") : ""}</div>${msg}`;
  if (st === "ios-install") return `<p class="rem-line"><b>Want reminders on your iPhone?</b> Add this app to your home screen first: open it in Safari, tap Share, then Add to Home Screen. Open it from the new icon and turn reminders on there.</p>${where === "coupon" ? `<div class="row">${btn("skip", "Got it", "ghost")}</div>` : ""}`;
  if (st === "blocked") return `<p class="rem-line"><b>Notifications are blocked</b> for this app. To get reminders, allow notifications for this site in your phone or browser settings, then reopen the app.</p>`;
  return `<p class="rem-line">This browser can't show reminders. Try Chrome on Android, or add the app to your iPhone home screen.</p>`;
}
// Reminder check: tells the player (and the organiser) where notifications are getting stuck.
async function reminderCheck() {
  const out = $("#remCheckOut");
  out.innerHTML = `<p class="note">Checking…</p>`;
  const lines = [];
  const ok = (good, text, fix) => lines.push(`<li class="${good ? "ok" : "bad"}"><b>${good ? "✓" : "✗"}</b> ${text}${!good && fix ? `<br><span class="note">${fix}</span>` : ""}</li>`);
  try {
    ok(Notification.permission === "granted", "Notifications allowed for this app", "Turn reminders on, and choose Allow when asked.");
    const reg = await navigator.serviceWorker.getRegistration("./");
    ok(!!reg && !!reg.active, "Background helper installed", "Close the app completely and open it again.");
    if (reg && reg.active) {
      const ver = await new Promise((res) => { const ch = new MessageChannel(); ch.port1.onmessage = (e) => res(e.data); reg.active.postMessage("version", [ch.port2]); setTimeout(() => res(null), 2000); });
      ok(ver === "lms-offline-v3", `Background helper up to date${ver ? ` (${esc(ver)})` : ""}`, "Close the app completely, wait a minute and open it again.");
      const sub = await reg.pushManager.getSubscription();
      ok(!!sub, "Connected for notifications", "Turn reminders off and on again on this tab.");
      ok(!!lsGet(remKey()), "Reminder setting saved for your player", "Turn reminders off and on again on this tab.");
      await reg.showNotification("Last Man Standing", { body: "Test from your phone: this is what a reminder looks like.", icon: "icon-192.png", tag: "lms-local-test" });
      lines.push(`<li class="ok"><b>→</b> A test notification was just shown on this phone. Did it appear?</li>`);
    }
  } catch (e) {
    lines.push(`<li class="bad"><b>✗</b> The check stopped: ${esc(e.message || String(e))}</li>`);
  }
  out.innerHTML = `<ul class="remcheck">${lines.join("")}</ul>
    <p class="note">If the test from your phone <b>appeared</b> but reminders from the game don't, your phone is stopping Chrome in the background. On Samsung: Settings → Battery → Background usage limits, take Chrome out of Sleeping and Deep sleeping apps, then Settings → Apps → Chrome → Battery → Unrestricted.</p>
    <p class="note">If it <b>didn't appear</b>, check Settings → Notifications for Chrome and for this app, including the categories inside.</p>`;
}
function renderReminders() {
  const box = $("#remindBox"), rules = $("#remindRules"), p = me();
  if (rules) {
    const keep = $("#remCheckOut")?.innerHTML || "";
    rules.innerHTML = (remindersHTML("rules") || `<p class="note">Reminders aren't available in this game.</p>`)
      + (["on", "available", "blocked"].includes(REM.state) ? `<div class="row"><button class="btn small ghost" type="button" id="remCheckBtn">Run a reminder check</button></div><div id="remCheckOut">${keep}</div>` : "");
    const cb = $("#remCheckBtn"); if (cb) cb.onclick = () => reminderCheck();
  }
  if (box) {
    const offer = p && p.status === "alive" && !cfg().winner && ["available", "ios-install"].includes(REM.state) && !lsGet(remSkipKey());
    const confirm = REM.state === "on" && box.dataset.justOn === "1";
    box.hidden = !(offer || confirm);
    box.innerHTML = offer || confirm ? `<div class="remind">${remindersHTML("coupon")}</div>` : "";
  }
  document.querySelectorAll("[data-rem]").forEach((b) => (b.onclick = () => {
    const a = b.dataset.rem;
    if (a === "on") { if (box) box.dataset.justOn = "1"; remindersOn(); }
    else if (a === "off") { if (box) box.dataset.justOn = ""; remindersOff(); }
    else if (a === "skip") { lsSet(remSkipKey(), "1"); renderReminders(); }
  }));
}

/* ---------------------------------------------------------------- organiser tabs */
function showOrgTab(t) {
  document.querySelectorAll("[data-orgtab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.orgtab === t)));
  document.querySelectorAll("[data-orgpane]").forEach((p) => (p.hidden = p.dataset.orgpane !== t));
  lsSet("lms-orgtab", t);
}
document.querySelectorAll("[data-orgtab]").forEach((b) => b.addEventListener("click", () => { showOrgTab(b.dataset.orgtab); window.scrollTo({ top: $("#orgTools").offsetTop - 8 }); }));
{ const t = lsGet("lms-orgtab"); if (t && document.querySelector(`[data-orgpane="${t}"]`)) showOrgTab(t); }
// Small counts on the tabs for things that need the organiser.
function renderOrgBadges() {
  const now = Date.now();
  const waiting = rounds().filter((r) => !r.processed && ms(r.deadline) <= now).length;
  const unpaid = Object.values(S.players).filter((p) => p.status === "unpaid").length;
  const set = (id, n, label) => { const el = $(id); if (!el) return; el.hidden = !n; el.textContent = n || ""; el.title = n ? label : ""; };
  set("#obResults", waiting, `${waiting} gameweek${waiting === 1 ? "" : "s"} waiting for results`);
  set("#obPlayers", unpaid, `${unpaid} player${unpaid === 1 ? "" : "s"} not paid yet`);
}

/* ---------------------------------------------------------------- navigation */
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
function showTab(t) {
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === t)));
  document.querySelectorAll("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== t));
}
function setView(v) { S.view = v; location.hash = v === "org" ? "organiser" : ""; render(); window.scrollTo(0, 0); }
$("#orgLink").onclick = () => setView("org");
$("#backLink").onclick = () => setView("game");
$("#whoBtn").onclick = () => setView("game");
$("#signOutBtn").onclick = (e) => twoTap(e.target, async () => { await signOut(auth); location.hash = ""; location.reload(); });
if (location.hash === "#organiser") S.view = "org";
setInterval(() => { if (ready()) { syncPickSubs(); renderBoard(); } }, 30000);

/* ---------------------------------------------------------------- start */
subscribePublic();
onAuthStateChanged(auth, (user) => {
  if (!user) { signInAnonymously(auth).catch(() => showLoadError()); return; }
  if (S.uid === user.uid) return;
  S.uid = user.uid; subscribeSession(user.uid);
});
