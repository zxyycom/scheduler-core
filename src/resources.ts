import { integer, name, readUses, record } from "./model.ts";

type Amounts = Record<string, number>;

function add(amounts: Map<string, number>, key: string, amount: number) {
  const total = (amounts.get(key) ?? 0) + amount;
  // All factors are positive: an unsafe product cannot be cancelled by another path.
  if (!Number.isSafeInteger(total)) throw new RangeError(`Resource usage overflow: ${key}`);
  amounts.set(key, total);
}

function include(result: Map<string, number>, unit: Map<string, number>, scale: number) {
  for (const [pool, n] of unit) add(result, pool, n * scale);
}

/** Compile one fixed revision. Mapping applies once, to demand keys only, never to edges. */
export function compileResources(
  limits: Amounts, resources: Record<string, Amounts> = {}, mapping: Record<string, string> = {},
): (uses: Amounts) => Amounts {
  const pools = new Set<string>();
  for (const [key, limit] of Object.entries(record(limits, "limits"))) {
    pools.add(name(key, "limits key"));
    integer(limit, `limits.${key}`);
  }
  const graph = new Map<string, [string, number][]>();
  for (const [key, value] of Object.entries(record(resources, "resources"))) {
    const parts = Object.entries(readUses(value, `resources.${key}`));
    if (!parts.length && !pools.has(key)) throw new RangeError(`Empty resource alias: ${key}`);
    graph.set(name(key, "resources key"), parts);
  }

  function known(key: string) {
    if (!pools.has(key) && !graph.has(key)) throw new RangeError(`Unknown resource: ${key}`);
    return key;
  }

  const targets = new Map<string, string>();
  for (const [key, value] of Object.entries(record(mapping, "mapping"))) {
    targets.set(name(key, "mapping key"), known(name(value, `mapping.${key}`)));
  }

  const units = new Map<string, Map<string, number>>();
  function postorder(roots: Iterable<string>) {
    const done = new Set<string>();
    const visiting = new Set<string>();
    for (const root of roots) {
      const stack = [{ key: root, exit: false }];
      while (stack.length) {
        const { key, exit } = stack.pop()!;
        if (exit) {
          visiting.delete(key);
          done.add(key);
          continue;
        }
        if (done.has(key)) continue;
        if (visiting.has(key)) throw new RangeError(`Resource cycle through ${key}`);
        visiting.add(key);
        stack.push({ key, exit: true });
        if (units.has(key)) continue;
        for (const [part] of graph.get(key) ?? []) stack.push({ key: known(part), exit: false });
      }
    }
    return done;
  }
  postorder(graph.keys()); // Reject cycles and dangling edges even outside the first demand.

  // All incoming paths meet before a node propagates its total once.
  function expand(amounts: Map<string, number>, result: Map<string, number>) {
    for (const key of [...postorder(amounts.keys())].reverse()) {
      const scale = amounts.get(key)!;
      const ready = units.get(key);
      if (ready) include(result, ready, scale);
      else {
        if (pools.has(key)) add(result, key, scale);
        for (const [part, n] of graph.get(key) ?? []) add(amounts, part, n * scale);
      }
    }
  }

  return uses => {
    const result = new Map<string, number>();
    const pending = new Map<string, number>();
    for (const [key, amount] of Object.entries(readUses(uses, "uses"))) {
      const root = targets.get(key) ?? known(key);
      // Multiple logical names can share even a large, already cached vector.
      add(graph.has(root) ? pending : result, root, amount);
    }
    let prepared = false;
    for (const [root, amount] of pending) {
      // Materialize at most one new unit vector per call. Expand all other cold
      // roots together rather than walking a long common suffix for each one.
      let unit = units.get(root);
      if (!unit && !prepared) {
        unit = new Map();
        expand(new Map([[root, 1]]), unit);
        units.set(root, unit);
        prepared = true;
      }
      if (unit) {
        include(result, unit, amount);
        pending.delete(root);
      }
    }
    if (pending.size) expand(pending, result);
    // The host can iterate pools for diagnostics or serialize them. Cache warmth
    // must not change that order.
    if (graph.size && result.size > 1) {
      return Object.fromEntries([...result.keys()].sort().map(key => [key, result.get(key)!]));
    }
    return Object.fromEntries(result);
  };
}
