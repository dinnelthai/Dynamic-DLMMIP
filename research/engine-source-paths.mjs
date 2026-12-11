// Canonical 13 browser-servable engine module paths.
export const engineSourcePaths = Object.freeze(["research/engine.mjs", "research/engine-source-paths.mjs",
  ...("numeric accounting market risk liquidity events forecast evaluation decision session experiments".split(" ")
    .map(n => `research/engine/${n}.mjs`))]);
