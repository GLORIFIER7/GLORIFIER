# Bounded materials and synthetic-neuron intelligence (P1)

This source increment extends Digital Me's established offline Node scientific-computation boundary. It is not a new core execution engine. No dependencies, provider calls, production credentials, remote services, persistence, medical inputs, physical experiments or new execution grants are needed.

## Fixed benign material reference

`evaluateSiliconCrystalDensity()` compares an ideal natural silicon cubic cell with NIST published reference values. With eight atoms per cell and edge length `a`, cell volume is `a^3` and cell mass follows from eight atoms and the approximate molar mass. Density is computed in kg/m³ and converted to g/cm³. Molar volume is computed from cell volume and the Avogadro constant.

Retained numeric reference evidence:

- [2022 CODATA constants, table XXXIV](https://tsapps.nist.gov/publication/get_pdf.cfm?pub_id=958143#page=50): ideal natural silicon cell edge 5.431020511 × 10⁻¹⁰ m (22.5 °C, vacuum); molar volume 1.205883199 × 10⁻⁵ m³/mol.
- [NIST silicon atomic data](https://physics.nist.gov/PhysRefData/Handbook/Tables/silicontable1.htm): atomic weight 28.0855, used here as approximate molar mass 28.0855 g/mol.
- [NIST STAR silicon composition](https://physics.nist.gov/cgi-bin/Star/compos.pl?matno=014&mode=text): educational rounded density reference 2.33 g/cm³.
- [NIST mole definition](https://www.nist.gov/pml/owm/si-units-amount-substance): 6.02214076 × 10²³ elementary entities/mol (exact definition).

Offline output: 2329.039829781438 kg/m³ = 2.329039829781438 g/cm³; rounded-reference absolute difference 0.000960170218562 g/cm³, below pre-set 0.005 g/cm³. Computed molar volume 1.2058831987701815 × 10⁻⁵ m³/mol differs from the tabulated value by approximately 2.299 × 10⁻¹⁵ m³/mol, below the educational tolerance 1 × 10⁻¹² m³/mol. Tests additionally use a separate direct angstrom-to-centimetre conversion. The NIST CODATA cell and molar-volume reference may share metrological data; neither agreement nor rounding establishes independent laboratory reproduction, new material discovery, or precision uncertainty.

## Synthetic abstract neuron comparison

`compareSyntheticNeuronModels({timeConstantSteps, threshold, drives})` evaluates a single stateful leaky threshold unit and a stateless threshold unit over the same caller-supplied **dimensionless synthetic** drive sequence. Each step has constant drive d in [0,1] and unit duration. Before reset, the exact solution is v ← exp(-1/τ) v + (1-exp(-1/τ)) d. End-of-step threshold crossings emit at most one synthetic spike and reset state to zero. The stateless unit instead activates whenever the current drive alone meets the threshold. Outputs supply numeric traces and zero-based spike/activation indices, not clinical signals or real-time neural predictions; there is no biological timescale, refractory behavior, training, biological learning, brain equivalence or consciousness claim.

Maximum 256 steps, two state trace values per step and at most one event per step for each model. Time constant is restricted to 0.25–128 synthetic steps; threshold to [10⁻⁶,1]. Tests verify analytical constant-drive and post-impulse solutions, reset invariants across a deterministic parameter grid, malformed/oversized input, canonical digests and strict refusal of accessors and authority-bearing extras. The reproducible fixture τ=2, threshold=0.6, drives=[1,1,1,0,1,1] yields stateful spikes at [1,5], stateless activations at [0,1,2,4,5].

## Evidence status and next gates

Both are offline computational results and remain `NOT VERIFIED` as independently admitted, live or operational capabilities. Neither result grants execution, persistence, publication or independent-review authority. Run `node --test digital-me/test/materials-neuroscience.test.mjs` with the repository's pinned Node version. The module uses only the built-in SHA-256 implementation for input integrity and pure numerics. Source choices, exact input fingerprint and comparison tolerances remain inspectable. Domain registry intake, governed durable evidence receipts, independent reference implementations (e.g. ASE/pymatgen for safe lattice geometry, Brian2/NEST for synthetic neural models), broader benign models and integration review remain separate acceptance steps. No such external package is installed or claimed operational.
