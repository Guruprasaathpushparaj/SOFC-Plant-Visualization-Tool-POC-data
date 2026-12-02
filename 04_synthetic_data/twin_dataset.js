// Dataset of any length, availability and stage counts from the 2D twin (05_twin_2d/app.js, unchanged), run headless in Node.
// Story: Start up (cold start from 25 °C at minute 0) → hot standby → … → hot standby → Shut down (cool to <40 °C, air off,
// plant off to the end). In between: part loads (PL) and cold shutdowns (CS: Shut down from hot standby, cool, air off, stay,
// Start plant, heat up). Each PL and CS starts and ends in hot standby (twin v3.0 rules: the heat up ends in hot standby = natural gas on, no current; part load
// always unloads to hot standby), so hot standbys = part loads + cold shutdowns + 1. No trips.
// Rated powers (twin v3.3: 30 A per string = 52 kW, button only, reached only from part load): R of the part loads, spread evenly, go on to
// rated power for --rated-hours each (PL → RP → HS), then unload to hot standby. RP counts as available; its fixed minutes come
// out of the available time before PL and HS share the rest. No plant data above 34 kW: RP readings are the rated (30 A) extrapolation (data/sensors.js "rated").
// Availability = (part load + hot standby + fuel switch) / period, as 03_data_analysis/scripts/availability.py. The available minutes
// are exactly availability × period: PL and HS share them (PL 4 : HS 1, each varied by a fixed ±20 % cycle), and the last hot
// standby ends on the exact minute. Start up, cold shutdowns and the final shutdown are the rest; the extra not-available time
// beyond their minimum is split evenly over the cold shutdown stays and the final plant-off time.
// Run:   node 04_synthetic_data/twin_dataset.js --days 181 --availability 95 --part-loads 5 --hot-standbys 7 --cold-shutdowns 1
//          [--rated-powers 0] [--rated-hours 4] [--start 2027-01-01] [--out folder] [--check]
//        → 04_synthetic_data/datasets/twin_<days>d_<avail>pct_<P>pl_<C>cs[_<R>rp<h>h]/ (sofc_twin_dataset.csv.gz, events.csv, summary.json, preview.json)
//        node 04_synthetic_data/twin_dataset.js --steady-hours 41162 [--start] [--out]   → datasets/twin_steady_<H>h/
//          start up → 1 h hot standby → H hours of part load → 1 h hot standby → shutdown, ends at plant off
//          (41,162 h = longest NEST Elcogen cell life at S0054, 30 A)
//        Fault / demo options (all off by default; days count from 0 = the start date, day d starts at minute d × 1440):
//          --rated-day D     the rated spell nearest day D starts at the start of day D
//          --cold-stop-day D the cold shutdown nearest day D starts at the start of day D; 1 h hot standby after its restart
//          --overload        string 1 at 33 A for 720 min, 12 h into the --rated-day spell (ramps 1 A/min both ways)
//          --cycling-day D   from day D to the end, string 2 runs a 6.4 ↔ 30 A triangle at 3 A/min whenever the plant is under load
//          --end-running     no last hot standby and no final shutdown: the record ends in the last part load / rated power,
//                            all not-available time beyond the minimum goes to the cold shutdown stays
//          --seed N          recorded in summary.json only: the generator draws no random numbers
//        With a day option or --end-running, part loads and hot standbys share the time between the fixed minutes by weight.
// --check: only validate the inputs and print "@plan {...}" (used by the app). Progress lines "@progress f", result "@done {...}".
// Needs Node.js and the sibling folder 05_twin_2d (app.js, data/sensors.js, data/bends.js). Nothing else.
const fs = require("fs"),
  path = require("path"),
  vm = require("vm"),
  zlib = require("zlib"),
  { parseArgs } = require("util");
const { values: arg } = parseArgs({
  options: {
    days: { type: "string", default: "181" },
    availability: { type: "string", default: "95" },
    "part-loads": { type: "string", default: "5" },
    "hot-standbys": { type: "string" },
    "cold-shutdowns": { type: "string", default: "1" },
    "rated-powers": { type: "string", default: "0" },
    "rated-hours": { type: "string", default: "4" },
    "steady-hours": { type: "string" },
    "rated-day": { type: "string" },
    "cold-stop-day": { type: "string" },
    overload: { type: "boolean", default: false },
    "cycling-day": { type: "string" },
    "end-running": { type: "boolean", default: false },
    seed: { type: "string", default: "0" },
    start: { type: "string", default: "2027-01-01" },
    out: { type: "string" },
    check: { type: "boolean", default: false },
  },
});
const stop = (msg) => {
  console.error(msg);
  process.exit(1);
};
// --steady-hours H: one part load of exactly H hours between a start up and a shutdown (block options ignored). The
// record ends at plant off; N is only a cap (part load + 7 days for start up and shutdown).
const STEADY = arg["steady-hours"] != null,
  SH = +arg["steady-hours"],
  PL_MIN = Math.round(SH * 60);
if (STEADY && !(SH > 0)) stop("Steady hours must be above 0.");
const END_RUN = arg["end-running"] ? 1 : 0;
const DAYS = STEADY ? SH / 24 + 7 : +arg.days,
  AVAIL = STEADY ? 100 : +arg.availability,
  P = STEADY ? 1 : +arg["part-loads"],
  C = STEADY ? 0 : +arg["cold-shutdowns"],
  H = STEADY
    ? 2
    : arg["hot-standbys"] == null
      ? P + C + 1 - END_RUN
      : +arg["hot-standbys"];
const R = STEADY ? 0 : +arg["rated-powers"],
  RH = +arg["rated-hours"],
  RP_MIN = Math.round(RH * 60);
const optNum = (k) => (arg[k] == null ? null : +arg[k]),
  RATED_DAY = optNum("rated-day"),
  COLD_DAY = optNum("cold-stop-day"),
  CYC_DAY = optNum("cycling-day"),
  OVL = arg.overload,
  SEED = +arg.seed,
  PLANNED = RATED_DAY != null || COLD_DAY != null || END_RUN === 1;
const OVL_A = 33,
  OVL_MIN = 720,
  OVL_AFTER = 720, // overload: string 1 at 33 A for 12 h, starting 12 h into the rated spell (stack settled)
  CYC_LO = 6.4,
  CYC_HI = 30,
  CYC_RATE = 3; // load cycling: string 2, triangle 6.4 ↔ 30 A at 3 A/min
const START = Date.parse(arg.start + "T00:00:00Z");
if (!(DAYS > 0)) stop("Duration must be above 0 days.");
if (!/^\d{4}-\d\d-\d\d$/.test(arg.start) || isNaN(START))
  stop("Start date must look like 2027-01-01.");
for (const [n, v] of [
  ["Part loads", P],
  ["Hot standbys", H],
  ["Cold shutdowns", C],
  ["Rated powers", R],
])
  if (!(Number.isInteger(v) && v >= 0))
    stop(`${n} must be a whole number, 0 or more.`);
if (!STEADY && !(AVAIL > 0 && AVAIL < 100))
  stop(
    "Availability must be above 0 and below 100 %: start up and the final shutdown are never available.",
  );
if (R > P)
  stop(
    `Rated powers can be at most ${P}: rated power is reached only from a part load, one per part load.`,
  );
if (R > 0 && !(RP_MIN >= 1)) stop("Rated power hours must be above 0.");
if (STEADY && (PLANNED || OVL || CYC_DAY != null))
  stop("The day, fault and --end-running options do not work with --steady-hours.");
if (!Number.isInteger(SEED)) stop("Seed must be a whole number.");
for (const [n, d] of [
  ["Rated day", RATED_DAY],
  ["Cold stop day", COLD_DAY],
  ["Cycling day", CYC_DAY],
])
  if (d != null && !(d >= 0 && d < DAYS))
    stop(`${n} must be from 0 to below ${DAYS}.`);
if (RATED_DAY != null && !R)
  stop("--rated-day needs a rated power (--rated-powers 1 or more).");
if (COLD_DAY != null && !C)
  stop("--cold-stop-day needs a cold shutdown (--cold-shutdowns 1 or more).");
if (OVL && (RATED_DAY == null || RP_MIN < OVL_AFTER + OVL_MIN + 60))
  stop(
    `--overload needs --rated-day and rated spells of at least ${(OVL_AFTER + OVL_MIN + 60) / 60} h.`,
  );
if (END_RUN && !(C >= 1 && P > C))
  stop(
    "--end-running needs at least one cold shutdown (its stay holds the not available time) and more part loads than cold shutdowns (the record ends in the last part load).",
  );
if (!STEADY && H !== P + C + 1 - END_RUN)
  stop(
    `Hot standbys must be ${P + C + 1 - END_RUN} for ${P} part loads and ${C} cold shutdown${C === 1 ? "" : "s"}: one after start up, and one after every part load and every cold restart.`,
  );

// ---- block order: SU HS (X HS)* SD, X = part loads with the cold shutdowns spread evenly among them ----
const X = P + C,
  xs = Array(X).fill("PL");
for (let k = 0; k < C; k++) xs[Math.floor(((k + 0.5) * X) / C)] = "CS";
const plAt = xs.flatMap((x, i) => (x === "PL" ? [i] : [])),
  rpAt = new Set(
    Array.from({ length: R }, (_, k) => plAt[Math.floor(((k + 0.5) * P) / R)]),
  );
const SEQ = ["SU", "HS"];
xs.forEach((x, i) => SEQ.push(...(rpAt.has(i) ? [x, "RP"] : [x]), "HS"));
if (END_RUN)
  SEQ.pop(); // ends in the last part load / rated power: no last hot standby, no final shutdown
else SEQ.push("SD");
const DAY = 1440,
  N = Math.round(DAYS * DAY),
  END = START + N * 60000;
const DOWN = Math.round((1 - AVAIL / 100) * N),
  AV = N - DOWN;
const HEAT_EST = 735,
  COOL_EST = 2070,
  MIN_SEG = 60; // cold start 25 °C → hot standby; hot standby → air off <40 °C
const DOWN_MIN =
  HEAT_EST + C * (COOL_EST + HEAT_EST) + (END_RUN ? 0 : COOL_EST);
const SHARE = Math.floor((DOWN - DOWN_MIN) / (C + 1 - END_RUN)); // extra not-available time per cold shutdown stay / final plant off
const VARY = [1, 0.8, 1.2, 0.9, 1.1],
  W = { PL: 4, HS: 1 };
const wts = SEQ.map((b, i) => (W[b] ? W[b] * VARY[i % VARY.length] : 0)),
  wsum = wts.reduce((a, b) => a + b, 0);
const DUR = wts.map((w, i) =>
  SEQ[i] === "RP" ? RP_MIN : Math.round((w / wsum) * (AV - R * RP_MIN)),
);
const minDays = Math.ceil(DOWN_MIN / (1 - AVAIL / 100) / DAY),
  maxAvail = Math.floor(10000 * (1 - DOWN_MIN / N)) / 100;
if (!STEADY && DOWN < DOWN_MIN)
  stop(
    `${AVAIL} % of ${DAYS} days leaves ${DOWN.toLocaleString("en")} not available minutes, but start up, ${C} cold shutdown${C === 1 ? "" : "s"} and the final shutdown need about ${DOWN_MIN.toLocaleString("en")}. ` +
      `Use availability up to ${maxAvail} %, at least ${minDays} days, or fewer cold shutdowns.`,
  );
if (!STEADY && !PLANNED && DUR.some((m, i) => W[SEQ[i]] && m < MIN_SEG))
  stop(
    `${AVAIL} % of ${DAYS} days leaves ${AV.toLocaleString("en")} available minutes for ${P + H} part load and hot standby blocks${R ? ` and ${R} rated power${R === 1 ? "" : "s"} of ${RP_MIN.toLocaleString("en")} min` : ""}: some would be under ${MIN_SEG} minutes. Use more days or fewer blocks.`,
  );
// ---- day options: an anchored block starts on its day; before it, part loads and hot standbys share the time left by weight
// (estimated lengths for start up, rated power and cold shutdowns). The anchored block is the one of its kind whose estimated
// start (default plan) is nearest that day. Checked at run time: every shared block must get at least MIN_SEG minutes.
const EST = SEQ.map((b, i) =>
  W[b]
    ? DUR[i]
    : b === "RP"
      ? RP_MIN
      : b === "SU"
        ? HEAT_EST
        : b === "CS"
          ? COOL_EST + SHARE + HEAT_EST
          : COOL_EST + SHARE,
);
const estStart = (i) => EST.slice(0, i).reduce((a, b) => a + b, 0),
  nearest = (b, d) =>
    SEQ.reduce(
      (k, x, i) =>
        x === b &&
        (k < 0 ||
          Math.abs(estStart(i) - d * DAY) < Math.abs(estStart(k) - d * DAY))
          ? i
          : k,
      -1,
    );
const at = {},
  RP_AT = RATED_DAY == null ? -1 : nearest("RP", RATED_DAY),
  CS_AT = COLD_DAY == null ? -1 : nearest("CS", COLD_DAY);
if (RP_AT >= 0) at[RP_AT] = Math.round(RATED_DAY * DAY);
if (CS_AT >= 0) {
  at[CS_AT] = Math.round(COLD_DAY * DAY);
  wts[CS_AT + 1] = 0; // the hot standby after that restart lasts MIN_SEG, then part load ("just after the stop")
  EST[CS_AT + 1] = MIN_SEG;
}
function share(i) {
  let w = 0,
    fixed = 0,
    j = i;
  for (; j < SEQ.length && !(j in at); j++)
    if (wts[j]) w += wts[j];
    else fixed += EST[j];
  return Math.round((((j < SEQ.length ? at[j] : N) - rec - fixed) * wts[i]) / w);
}
function dur(i) {
  if (!PLANNED) return DUR[i];
  const d = wts[i] ? share(i) : EST[i];
  if (d < MIN_SEG)
    fail(
      `With the day options, block ${i + 1} of ${SEQ.length} (${SEQ[i]}) would last ${d} min, under ${MIN_SEG}: move the days apart, use more days or fewer blocks.`,
    );
  return d;
}
const OUT = path.resolve(
  __dirname,
  "datasets",
  arg.out ||
    (STEADY
      ? `twin_steady_${SH}h`
      : `twin_${DAYS}d_${AVAIL}pct_${P}pl_${C}cs` + (R ? `_${R}rp${RH}h` : "")),
);
const plan = {
  order: SEQ,
  folder: path.basename(OUT),
  minutes: N,
  available_min: AV,
  not_available_min: DOWN,
  min_days: minDays,
  max_availability_pct: maxAvail,
  start: new Date(START).toISOString().slice(0, 10),
  end: new Date(END).toISOString().slice(0, 16).replace("T", " "),
};
if (arg.check) {
  console.log("@plan " + JSON.stringify(plan));
  process.exit(0);
}

// ---- load the app with a do-nothing page ----
const TWIN = path.join(__dirname, "..", "05_twin_2d");
const stub = new Proxy(function () {}, {
  get: (t, k) =>
    k === Symbol.toPrimitive ? () => 0 : k === "length" ? 0 : stub,
  apply: () => stub,
  construct: () => stub,
  set: () => true,
});
const ctx = {
  window: {},
  document: stub,
  performance: { now: () => 0 },
  requestAnimationFrame: () => 0,
  getComputedStyle: () => stub,
  localStorage: stub,
  setTimeout,
  setInterval,
  clearInterval,
  TextDecoder,
  alert: () => {},
  console,
  Float32Array,
  Math,
  Map,
  Set,
  Object,
  JSON,
  Number,
  String,
  Array,
  isFinite,
  isNaN,
};
ctx.window = ctx;
ctx.addEventListener = () => {};
ctx.innerHeight = 800;
ctx.devicePixelRatio = 1;
vm.createContext(ctx);
for (const f of ["data/sensors.js", "data/bends.js"])
  vm.runInContext(fs.readFileSync(path.join(TWIN, f), "utf8"), ctx);
const src = fs.readFileSync(path.join(TWIN, "app.js"), "utf8"),
  // whitespace-tolerant so prettier line breaks in app.js do not break the hook
  END_LINE =
    /select\("stack"\);\s*render\(\);\s*requestAnimationFrame\(loop\);/;
if (!END_LINE.test(src))
  stop(
    "05_twin_2d/app.js changed its last line: update END_LINE in twin_dataset.js.",
  );
vm.runInContext(
  src.replace(
    END_LINE,
    "window.__twin={S,tick,startNow,startPlay,stage,applyRules,followPartLoad,manual,jump,toStandby,IDX,TRIP,FLOWS,SP_LOAD};",
  ),
  ctx,
);
const {
  S,
  tick,
  startNow,
  startPlay,
  stage,
  applyRules,
  followPartLoad,
  manual,
  jump,
  toStandby,
  IDX,
  TRIP,
  FLOWS,
  SP_LOAD,
} = ctx.__twin;
// Twin v3.0 stage keys: hot standby = "Fuel switch" (natural gas on, no current); the heat up ends there by itself.
const HS = "Fuel switch";

// ---- the UI buttons, as their click handlers do it ----
// Rated power → hot standby: current to 0 with the rated settings kept until every string has ramped to 0 A (≤ 30 min at
// 1 A/min), then the hot-standby settings (minute() applies them). Hot-standby air and heater with current still flowing
// overheat the stack (≈702 °C, safety thermocouple ≈728 °C). Hot standby lasts ≥ MIN_SEG (60 min), so the switch always comes.
let hsAt0 = false;
const press = {
  load: () => jump("Part load"),
  rated: () => jump("Rated power"), // Go to rated power (from PL)
  standby: () => {
    press.unload();
    hsAt0 = true;
  }, // any button from RP → hot standby
  unload: () => {
    manual();
    S.I = 0;
    applyRules(S);
    followPartLoad(S);
  }, // current knob → 0: hot standby (gas stays on)
  down: () => {
    S.trip = 0;
    S.estop = false;
    startPlay("down");
    applyRules(S);
    followPartLoad(S);
  }, // Shut down
  start: () => startNow(), // Start plant
};

// ---- record ----
fs.mkdirSync(OUT, { recursive: true });
const CSV = path.join(OUT, "sofc_twin_dataset.csv.gz");
const cols = [...IDX],
  gz = zlib.createGzip(),
  file = fs.createWriteStream(CSV),
  I_P = cols.findIndex(([c]) => c === "P_total_kW"),
  I_ETA = IDX.get("eta_module_pct");
// extra columns (v3.7): I_stack_s<k>_A = string k current (= its rCurrMonitor); alarm_code = the twin TRIP list names whose
// trip value the reading reaches this minute (";"-joined), empty otherwise
const I_STR = [1, 2, 3, 4, 5].map((k) =>
    IDX.get(`PLC_hostSetp_ctrl_ctEIRC4${k}_rCurrMonitor`),
  ),
  TRIPS = Object.entries(TRIP).map(([c, lim]) => [c, IDX.get(c), lim]),
  fmt = (x) => (isNaN(x) ? "" : +x.toFixed(3));
gz.pipe(file);
gz.write(
  "timestamp,minute,plant_stage," +
    cols.map(([c]) => c).join(",") +
    ",I_stack_s1_A,I_stack_s2_A,I_stack_s3_A,I_stack_s4_A,I_stack_s5_A,alarm_code\n",
);
const stMin = {},
  events = [],
  hourly = [],
  STEP = Math.max(1, Math.ceil(N / 400));
let rec = 0,
  last = null,
  rpMax = -Infinity;
const ETA = { "Part load": [], "Rated power": [] };
// ---- faults: string currents set directly (S.Ifix), before each simulated minute ----
const LOADS = ["Part load", "Rated power"],
  I_RP = FLOWS["Rated power"].I,
  CYC0 = CYC_DAY == null ? null : Math.round(CYC_DAY * DAY),
  fx = {
    ovl_first: null,
    ovl_last: null,
    ovl_at_A: 0,
    ovl_outside: 0,
    cyc_from: null,
  },
  coldStops = [];
let ovl0 = null, // first minute of the overload plateau
  cycUp = true;
function faults() {
  if (ovl0 != null) {
    const off = Math.max(0, ovl0 - rec, rec - (ovl0 + OVL_MIN - 1)); // minutes off the plateau
    S.Ifix[0] = off < OVL_A - I_RP ? OVL_A - off : undefined; // 31, 32, 33 … 33, 32, 31 A: 1 A/min both ways
  }
  if (CYC0 != null) {
    if (rec >= CYC0 && LOADS.includes(stage(S))) {
      const x = S.Is[1];
      if (x >= CYC_HI) cycUp = false;
      else if (x <= CYC_LO) cycUp = true;
      S.Ifix[1] = cycUp
        ? Math.min(CYC_HI, x + CYC_RATE)
        : Math.max(CYC_LO, x - CYC_RATE);
      fx.cyc_from ??= rec;
    } else S.Ifix[1] = undefined; // 0 A stages: string 2 follows the plant
  }
}
function minute() {
  if (hsAt0 && S.Is.every((x) => x === 0)) {
    hsAt0 = false;
    toStandby(S);
  }
  faults();
  tick(1);
  const h = S.hist[S.hist.length - 1],
    st = h.st;
  gz.write(
    [
      new Date(START + rec * 60000)
        .toISOString()
        .slice(0, 16)
        .replace("T", " "),
      rec,
      `"${st}"`,
      ...cols.map(([, i]) => fmt(h.v[i])),
      ...I_STR.map((i) => fmt(h.v[i])),
      TRIPS.filter(([, i, lim]) => h.v[i] >= lim)
        .map(([c]) => c)
        .join(";"),
    ].join(",") + "\n",
  );
  if (S.Is[0] > I_RP) {
    fx.ovl_first ??= rec;
    fx.ovl_last = rec;
    if (st !== "Rated power") fx.ovl_outside++;
  }
  if (S.Is[0] === OVL_A) fx.ovl_at_A++;
  stMin[st] = (stMin[st] || 0) + 1;
  if (st === "Rated power") rpMax = Math.max(rpMax, S.T);
  if (ETA[st] && h.v[I_ETA] === h.v[I_ETA]) ETA[st].push(h.v[I_ETA]);
  if (st !== last) {
    events.push({
      minute: rec,
      time: new Date(START + rec * 60000)
        .toISOString()
        .slice(0, 16)
        .replace("T", " "),
      stage: st,
      stack_C: +S.T.toFixed(1),
    });
    last = st;
  }
  if (rec % 60 === 0)
    hourly.push([rec, +S.T.toFixed(1), +(h.v[cols[I_P][1]] || 0).toFixed(2)]);
  if (rec % STEP === 0) console.log("@progress " + (rec / N).toFixed(4));
  rec++;
}
const run = (n) => {
  for (let i = 0; i < n && rec < N; i++) minute();
};
const runUntil = (cond) => {
  while (!cond() && rec < N) minute();
};
const availNow = () =>
  (stMin["Part load"] || 0) +
  (stMin["Hot standby"] || 0) +
  (stMin["Fuel switch"] || 0) +
  (stMin["Rated power"] || 0);
function fail(msg) {
  gz.destroy();
  file.on("close", () => {
    fs.rmSync(CSV, { force: true });
    if (!fs.readdirSync(OUT).length) fs.rmdirSync(OUT);
  });
  file.destroy();
  stop(msg);
}

let heatup = null;
for (let i = 0; i < SEQ.length; i++) {
  const b = SEQ[i];
  if (b === "SU") {
    press.start();
    runUntil(() => stage(S) === HS);
    heatup = rec;
  } else if (b === "PL") {
    press.load();
    run(STEADY ? PL_MIN : dur(i));
  } else if (b === "RP") {
    press.rated();
    if (OVL && i === RP_AT) ovl0 = rec + OVL_AFTER;
    run(DUR[i]);
  } else if (b === "HS") {
    if (SEQ[i - 1] === "PL") press.unload();
    else if (SEQ[i - 1] === "RP") press.standby(); // after start up / a cold restart the heat-up already ends in hot standby
    run(
      STEADY ? MIN_SEG : SEQ[i + 1] === "SD" ? AV - availNow() : dur(i),
    ); // the last hot standby ends on the exact available minute
  } else if (b === "CS") {
    coldStops.push(rec);
    press.down();
    runUntil(() => stage(S) === "Shutdown");
    run(SHARE);
    press.start();
    runUntil(() => stage(S) === HS);
  } else {
    press.down();
    if (STEADY) runUntil(() => stage(S) === "Shutdown");
    else run(N);
  } // final shutdown: cooling, air off below 40 °C, plant off to the end (steady: ends at plant off)
}
if (!END_RUN && stage(S) !== "Shutdown")
  fail(
    `The final shutdown did not reach plant off (air off below 40 °C) before the end: it needs more not available time. Use a lower availability or more days.`,
  );
gz.end();

// ---- self-check ----
const med = (a) => {
  if (!a.length) return null;
  a.sort((p, q) => p - q);
  return +a[a.length >> 1].toFixed(1);
};
const visits = (st) => events.filter((e) => e.stage === st).length;
const summary = {
  period: `${new Date(START).toISOString().slice(0, 16).replace("T", " ")} to ${new Date(START + rec * 60000).toISOString().slice(0, 16).replace("T", " ")}`,
  days: STEADY ? +(rec / DAY).toFixed(2) : DAYS,
  minutes: rec,
  availability_target_pct: STEADY ? null : AVAIL,
  availability_pct: +((100 * availNow()) / rec).toFixed(3),
  order: SEQ.join(" "),
  minutes_per_stage: stMin,
  part_loads: visits("Part load"),
  rated_powers: visits("Rated power"),
  rated_hours: R ? RH : 0,
  rated_stack_max_C: R ? +rpMax.toFixed(1) : null,
  eta_part_load_pct: med(ETA["Part load"]),
  eta_rated_pct: med(ETA["Rated power"]),
  sensors: cols.length,
  hot_standbys: visits(HS),
  cold_shutdowns: C,
  shutdowns: visits("Shutdown"),
  trips: visits("Trip: purge"),
  first_stage: events[0].stage,
  last_stage: events[events.length - 1].stage,
  startup_min: heatup,
  folder: path.basename(OUT),
  seed: SEED,
  command: "node twin_dataset.js " + process.argv.slice(2).join(" "),
  faults: {
    overload_first_min: fx.ovl_first, // first / last minute string 1 is above the rated current
    overload_last_min: fx.ovl_last,
    overload_minutes_at_A: fx.ovl_at_A,
    overload_A: OVL ? OVL_A : null,
    cold_stop_min: coldStops,
    cycling_from_min: fx.cyc_from,
  },
  trip_limits: TRIP,
  operating_settings: Object.fromEntries(
    LOADS.map((n) => [
      n,
      {
        current_A_per_string: FLOWS[n].I,
        air_ln_min: FLOWS[n].air,
        natural_gas_ln_min: FLOWS[n][14],
        pox_air_ln_min: +FLOWS[n][12].toFixed(1),
        air_heater_C: SP_LOAD[n],
      },
    ]),
  ),
};
const assert = (c, m) => {
  if (!c)
    fail("Self check failed: " + m + "\n" + JSON.stringify(summary, null, 1));
};
assert(STEADY ? rec < N : rec === N, "length");
assert(
  STEADY ||
    (END_RUN ? Math.abs(availNow() - AV) < 0.005 * N : availNow() === AV),
  `available minutes ${availNow()} vs ${AV}`,
);
assert(
  !STEADY || stMin["Part load"] === PL_MIN,
  `part load ${stMin["Part load"]} vs ${PL_MIN} minutes`,
);
assert(summary.part_loads === P, `${P} part loads`);
assert(summary.rated_powers === R, `${R} rated powers`);
assert(summary.hot_standbys === H, `${H} hot standbys`);
assert(
  summary.shutdowns === C + 1 - END_RUN,
  `${C} cold shutdowns${END_RUN ? "" : " + final shutdown"}`,
);
assert(summary.trips === 0, "no trips");
assert(
  summary.first_stage === "Heat-up air" &&
    (END_RUN
      ? LOADS.includes(summary.last_stage)
      : summary.last_stage === "Shutdown"),
  `starts with start up, ends in ${END_RUN ? "part load or rated power" : "shutdown"}`,
);
assert(
  CS_AT < 0 || coldStops.includes(at[CS_AT]),
  `cold shutdown starts at minute ${at[CS_AT]}`,
);
assert(
  !OVL || (fx.ovl_at_A === OVL_MIN && !fx.ovl_outside),
  `string 1 at ${OVL_A} A for ${OVL_MIN} min, all inside rated power`,
);
assert(CYC0 == null || fx.cyc_from != null, "load cycling ran");
file.on("finish", () => {
  fs.writeFileSync(
    path.join(OUT, "events.csv"),
    "minute,time,stage,stack_C\n" +
      events
        .map((e) => `${e.minute},${e.time},"${e.stage}",${e.stack_C}`)
        .join("\n") +
      "\n",
  );
  fs.writeFileSync(
    path.join(OUT, "summary.json"),
    JSON.stringify(summary, null, 1),
  );
  fs.writeFileSync(
    path.join(OUT, "preview.json"),
    JSON.stringify({ hourly, events }),
  );
  console.log("@done " + JSON.stringify(summary));
});
