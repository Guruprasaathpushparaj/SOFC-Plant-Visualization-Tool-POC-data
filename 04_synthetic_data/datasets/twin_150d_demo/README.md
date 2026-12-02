# twin_150d_demo (draft, 2 Dec 2026)

POC side of the demo data in Nick's spec "Demo data spec: monitoring run and degradation scenarios" (26 Nov 2026):
150 days of a simulated SOFC plant, one row per minute, with three deliberate faults.

**Every value in this folder is simulated.** Nothing here was measured on the plant. The data comes from the 2D plant
twin (`05_twin_2d/app.js`, version 3.7), run without its window. The data is smooth, with no sensor noise.

## How it was made

From the folder `04_synthetic_data`:

```
node twin_dataset.js --days 150 --start 2027-01-01 --availability 98.3 --part-loads 4 --cold-shutdowns 1 --rated-powers 4 --rated-hours 50 --rated-day 40 --cold-stop-day 75 --overload --cycling-day 90 --end-running --seed 0 --out twin_150d_demo
node scenario_poc.js datasets/twin_150d_demo
```

- Seed 0. The generator draws no random numbers, so the same command always gives the same file. The seed is only a label.
- The second command checks the file against the acceptance checks this side owns (all pass) and writes `scenario_poc.json`.

## Operating settings are model extrapolation

The plant never ran part load longer than 44 minutes or above 34 kW. The settings below hold the stack at or below 700 °C
in the twin, but the temperatures come from stretching the twin's fitted heat balance, not from plant data.

| Stage | Current per string | Air | Natural gas | Air heater target | Stack (settled, no fault) |
|---|---|---|---|---|---|
| Part load | 6.4 A | 10,000 ln/min | 70 ln/min | 580 °C | 679.9 °C |
| Rated power | 30 A | 10,000 ln/min | 180 ln/min | 300 °C | 689.1 °C |

## Timeline

Minute 0 = 2027-01-01 00:00 (naive local time). Day d starts at minute d × 1,440.

| Minute | Time | What happens |
|---|---|---|
| 0 | 01 Jan 00:00 | Cold start from 25 °C |
| 8,859 | 07 Jan 03:39 | First part load (age zero) |
| 43,200 | 31 Jan 00:00 | Scenario anchor: baseline (day 30) |
| 57,600 – 60,599 | 10–12 Feb | Rated power, 50 h, includes day 40 |
| 58,318 – 59,041 | 10–11 Feb | **Fault 1: overload.** String 1 at 33 A for 720 min (ramps 1 A/min both ways) |
| 96,543 – 99,542 | 9–11 Mar | Rated power, 50 h |
| 108,000 | 17 Mar 00:00 | **Fault 2: cold stop** (day 75). Cools to 40 °C, air off 2 h, restart |
| 111,090 | 19 Mar 03:30 | First part load after the cold stop (scenario anchor; stack still warming from 533 °C) |
| 129,600 | 31 Mar 00:00 | **Fault 3: load cycling** starts (day 90), runs to the end |
| 156,049 – 159,048 | 19–21 Apr | Rated power, 50 h |
| 187,200 | 10 May 00:00 | Scenario anchor: load cycling (day 130) |
| 213,000 – 215,999 | 28–31 May | Rated power; the file ends here, still running |

Availability (part load + hot standby + rated power) is 98.26 %, not 85 %: there is only one short cold stop and no
final shutdown, so that the after-cold-stop anchor falls before the cycling starts.

## The faults are deliberate

The platform should flag these. They are not errors in the data.

- **String currents above 30 A:** string 1 from minute 58,318 to 59,041 (33 A for exactly 720 min).
- **Current ramps above 1 A/min:** string 2 from minute 129,600, a triangle between 6.4 and 30 A at 3 A/min
  (about 8 min up, 8 min down) whenever the plant is in part load or rated power. In hot standby it follows the plant.
- **Cold stop at minute 108,000:** in this file it is a normal cool-down and restart. Its damage (a lasting voltage step on
  stack s3k2) comes with the stack voltages from the NEST side.

Every other current change ramps at 1 A/min or less. Strings 3, 4 and 5 never pass 30 A or 1 A/min.

## alarm_code

It is empty unless a reading reaches a trip value from the twin's own trip list (`trip_limits` in `summary.json`). Then it holds
that sensor's name (several are joined with `;`). The twin never trips by itself: the plant keeps running in the data.
In this file only the stack safety thermocouple TIRZ 8.1.3 (trip 720 °C) appears:

| Where | Minutes | Why |
|---|---|---|
| Part load during load cycling | 66,654 | The extra current on string 2 heats the stack to about 703 °C (safety thermocouple about 728 °C) |
| Rated power during load cycling | 62 | The stack enters rated power still hot from cycling part load |

Both are inside the load-cycling fault window. During the overload the safety thermocouple peaks at 718.7 °C
(stack 694.8 °C), just under the trip. When rated power ends, the rated settings are kept until every string has ramped
to 0 A, and only then the hot-standby settings apply; hot standby peaks at 689.1 °C (safety thermocouple 712.4 °C).

## Stack voltages

The 20 `V_stack_s{s}k{k}_V` columns come from the NEST cell side and were joined into this file afterwards; the four
stacks of a string add up to `TotalVoltage_M{s}`, which the join rewrote. How they are made: see "Cell side" below.
If the twin run is made again, run the join again (`python studies/exports/poc_demo_join.py --twin <folder>` in
sofc-datagen); it rebuilds from the twin's original voltages.

## Files

| File | Content |
|---|---|
| `sofc_twin_dataset.csv.gz` | 216,000 rows, 149 columns: `timestamp`, `minute`, `plant_stage`, the 120 twin sensor columns, `I_stack_s1_A` … `I_stack_s5_A`, `V_stack_s1k1_V` … `V_stack_s5k4_V`, `alarm_code` |
| `events.csv` | One row per stage change: minute, time, stage, stack °C |
| `summary.json` | Command, seed, minutes per stage, counts, fault minutes, trip limits, operating settings; `cell_side` = cell model version, commands and seed |
| `preview.json` | Hourly stack temperature and total power, plus the stage changes (for the dataset app) |
| `scenario.json` | Scenario manifest: age zero, scenario anchors, faults, expected limit crossings, degradation model, operating settings, cell layout, decisions D1–D6 |
| `degradation/cell_trajectory.parquet` | Forecasts: every cell of every stack over age, per scenario, history and projection |
| `degradation/cell_outcome.csv` | One row per scenario × stack × cell: start voltage, end of life, remaining life, main loss |
| `degradation/stack_outcome.csv` | One row per scenario × stack: main loss and diagnosis |
| `scenario_poc.json` | Working file: the POC half that `scenario.json` is built from (`node scenario_poc.js`); not part of the release |

Stage names in `plant_stage`: Heat-up air, Heat-up N₂+H₂, Fuel switch (shown as "Hot standby" in the twin), Part load,
Rated power, Air-flow cooling, Shutdown.

<!-- cell side: written by sofc-datagen studies/exports/poc_demo_join.py -->
## Cell side: stack voltages, forecasts and scenario.json

The 20 `V_stack_s{s}k{k}_V` columns, `TotalVoltage_M1..5`, `scenario.json` and `degradation/`
come from the NEST cell model (sofc-datagen), joined onto this twin run. The twin's own
`TotalVoltage_M1..5` are kept in sofc-datagen (`studies/results/poc_demo_cells/twin_original/`).

- **Sources.** Cells: the 32 Elcogen cells of the D-045 NEST stack fleet (nest-soc 0.3.0), placed
  with its `stack_layout.csv`, 119 per stack, fleet stack to plant stack by seed 20261202
  (`cell_layout` in `scenario.json`). Ageing: NEST constant-current runs at 6.4 A /
  680 °C and 30 A / 689 °C (sofc-datagen `s47`), joined along this file's string
  currents (Nick's D2 fallback): ageing only in minutes under load, linear in current between the
  two curves. The pattern repeats after day 150 until every cell has reached 80 %.
- **Fault sizes are SOCRATES inputs**, not NEST results: overload −3.2 % and
  +26 °C inside the spell only; failed cold stop on s3k2 a lasting
  −0.8 % stack-mean step on cells 1–24 (cell 1 most),
  then stack-mean ageing × 0.44/0.42; fast load
  cycling −2.66 %/1,000 h under load on string 2 from its start to end of life.
- **"Test rig" drift is included**: NEST's simulated furnace, flow and steam drift are part of
  `V_ref_V` (column `loss_test_rig_V`).
- **Cells are isothermal**, so `T_cell_max_C` only moves in the overload spell.
- Stack voltage per minute = `TotalVoltage_M` (twin) × the stack's share of its string's NEST
  voltage × the stack's summed (1 − loss fraction) of its cells; `TotalVoltage_M` is rewritten as
  the sum of its four stacks.
<!-- /cell side -->
