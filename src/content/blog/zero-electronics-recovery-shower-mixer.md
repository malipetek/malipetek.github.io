---
title: Designing a Zero-Electronics Shower Mixer That Eliminates Cold Startup Waste
category: Hardware
date: 2026-12-04
summary: How we engineered, CFD-simulated in OpenFOAM, and stress-tested a 100% mechanical 5 L wall-retrofit thermostatic recovery shower mixer — and the real physics traps we caught before cutting metal.
cover: /projects/recovery-shower-mixer/illustration.jpg
coverAlt: "Editorial technical cutaway illustration of the Zero-Waste Recovery Shower Mixer showing the wall-mounted 5 L stainless steel vessel, EPDM diaphragm, swirling cold and hot water plumes around vortex baffles, central perforated standpipe, copper wax actuator, handheld shower wand, and rain shower head."
draft: false
---

Every time you turn on a shower, **3 to 6 liters of cold water** sitting in the hot-water pipe flush straight down the drain while you stand outside waiting for it to warm up. Across Europe, that startup waste (plus walking away while the shower runs) accounts for **10–30% of all shower water**.

Today, the market only gives you two extremes:
- **€30 trickle valves**, which still dump the entire cold pipe slug down the drain before slowing to a drip.
- **€3,000–€6,000 electronic greywater showers** (Orbital, RainStick, GROHE Everstream), which need floor demolition, mains electricity in a wet zone, UV lamps, filter cartridges, and asking people to shower in recycled drain water.

I wanted to know if you could build the **"missing middle"**: a **100% mechanical, zero-electronics, 15-minute wall retrofit** (`150 mm` standard S-unions) that catches the cold startup slug, mixes it with arriving hot water to `38 °C`, and delivers 100% fresh potable water with **zero startup waste** and **zero cold shock**.

Here is what the physics, 3D OpenFOAM fluid simulations, and real component datasheet stress-tests taught us — including **four real engineering traps** that would have broken a naive prototype.

---

## 1. Bottom-Fed Buoyancy vs. Top-Fed Stratification

The first instinct for a wall-mounted recovery tank is to hang it below the mixer bar and feed water in from the top. That fails immediately: when `65 °C` hot water enters the top of a tank holding `15 °C` cold water, hot water is lighter (`980.6 kg/m³` vs `999.2 kg/m³`), so it floats in a thin hot layer on top (`+49.9 °C` stratification) and fools a top-mounted valve while cold water sits untouched at the bottom.

Flipping the architecture — mounting a slim **flat-oval 316L stainless vessel (`221 × 101 × 437 mm`, `5.06 L` usable at 3 bar)** *above* the brass thermostatic bar with an **EPDM bladder + nitrogen cushion on top** and **water entering at the bottom** — turns buoyancy into a free mixer.

We ran a real 3D **OpenFOAM 2-phase VOF + thermal buoyancy simulation (`compressibleInterFoam`, `k–ω SST`)** directly on the CAD geometry as the cavity filled from `1.82 L` (`15 °C`) to `4.07 L` (`42.4 °C`) at `9 L/min` (`99.96%` mass conservation, `99.5%` energy conservation):

![OpenFOAM 2-phase VOF cavity-fill thermal mixing analysis](/projects/recovery-shower-mixer/openfoam-mixing-analysis.png)

- Vertical stratification stayed within **`-0.8 °C to +1.3 °C`** across the active fill (`5–12.5 s`).
- Spatial temperature uniformity `σ_T` dropped to **`3.0–3.7 °C`** while `65 °C` water actively jetted into `15 °C` water.
- Better yet, the CFD revealed a subtle center-bay lag (`-3.5 °C` around the wax bulb) caused by solid tie-stay plates — which we fixed directly in CAD by opening `28 × 32 mm` lower cross-flush cutouts flanking the copper wax bulb.

![Blender Cycles cutaway showing real 3D OpenFOAM fluid simulation](/projects/recovery-shower-mixer/openfoam-cutaway.png)

---

## 2. Trap #1 & #2: Why the Thermostatic Cartridge MUST Sit Downstream

Our biggest architectural catch came from stress-testing the thermostatic mechanism against **real commercial datasheets** (Vernet wax actuators and Sedal `TM001`/`TM006` EN 1111 cartridges):

1. **Thermodynamic Dilution Lockup:** If you put the user's thermostatic mixing cartridge *upstream* of the 5 L tank, it caps incoming water at `38 °C` before it enters a tank holding `2.5–3.0 L` of `15 °C` water. The tank only climbs asymptotically to `~34.8 °C` and **never reaches `38 °C` inside 5 L**. Worse, if the user dials a `30 °C` cool summer shower, the tank never reaches the release valve's cracking temperature — total lockup.
2. **Unbalanced Pressure Lockup at 5 bar:** Across `5.0 bar` mains pressure, an unbalanced `Ø16 mm` poppet sees `100.5 N` of hydraulic force. With a return spring (`30 N`) and `3×` aged limescale O-ring stiction (`13.5 N`), it needs `144 N` — locking a `Ø15 mm` (`90 N`) Vernet wax element completely shut (`SF = 0.62×`).

**The Verified Architecture:**
- The 5 L tank sits **exclusively on the HOT line**, receiving `100%` unmixed hot-pipe water (`15 °C` slug → `65 °C` boiler water).
- A **hydraulically balanced `Ø16 mm` 2-land spool** driven by a **`Ø18 mm` (`180 N`) Vernet wax actuator** (`STO = 34 °C`, `FTO = 40 °C`) holds both Hot-from-Tank and Mains-Cold shut until the tank warms (`SF = 3.79×` even at `5 bar` + `3×` limescale stiction).
- Downstream sits a **100% standard, off-the-shelf EN 1111 thermostatic mixing cartridge** (Sedal `TM001` / Vernet `CA43`) operating in its native atmospheric-outlet environment — delivering any dialed temperature (`25–50 °C`) with **`0.03 s` cold-failure anti-scald shutoff** (`0.005 L` in 5 s vs EN 1111's `0.20 L` limit).

![Thermostatic reliability 18-corner stress test](/projects/recovery-shower-mixer/thermostat-reliability.png)

---

## 3. Trap #3: Eliminating Hot/Cold Patches with an Internal Perforated Standpipe

Even with great tank mixing during startup, what happens the second the shower opens and `65 °C` water enters the bottom *while* `38 °C` water exits the bottom simultaneously? With a `10 mm` gap between inlet and outlet, incoming hot water can short-circuit straight across into the exit, sending `±5.2 °C` hot/cold patches to the mixer.

The fix is a **stainless 316L internal perforated exit standpipe** (`Ø18 mm` OD) rising `150 mm` upward into the middle-upper water zone (`100 mm` safely below the EPDM diaphragm), with **24 radial `Ø4 mm` diffuser holes** distributed along the middle section:

- Moves exit `15×` farther from the bottom entrance while preserving bottom-fed buoyancy mixing.
- Averages out local eddies across 24 intake holes, cutting thermal patch ripple by **`14.9×`** (from `±5.2 °C` down to **`±0.35 °C`**) with just `0.007 bar` head loss.

---

## 4. Trap #4: Overflow Safety & Zero-Waste Post-Shower Auto-Empty ("Eco-Finish")

Two edge cases complete the mechanical loop:

1. **What if the bathroom is 30 m from the boiler (an 8–10 L cold pipe slug)?** A screw-in **zero-electronics differential-pressure + thermal-gated cold-purge cartridge** (`G1/2` bottom-right port with EN 1717 air-gap collar) monitors `ΔP = P_inlet - P_tank`. While filling (`< 100%`), `ΔP > 0.22 bar` holds it closed (`0.0 L` wasted on normal `≤ 2.5 L` slugs). If the tank hits `100%` full while still cold, `ΔP` drops and the damped purge spool bleeds `~4.8 L/min` until hot water arrives, then locks shut at `38 °C` across `1.5–5.0 bar` mains.
2. **How do you empty the 5 L tank after showering without wasting those 5 liters?** Simply draining 5 L to the floor after saving 3 L at startup would be a *net loss* of `-2 L`! Instead, turning the handle to **`FINISH` (Eco-Rinse)** one click before `OFF` closes the wall mains while the compressed nitrogen cushion pushes the remaining **~4.7 L of warm `38 °C` tank water out through your shower head for a 30-second final rinse**, tapering automatically to zero with **`0.06 L` left** — **0.0 L wasted at startup, 0.0 L wasted at shutdown, zero stagnant Legionella water**, and 100% empty for the next shower.

![Perforated exit standpipe and Eco-Finish auto-empty verification](/projects/recovery-shower-mixer/standpipe-reset-analysis.png)

![Bottom coaxial tank output and 3 external G1/2 ports](/projects/recovery-shower-mixer/outlets-closeup.png)

---

## What's Next

All 42 automated engineering checks (strength, hydraulics, EN 1111 transient response, OpenFOAM VOF mixing, standpipe diffusion, and Eco-Finish reset) are passing on paper. The next step isn't another simulation — it's bolting together an ugly ~€400 benchtop rig from an off-the-shelf 5 L potable expansion vessel, a Vernet `Ø18 mm` wax element, and a Sedal `TM001` cartridge to test everything in real water.

Explore the full interactive 3D model and specs on the [product page](/projects/recovery-shower-mixer).
