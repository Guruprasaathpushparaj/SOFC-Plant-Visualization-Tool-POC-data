// POC side of Nick's "Demo data spec: monitoring run and degradation scenarios" (26 Nov 2026).
// Reads a finished twin dataset folder (made by twin_dataset.js with the fault options), runs the acceptance checks this
// side owns on the file itself, prints them as a table and writes scenario_poc.json (the POC half of scenario.json).
// Run:  node scenario_poc.js datasets/twin_150d_demo [datasets/twin_181d_85pct_4pl_1cs_4rp50h]
// Exit 1 if a check fails (scenario_poc.json is still written, to look at). Needs Node.js only.
const fs = require("fs"),
  path = require("path"),
  zlib = require("zlib"),
  readline = require("readline");

const DIR = path.resolve(process.argv[2] || "datasets/twin_150d_demo"),
  REF = path.resolve(
    process.argv[3] || "datasets/twin_181d_85pct_4pl_1cs_4rp50h",
  );
// Nick's scenario anchors (spec 26 Nov 2026): day 30 and day 130; after_cold_stop is taken from the data
const BASELINE_MIN = 30 * 1440,
  CYCLING_ANCHOR_MIN = 130 * 1440;
const I_MAX = 30,
  RAMP_MAX = 1,
  T_MAX = 700,
  EPS = 1e-6; // CSV values carry 3 decimals
const STAGES = [
  "Heat-up air",
  "Heat-up N₂+H₂",
  "Fuel switch",
  "Part load",
  "Rated power",
  "Air-flow cooling",
  "Shutdown",
];
const LOADS = ["Part load", "Rated power"];

const sm = JSON.parse(fs.readFileSync(path.join(DIR, "summary.json"), "utf8")),
  f = sm.faults,
  START = Date.parse(sm.period.slice(0, 10) + "T00:00:00Z");
const lines = (file) =>
  readline.createInterface({
    input: fs.createReadStream(file).pipe(zlib.createGunzip()),
  });

async function main() {
  let refCols = null;
  for await (const l of lines(path.join(REF, "sofc_twin_dataset.csv.gz"))) {
    refCols = l.split(",");
    break;
  }
  const ovl = [f.overload_first_min, f.overload_last_min],
    cyc0 = f.cycling_from_min,
    inOvl = (m) => ovl[0] != null && m >= ovl[0] && m <= ovl[1],
    inCyc = (m) => cyc0 != null && m >= cyc0;
  const o = {
    rows: 0,
    badMinute: 0,
    badTime: 0,
    badStage: 0,
    hotLoad: 0,
    hotLoadAt: null,
    s1At33: 0,
    s1At33Outside: 0,
    strOver: [0, 0, 0, 0, 0],
    strRamp: [0, 0, 0, 0, 0],
    firstOver: null,
    firstRamp: null,
    s2FirstRamp: null,
    monitorMismatch: 0,
    alarmRows: 0,
    alarmWrong: 0,
    alarmBy: {},
    ovlT: -Infinity,
    ovlZ: -Infinity,
    peak: {},
    ageZero: null,
    sawColdOff: false,
    afterCold: null,
    last: null,
  };
  let h = null,
    ix = null,
    prev = null;
  for await (const l of lines(path.join(DIR, "sofc_twin_dataset.csv.gz"))) {
    const v = l.split(",");
    if (!h) {
      h = v;
      const c = (n) => h.indexOf(n);
      ix = {
        T: c("T_stack_C"),
        Z: c("TIRZ_8_1_3"),
        A: c("alarm_code"),
        I: [1, 2, 3, 4, 5].map((k) => c(`I_stack_s${k}_A`)),
        M: [1, 2, 3, 4, 5].map((k) =>
          c(`PLC_hostSetp_ctrl_ctEIRC4${k}_rCurrMonitor`),
        ),
        trip: Object.entries(sm.trip_limits).map(([n, lim]) => [
          n,
          c(n),
          lim,
        ]),
      };
      continue;
    }
    const m = o.rows++,
      st = v[2].replace(/"/g, ""),
      T = +v[ix.T],
      Z = +v[ix.Z],
      I = ix.I.map((i) => +v[i]);
    if (+v[1] !== m) o.badMinute++;
    if (
      v[0] !==
      new Date(START + m * 60000).toISOString().slice(0, 16).replace("T", " ")
    )
      o.badTime++;
    if (!STAGES.includes(st)) o.badStage++;
    const p = (o.peak[st] ||= { T: -Infinity, Z: -Infinity });
    p.T = Math.max(p.T, T);
    p.Z = Math.max(p.Z, Z);
    if (st === "Part load") o.ageZero ??= m;
    if (LOADS.includes(st)) {
      if (T > T_MAX + EPS && !inOvl(m) && !inCyc(m)) {
        o.hotLoad++;
        o.hotLoadAt ??= m;
      }
    }
    // first part load after the cold stop's restart = first part load after the cold stop's Shutdown minutes
    if (
      f.cold_stop_min.length &&
      m > f.cold_stop_min[0] &&
      o.sawColdOff &&
      st === "Part load"
    )
      o.afterCold ??= m;
    if (f.cold_stop_min.length && m > f.cold_stop_min[0] && st === "Shutdown")
      o.sawColdOff = true;
    if (I[0] === 33) {
      o.s1At33++;
      if (!inOvl(m)) o.s1At33Outside++;
    }
    I.forEach((x, k) => {
      if (+v[ix.M[k]] !== x) o.monitorMismatch++;
      const fault = (k === 0 && inOvl(m)) || (k === 1 && inCyc(m));
      if (x > I_MAX + EPS) {
        o.firstOver ??= m;
        if (!fault) o.strOver[k]++;
      }
      if (prev && Math.abs(x - prev[k]) > RAMP_MAX + EPS) {
        o.firstRamp ??= m;
        if (k === 1) o.s2FirstRamp ??= m;
        if (!fault) o.strRamp[k]++;
      }
    });
    if (inOvl(m)) {
      o.ovlT = Math.max(o.ovlT, T);
      o.ovlZ = Math.max(o.ovlZ, Z);
    }
    const want = ix.trip
      .filter(([, i, lim]) => v[i] !== "" && +v[i] >= lim)
      .map(([n]) => n)
      .join(";");
    if (v[ix.A] !== want) o.alarmWrong++;
    if (v[ix.A]) {
      o.alarmRows++;
      const w = inOvl(m) ? "overload" : inCyc(m) ? "cycling" : "no fault";
      o.alarmBy[`${v[ix.A]} (${st}, ${w})`] =
        (o.alarmBy[`${v[ix.A]} (${st}, ${w})`] || 0) + 1;
    }
    o.last = st;
    prev = I;
  }
  const events = fs
    .readFileSync(path.join(DIR, "events.csv"), "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => l.split(",")[2].replace(/"/g, ""));
  const coldStops = events.filter((s) => s === "Shutdown").length,
    missing = refCols.filter((c) => !h.includes(c));
  const N = sm.minutes;

  const checks = [
    ["1 rows", `${o.rows} rows`, o.rows === N],
    [
      "1 minute = row index, timestamps continuous",
      `${o.badMinute} bad minutes, ${o.badTime} bad timestamps`,
      !o.badMinute && !o.badTime,
    ],
    [
      "2 all reference columns present",
      `${refCols.length} reference columns, ${missing.length} missing${missing.length ? ": " + missing.join(" ") : ""}`,
      !missing.length,
    ],
    [
      "plant_stage values",
      `${o.badStage} rows outside the 7 stages`,
      !o.badStage,
    ],
    [
      `4 T_stack_C ≤ ${T_MAX} °C in part load / rated power outside fault windows`,
      `${o.hotLoad} minutes above${o.hotLoadAt != null ? ", first " + o.hotLoadAt : ""}`,
      !o.hotLoad,
    ],
    [
      "6 strings 3–5 never > 30 A or > 1 A/min",
      `over ${o.strOver.slice(2).join("/")}, ramp ${o.strRamp.slice(2).join("/")} min`,
      o.strOver.slice(2).every((x) => !x) &&
        o.strRamp.slice(2).every((x) => !x),
    ],
    [
      "6 strings 1–2 not outside their fault windows",
      `over ${o.strOver.slice(0, 2).join("/")}, ramp ${o.strRamp.slice(0, 2).join("/")} min`,
      o.strOver.slice(0, 2).every((x) => !x) &&
        o.strRamp.slice(0, 2).every((x) => !x),
    ],
    [
      "string 1 at 33 A for exactly 720 min, all in the overload window",
      `${o.s1At33} min (${o.s1At33Outside} outside), window ${ovl[0]}–${ovl[1]}`,
      o.s1At33 === 720 && !o.s1At33Outside,
    ],
    [
      "string 2 first > 1 A/min at the cycling start",
      `first ${o.s2FirstRamp}, cycling start ${cyc0}`,
      o.s2FirstRamp != null && o.s2FirstRamp === cyc0,
    ],
    [
      "exactly one cold stop",
      `${coldStops} shutdown visit(s), starts minute ${f.cold_stop_min.join(", ")}`,
      coldStops === 1 && f.cold_stop_min.length === 1,
    ],
    ["last row not Shutdown", `last stage ${o.last}`, o.last !== "Shutdown"],
    [
      "I_stack_s<k>_A = rCurrMonitor",
      `${o.monitorMismatch} mismatches`,
      !o.monitorMismatch,
    ],
    [
      "alarm_code only where a TRIP limit is reached",
      `${o.alarmRows} alarm rows, ${o.alarmWrong} rows disagree with the limits`,
      !o.alarmWrong,
    ],
  ];
  console.log("| Check | Value | Result |\n|---|---|---|");
  for (const [n, val, ok] of checks)
    console.log(`| ${n} | ${val} | ${ok ? "pass" : "FAIL"} |`);
  console.log(
    `\nOverload window: stack max ${o.ovlT} °C, safety TC TIRZ_8_1_3 max ${o.ovlZ} °C`,
  );
  console.log("Peaks by stage (stack / safety TC):");
  for (const [st, p] of Object.entries(o.peak))
    console.log(`  ${st}: ${p.T} / ${p.Z} °C`);
  console.log("Alarm rows:", JSON.stringify(o.alarmBy, null, 1));

  // keys, order and list shapes follow the spec's exact scenario.json schema (section 9)
  const age = (m) => +((m - o.ageZero) / 60).toFixed(2),
    scen = (id, label, m) => ({
      id,
      label,
      anchor_minute: m,
      anchor_age_h: age(m),
    }),
    stacks = (s) => [1, 2, 3, 4].map((k) => `s${s}k${k}`),
    ops = sm.operating_settings;
  const scenario = {
    origin: "simulated",
    note:
      "The plant run is simulated by the POC 2D plant twin (headless, 150 days, three deliberate faults); " +
      "stack voltages and forecasts come from the NEST cell model.",
    age_zero_minute: o.ageZero,
    scenarios: [
      scen("baseline", "Baseline", BASELINE_MIN),
      scen("after_cold_stop", "After the failed cold stop", o.afterCold),
      scen("load_cycling", "Load cycling drift visible", CYCLING_ANCHOR_MIN),
    ],
    faults: [
      {
        type: "overload_spell",
        stacks: stacks(1),
        start_minute: ovl[0],
        end_minute: ovl[1],
        signals: { I_stack_s1_A: "33 A" },
      },
      {
        type: "failed_cold_stop_reoxidation",
        stacks: ["s3k2"],
        start_minute: f.cold_stop_min[0],
        end_minute: null,
        signals: { V_stack_s3k2_V: "lasting step" },
      },
      {
        type: "fast_load_cycling",
        stacks: stacks(2),
        start_minute: cyc0,
        end_minute: N - 1,
        signals: { I_stack_s2_A: "3 A/min triangle" },
      },
    ],
    expected_crossings: [
      {
        limit: "stack-current",
        value: I_MAX,
        unit: "A",
        first_minute: o.firstOver,
      },
      {
        limit: "current-ramp",
        value: RAMP_MAX,
        unit: "A/min",
        first_minute: o.firstRamp,
      },
    ],
    operating_settings: {
      part_load: ops["Part load"],
      rated_power: ops["Rated power"],
    },
  };
  fs.writeFileSync(
    path.join(DIR, "scenario_poc.json"),
    JSON.stringify(scenario, null, 1),
  );
  console.log("\nscenario_poc.json:", JSON.stringify(scenario));
  process.exit(checks.every((c) => c[2]) ? 0 : 1);
}
main();
