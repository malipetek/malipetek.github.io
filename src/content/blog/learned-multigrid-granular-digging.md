---
title: "A learned multigrid optimizer for granular digging"
category: research
date: 2027-01-02
summary: "A width-32 multigrid optimizer reached scale-invariant rest in cohesive soil, reproduced all 71 reference fractures, and ran a 3,456-grain digging yard live in WebAssembly."
cover: /multigrid-yard-final.png
coverAlt: "The digging yard demo with a blade pushing through a bed of cohesive soil simulated by the multigrid optimizer"
draft: false
---

We are building toward a hyper-realistic excavator digging game. The soil has to fracture like cohesive dirt when the blade cuts it. It also has to stop moving when the blade stops.

An accurate classical granular simulation can do both, but it is too expensive for this game. Granular contact is stiff, so classical discrete element method (DEM) solvers need 10,000 to 1,000,000 microsteps for one simulated second. Our learned optimizer uses 300 steps per simulated second. Each step runs eight learned updates.

The learned solver follows the NeDO pattern: a neural network acts as the iterative optimizer inside the implicit step instead of a classical solver running to convergence.

The current result is **v3dag2_i2000**, a width-32, depth-1 multigrid network with 11,238 parameters.

On the canonical dig it breaks exactly the 71 bonds broken by the exact L-BFGS reference. The 569 surviving bonds match the reference pattern. The rubble then stays at machine-zero rest for more than 600 steps. Across beds of 216 to 1,000 grains, mean rest speed stays between 0.0004 and 0.006 m/s instead of growing with grain count. The same network runs client-side in WebAssembly demos with up to 3,456 cemented soil grains.

## The canonical dig

The evaluation bed has 256 grains and 640 irreversible tension-only bonds. These bonds break at 20% strain. We pin the bottom layer because an unpinned bed mostly slides instead of digging. Twenty pinned kinematic particles form the blade, push 12 cm through the bed at 0.4 mm per substep, and then park.

The reference is exact implicit Euler, converged with L-BFGS at every substep. In that reference the blade compresses the bed until fracture starts around substep 114; 71 of the 640 bonds break. The outcome is a slab-like excavation and dead rest.

We care about behavioral equality more than a single position error: the fracture pattern has to match, and the bed has to stop moving. A network can have a decent position error and still inject energy long after the blade parks, so position error alone cannot certify a dig.

The width-16 predecessor had already passed this canonical test at the original scale. Its best checkpoint matched the fracture count exactly, with 0.14 cm positional RMSE and dead rest. The failure appeared when we asked it to rest in larger beds.

## The first failure: rest scaled with grain count

The width-16 network was not scale-invariant. A 6 × 6 × 6 bed could settle while 8 × 8 × 8 and 10 × 10 × 10 beds boiled. At fixed aspect ratio, energy injection grew with grain count.

We spent a long campaign treating this as a training-distribution problem. The restfix v1 and v2 distributions used exact-solver settling snapshots, static beds, confined compression, shear, and fracture diversity. They improved the small beds. They did not transfer to 800 or more grains.

The cause was architectural. One-ring message passing propagates information about one edge per optimizer iteration. A deep bed needs domain-wide force consistency in every implicit step. The network could correct local errors and still miss the global stress state. Distribution repair did not add the missing global communication.

## The fix: a multigrid V-cycle

The replacement architecture came from tinyNeDO's cloth work. Each block still does fine-grain message passing, then restricts the state to coarse clusters, passes messages across two coarse hops, and prolongates the correction back to the grains. One block can move information across the whole bed instead of one neighborhood.

The multigrid network is width 32 and depth 1. It has 11,238 parameters. We trained it from scratch on the snapshot-restart distribution.

The scale problem disappeared in the first multigrid campaign:

| measurement | result |
|---|---|
| canonical dig fracture | 71 broken bonds, exactly the reference's 71 |
| post-dig rest | machine zero sustained for 600+ steps |
| surviving rubble bonds | 569 of 569 matching the exact reference pattern |
| 1,620-grain demo bed | 0.0001 to 0.0004 m/s mean speed |
| width-16 baseline on the same demo scale | 0.057 m/s mean speed |
| replicated settle ladder, 216 to 1,000 grains | 0.0004 to 0.006 m/s mean speed |

The width-16 distribution campaign never reached this result. Rest injection no longer grows with the bed. It stays at or below 6 mm/s across the tested shapes.

## The second failure: the network boiled in its own rubble

Scale-invariant rest did not finish the dig. The first multigrid network trained on exact-solver rubble still boiled after it dug the bed itself.

The reason was distribution shift created by the network. Its own dig damage did not look like the exact-solver rubble we had harvested for training. Once the blade passed, the network entered states it had never been trained on. A slow 0.2 m/s motion could turn into a 3.0 m/s heating cascade.

We fixed this with two DAgger rounds. The evaluation loop ran the network through its own dig, harvested the network-generated post-dig states, and made them half of the settle training draws. Then we warm fine-tuned the network.

Round one removed the catastrophic cascade but left slow creep. Round two added deployment-matched 8-update substeps and live coarse adjacency, then fine-tuned at a 5e-6 learning rate. That produced v3dag2_i2000.

Checkpoint choice mattered. v3dag2_i1000 broke 291 bonds and boiled at the 3.3 m/s truncation ceiling. v3dag2_i500 matched the fracture count but kept creeping. v3dag2_i1500 and v3dag2_i2000 matched the dig and reached machine-zero rest. Training loss alone would not have told us which one to keep. Fixed behavioral evals did.

The PyTorch dig evaluator was broken: it carried a stale `v_prev`, missed pinned-row gradient masking, and truncated in the wrong order. We trust the JavaScript DigSim evaluator because it reproduces the validated reference behavior exactly. Several apparent contradictions in the campaign came from measurement code, not physics.

## The browser demos

We built two client-side demos. The canonical demo uses 1,620 soil grains with 4,356 bonds. Including the blade, it has 1,719 particles. The larger digging yard uses a 24 × 24 × 6 bed: 3,456 cemented grains with 9,504 initial bonds.

![The digging yard after a blade pass with loose rubble on the surface](/multigrid-yard-after-dig.png)

*The multigrid yard after a blade pass. In this frame the status pill shows 0.6 mm/s soil motion and 233 broken bonds.*

The yard has a blade and a 57-particle boulder that can be slammed into the bed. It also has a live solver switch. The same scene can run the multigrid network or its width-16 predecessor. An attract mode drives the loop: dig pass, settle, hold stillness, reset.

In the same attract dig, the legacy solver broke 1,581 bonds in 36 seconds. The multigrid solver broke 307. The legacy bed stayed near 0.02 m/s and lost its shape as grains separated at the edges. The multigrid bed decayed to about 4 mm/s after that harsher dig.

![The digging yard running the legacy width-16 solver, with the bed losing its shape and grains separating](/multigrid-yard-legacy.png)

*The same yard running the legacy width-16 solver. The status pill shows 1,581 broken bonds after the comparison pass.*

The soil dynamics run in the browser. There is no physics server. One part of the initial state is prepared offline: the yard loads a pre-settled bed snapshot captured after 200 solver steps, with all 9,504 bonds intact. That snapshot makes the page load in about 1.4 seconds. The digging, fracture, boulder impacts, solver comparison, and rest behavior are live simulation.

## Performance

The network uses 300 steps per simulated second because training and deployment use a 300 Hz timestep. That timestep is much larger than a classical DEM microstep, but the simulation is not real time yet.

Across those two demos, the single-threaded WebAssembly build runs at roughly 15 to 32 solver steps per second. At the heavy end, 15 steps per second against a 300 Hz simulation is about 20 times slower than real time. In wall-clock comparisons against reference-class computational solvers, it is still 50 to 500 times faster.

The bottleneck is the single CPU thread running the network and physics bookkeeping.

## The engineering that made the demo possible

Three implementation changes made the browser version possible.

First, the physics bookkeeping moved from dense pair matrices to a sparse pair table. The old version allocated N² scratch arrays. At 4,000 grains that is about 1 GB, which is impossible for a browser demo. The rewrite uses slot-indexed double buffers keyed by pair and iterates in the same order as before. The arithmetic stays bit-identical, memory drops by about 400×, and CPU time improves by about 2×. The regression dig stayed exact at 71 of 71 fractures.

Second, the multigrid network runs in a hand-written WASM SIMD kernel. The kernel matches the PyTorch reference within 6e-11 maximum absolute error on the parity fixture. The adapter also caches coarse multigrid edges once per step instead of rebuilding them for each of the 8 updates.

Third, browser module caching caused a silent failure mode. After edits, the simulation worker would die or the page would half-render while serving a mixture of old and new modules. The fix was boring and effective: a no-cache local server plus `?v=N` query strings on every module import. The version string has to move when the modules change.

## What still does not work

Within this evaluation, the canonical dig is solved. Violent full-width yard digs are not. They create damage outside the two DAgger rounds, and the post-dig bed creeps at about 4 mm/s. That is low enough to look still, but it is not machine-zero rest. A third harvest of violent-dig rubble is the known next training round if we need it.

The timestep is fixed by training. We have evidence at 300 Hz, not a variable-timestep solver. Changing the timestep is a new generalization question, not a demo knob.

The performance number is a single-threaded CPU number. We did not measure a parallel implementation. It also means the current browser demo cannot be called real time, even though it is far faster than the reference-class computational solvers.

The evaluation still has a narrow shape. One canonical bed, one blade motion, one cohesive material setting, and one friction coefficient carry most of the evidence. Bed geometries, blade shapes, material mixes, and larger validated dig scenarios remain open measurements.

For the excavator game, the evidence now covers the two required behaviors in the canonical dig: correct fracture and machine-zero rest. The measured performance gap is about 20 times slower than real time at the heavy end.
