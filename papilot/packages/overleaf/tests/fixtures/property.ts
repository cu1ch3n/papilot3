// Deterministic seeded property-testing subset matching the fast-check API
// used by the ported OT and merge suites, avoiding an extra npm dependency.

interface Rng {
  next(): number;
  int(min: number, max: number): number;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, max: number) {
      return min + Math.floor(next() * (max - min + 1));
    },
  };
}

export interface Arbitrary<T> {
  generate(rng: Rng): T;
  map<U>(fn: (value: T) => U): Arbitrary<U>;
}

function make<T>(generate: (rng: Rng) => T): Arbitrary<T> {
  return {
    generate,
    map<U>(fn: (value: T) => U): Arbitrary<U> {
      return make((rng) => fn(generate(rng)));
    },
  };
}

export const fc = {
  constantFrom<T>(...values: T[]): Arbitrary<T> {
    return make((rng) => values[rng.int(0, values.length - 1)]!);
  },
  boolean(): Arbitrary<boolean> {
    return make((rng) => rng.next() < 0.5);
  },
  nat(max = 0x7fffffff): Arbitrary<number> {
    return make((rng) => rng.int(0, max));
  },
  array<T>(item: Arbitrary<T>, options: { maxLength?: number } = {}): Arbitrary<T[]> {
    const maxLength = options.maxLength ?? 10;
    return make((rng) => {
      const length = rng.int(0, maxLength);
      const out: T[] = [];
      for (let i = 0; i < length; i++) out.push(item.generate(rng));
      return out;
    });
  },
  string(options: { unit: Arbitrary<string>; maxLength?: number }): Arbitrary<string> {
    const maxLength = options.maxLength ?? 10;
    return make((rng) => {
      const length = rng.int(0, maxLength);
      let out = "";
      for (let i = 0; i < length; i++) out += options.unit.generate(rng);
      return out;
    });
  },
  tuple<T extends unknown[]>(...arbitraries: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T> {
    return make((rng) => arbitraries.map((arb) => arb.generate(rng)) as T);
  },
  property<T extends unknown[]>(
    ...args: [...{ [K in keyof T]: Arbitrary<T[K]> }, (...values: T) => void]
  ) {
    const predicate = args[args.length - 1] as (...values: T) => void;
    const arbitraries = args.slice(0, -1) as { [K in keyof T]: Arbitrary<unknown> };
    return {
      run(rng: Rng) {
        const values = arbitraries.map((arb) => arb.generate(rng)) as T;
        predicate(...values);
      },
    };
  },
  assert(prop: { run(rng: Rng): void }, options: { numRuns?: number; seed?: number } = {}) {
    const runs = options.numRuns ?? 100;
    const rng = mulberry32(options.seed ?? 0x50617069);
    for (let i = 0; i < runs; i++) prop.run(rng);
  },
};
