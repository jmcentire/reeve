// Generator barrel (plan 04, Phase 3).
//
// Importing this module runs the four first-party generators' module bodies,
// each of which self-registers via registerSeedGenerator at load. A single
// `import '../seed/generators/index.js'` (from the corpus orchestrator and the
// CLI) is therefore all it takes to make every generator resolvable through the
// registry — the same "import for side-effect registration" shape the role and
// action-handler catalogs use.

import './long-tail-history.js';
import './busy-week.js';
import './cold-start.js';
import './adversarial-mix.js';
