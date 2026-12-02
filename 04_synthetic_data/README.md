# 04_synthetic_data

Makes new, realistic plant days by stitching together real stage episodes.

| Step | File | What it does |
|---|---|---|
| 1 | `build_library.py` | Builds `library/` from the real data: every stage episode, minute traces, stage-to-stage transitions |
| 2 | `pattern_generator.py` | Random stage order for a chosen total time (only allowed stage changes) → `datasets/seed_<seed>/pattern_<seed>.csv` (plan only) |
| 2b | `pattern_app.py` | Same, with a point-and-click screen: `cd "04_synthetic_data" && streamlit run pattern_app.py` |
| 3 | `pattern_filler.py` | Fills each block of a pattern with real sensor data → `synthetic_<seed>.parquet` + `.png`; the folder is renamed by availability and stage counts, e.g. `datasets/200h_af32pct_…_seed7/` (see `datasets/README.md`) |
| 4 | `to_twin.py` | Parquet → `synthetic_<seed>.csv.gz` in the same folder (heater power W→kW, −1 → blank). Play it in the 2D twin: Source → Data file (101 of 111 twin sensors filled by name) |

Stages: planning (library, generator, app) uses the old 7 operating stages on purpose. The synthetic parquet also has a `plant_stage` column with the decided 8 plant stages, copied from the real minute behind each row (`03_data_analysis/plant_stages/plant_stages_1min.parquet`). So Fuel switch, Air-flow cooling and Shutdown come out as parts of old-stage blocks; you cannot order them as blocks.

## Twin dataset app (2026-11-06)

**Open:** double-click `dataset_app.bat`. It starts a small local server (`dataset_app/server.js`, no window, this PC only, port 8517)
and opens the app (`dataset_app/index.html`) in its own Edge / Chrome window. The server stops by itself about 40 s after the
last app window closes. Pick start date, days, availability, part loads, cold shutdowns (hot standbys follow), press Make dataset:
progress bar, then availability, counts, stage strip + stack temperature, time per stage, stage changes and downloads.
Saved datasets (with `preview.json`) are listed and can be reopened.

**Needs:** Node.js on the PATH, Edge or Chrome, `curl.exe` (built into Windows 10/11), and the sibling folder `05_twin_2d`
(`app.js`, `data/sensors.js`, `data/bends.js`). No Python, no packages. Internet only for the Geist font and the icons
(without it the app falls back to system fonts and shows no icons).

**Command line (same generator):**
`node twin_dataset.js --days 181 --availability 95 --part-loads 5 --cold-shutdowns 1 [--hot-standbys 7] [--rated-powers 0] [--rated-hours 4] [--start 2027-01-01] [--out folder] [--check]`
→ `datasets/twin_<days>d_<availability>pct_<P>pl_<C>cs/` (`sofc_twin_dataset.csv.gz`: one row per minute, the twin's "Save data" columns + `timestamp`;
`events.csv`; `summary.json`; `preview.json` for the app). About 40 s per 6 months.

**Steady run (2026-11-24, command line only):** `node twin_dataset.js --steady-hours 41162 [--start 2027-01-01] [--out folder]`
→ `datasets/twin_steady_<hours>h/`: start up → 1 h hot standby → exactly that many hours of part load → 1 h hot standby →
shut down; the file ends at plant off. The block options (days, availability, counts, rated power) are ignored.
41,162 h = longest cell life in the Elcogen stack data (see `datasets/README.md`).

**Fault / demo options (2026-12-02, command line only, all off by default):** for the demo dataset in Nick's spec
(26 Nov 2026). Days count from 0 (day d starts at minute d × 1440).
- `--rated-day D`: the rated spell nearest day D starts at the start of day D.
- `--cold-stop-day D`: the cold shutdown nearest day D starts at the start of day D; after its restart, 1 h hot standby, then part load.
- `--overload`: string 1 at 33 A for 720 min, 12 h into the `--rated-day` spell (31, 32, 33 … 33, 32, 31 A: 1 A/min both ways).
- `--cycling-day D`: from day D to the end, string 2 runs a triangle 6.4 ↔ 30 A at 3 A/min whenever the plant is in part
  load or rated power; at 0 A stages it follows the plant.
- `--end-running`: no last hot standby and no final shutdown; the record ends in the last part load / rated power. All
  not-available time beyond the minimum goes to the cold shutdown stay, so the availability is close to, not exactly, the target.
- `--seed N`: written to `summary.json` only (the generator draws no random numbers).

With a day option or `--end-running`, part loads and hot standbys share the time between the fixed minutes by weight.
Every dataset now also has `I_stack_s1_A` … `I_stack_s5_A` (each string's current, = its `rCurrMonitor`) and
`alarm_code` (names from the twin's TRIP list whose trip value the reading reaches, `;`-joined; empty otherwise; the twin
never trips by itself). `summary.json` adds `seed`, `command`, `faults`, `trip_limits` and `operating_settings`.
`node scenario_poc.js datasets/<folder>` runs Nick's acceptance checks on a fault dataset and writes its `scenario_poc.json`.
Twin v3.7 ramps every current change at 1 A/min, so string currents no longer jump at stage changes. Rated power → hot
standby keeps the rated settings until every string is at 0 A (≤ 30 min), then the hot-standby settings; this avoids a
≈702 °C overshoot in hot standby.

**Finished datasets on SharePoint:** links at the top of `datasets/README.md`.

**v2.6 (2026-11-09):** the data has the twin v3.5 efficiency columns (`eta_module_pct`, `eta_string1..5_pct`; gross DC,
gas split 1/5 per string). `summary.json` adds `eta_part_load_pct` / `eta_rated_pct` (median module efficiency) and `sensors`
(column count); the app shows them as an Efficiency tile. Datasets made before v2.6 have no efficiency columns.

**Story:** runs the 2D twin (`05_twin_2d/app.js`, unchanged, headless) and presses its buttons. Start up from 25 °C at minute 0 →
hot standby → part loads and cold shutdowns (Shut down, cool to < 40 °C, air off, stay, Start plant), each between hot standbys →
final Shut down, plant off to the end. Twin rules (fuel switch only from hot standby, part load always back to hot standby) give
hot standbys = part loads + cold shutdowns + 1. No trips. Availability = part load + hot standby + fuel switch over the period
(as `03_data_analysis/scripts/availability.py`) and is exact: the last hot standby ends on the target minute. Part load and hot
standby share the available time 4 : 1 (fixed ±20 % cycle); the extra not available time is split over the cold shutdown stays and
the final plant off time. Minimum not available time ≈ 735 (start up) + 2,070 (final cooling) + 2,805 per cold shutdown minutes;
the generator stops with a message when the target cannot be met. It checks every count, the exact availability, first stage
heat up air and last stage shutdown.

`library/traces_1min.parquet` is also read by several notebooks in `03_data_analysis/`.
Explained in `06_deliverables/05_synthetic_data/`.
