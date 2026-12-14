// A node occupies one heap or one wait slot. Only an active group's head
// competes with ordinary items, in the same order as Ready.
function head(node) {
  return node.members?.nodes[0] ?? node;
}

class Heap {
  nodes = [];

  constructor(counters) {
    this.c = counters;
  }

  before(left, right) {
    this.c.heapComparisons++;
    const a = head(left), b = head(right);
    return a.priority > b.priority || (a.priority === b.priority && a.order < b.order);
  }

  put(i, node) {
    this.c.heapWrites++;
    this.nodes[i] = node;
    node.at = i;
  }

  place(i, node) {
    this.c.heapPlaces++;
    const a = this.nodes;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!this.before(node, a[parent])) break;
      this.put(i, a[parent]);
      i = parent;
    }
    while (2 * i + 1 < a.length) {
      let child = 2 * i + 1;
      if (a[child + 1] && this.before(a[child + 1], a[child])) child++;
      if (!this.before(a[child], node)) break;
      this.put(i, a[child]);
      i = child;
    }
    this.put(i, node);
  }

  add(node) {
    this.c.heapAdds++;
    this.place(this.nodes.length, node);
  }

  remove(node) {
    this.c.heapRemoves++;
    const i = node.at;
    const last = this.nodes.pop();
    node.at = -1;
    if (i < this.nodes.length) this.place(i, last);
  }
}

// A quota failure is evidence only for this amount, not the entire pool.
function tier(task, kind, key) {
  return kind === "quota" ? task.uses[key] : 0;
}

function predicate(task, kind, key) {
  return `${kind}:${tier(task, kind, key)}:${key}`;
}

export class Admission {
  #mode;
  #c;
  #active;
  #items = new Map();
  #waiting = { condition: new Map(), mutex: new Map(), quota: new Map() };
  #dirty = new Set();
  #slots = 0;
  #groups = 0;
  #members = 0;
  #predicates = 0;

  constructor(mode, counters) {
    if (!["lazy", "shared", "guard", "head"].includes(mode)) throw new TypeError(`Unknown admission mode: ${mode}`);
    this.#mode = mode;
    // indexWrites counts persistent Map/Set mutations, including predicateWrites.
    // Heap array writes and their embedded position updates count as one heapWrite.
    this.#c = Object.assign(counters, {
      adds: 0, removes: 0, heapAdds: 0, heapRemoves: 0, heapPlaces: 0,
      heapComparisons: 0, heapWrites: 0, headRepairs: 0, indexWrites: 0,
      notifies: 0, dirtyMarks: 0, coalesced: 0, drains: 0, wakes: 0, groupWakes: 0,
      guardChecks: 0, guardSkips: 0, headHints: 0, headHits: 0, hintWrites: 0,
      rechecks: 0, blocks: 0, groupChecks: 0, groupBlocks: 0, splits: 0,
      groupBuilds: 0, groupDrops: 0, joins: 0, leaves: 0, declarationVisits: 0, predicateWrites: 0,
    });
    this.#active = new Heap(counters);
  }

  add(entry) {
    const { task, order } = entry;
    if (this.#items.has(task.id)) throw new Error(`Duplicate admission: ${task.id}`);
    const item = { entry, task, priority: task.priority, order };
    this.#items.set(task.id, item);
    this.#c.adds++;
    this.#c.indexWrites++;
    this.#active.add(item);
  }

  remove(id) {
    const item = this.#items.get(id);
    if (!item) return;
    const bucket = (item.group ?? item).bucket;
    if (bucket?.leader === item) {
      bucket.leader = null;
      this.#c.hintWrites++;
    }
    this.#items.delete(id);
    this.#c.removes++;
    this.#c.indexWrites++;
    if (item.group) this.#leave(item);
    else this.#withdraw(item);
  }

  notify(kind, key) {
    this.#c.notifies++;
    const bucket = this.#waiting[kind].get(key);
    if (!bucket) return;
    if (this.#dirty.has(bucket)) {
      this.#c.coalesced++;
      return;
    }
    this.#dirty.add(bucket);
    this.#c.dirtyMarks++;
    this.#c.indexWrites++;
  }

  #withdraw(node) {
    const bucket = node.bucket;
    if (!bucket) return this.#active.remove(node);
    bucket.units.delete(node.slot);
    node.bucket = node.slot = null;
    this.#slots--;
    this.#c.indexWrites++;
    if (!bucket.units.size) {
      this.#waiting[bucket.kind].delete(bucket.key);
      this.#c.indexWrites++;
      if (this.#dirty.delete(bucket)) this.#c.indexWrites++;
    }
  }

  #wake(available) {
    for (const bucket of this.#dirty) {
      if (bucket.minimum !== undefined && available) {
        this.#c.guardChecks++;
        if (available(bucket.key) < bucket.minimum) {
          this.#dirty.delete(bucket);
          this.#c.indexWrites++;
          this.#c.guardSkips++;
          continue;
        }
      }
      this.#c.drains++;
      for (const node of bucket.units.values()) {
        this.#withdraw(node);
        this.#active.add(node);
        node.awake = true;
        this.#c.wakes++;
        if (node.members) this.#c.groupWakes++;
      }
    }
  }

  // Count each predicate at most once per member. A unanimous second
  // blocker can move the group without inspecting its other members.
  #count(group, task, delta) {
    const keys = new Set();
    for (const key of task.requires) keys.add(predicate(task, "condition", key));
    for (const key of task.mutex) keys.add(predicate(task, "mutex", key));
    const pools = Object.keys(task.uses);
    for (const key of pools) keys.add(predicate(task, "quota", key));
    this.#c.declarationVisits += task.requires.length + task.mutex.length + pools.length;
    const counts = group.counts;
    const before = counts.size;
    for (const key of keys) {
      const count = (counts.get(key) ?? 0) + delta;
      if (count) counts.set(key, count);
      else counts.delete(key);
    }
    this.#predicates += counts.size - before;
    this.#c.predicateWrites += keys.size;
    this.#c.indexWrites += keys.size;
  }

  #join(group, item) {
    this.#c.joins++;
    this.#members++;
    item.group = group;
    group.members.add(item);
    this.#count(group, item.task, 1);
  }

  #leave(item) {
    const group = item.group;
    const wasHead = item.at === 0;
    item.group = null;
    this.#c.leaves++;
    this.#members--;
    this.#count(group, item.task, -1);
    group.members.remove(item);
    if (!group.members.nodes.length) {
      this.#withdraw(group);
      this.#groups--;
      this.#c.groupDrops++;
    } else if (wasHead && !group.bucket) {
      this.#c.headRepairs++;
      this.#active.place(group.at, group);
    }
  }

  #park(node, { kind, key }) {
    const index = this.#waiting[kind];
    let bucket = index.get(key);
    if (!bucket) {
      bucket = { kind, key, units: new Map() };
      index.set(key, bucket);
      this.#c.indexWrites++;
    }
    let slot = this.#mode === "lazy" ? node : tier(head(node).task, kind, key);
    if ((this.#mode === "guard" || this.#mode === "head") && kind === "quota") {
      // Removing the minimum can only leave a weaker, still safe lower bound.
      bucket.minimum = Math.min(bucket.minimum ?? Infinity, slot);
      // null means the previous leader left; no replacement is proven.
      if (this.#mode === "head" && (!bucket.units.size ||
          (bucket.leader && this.#active.before(node, bucket.leader)))) {
        bucket.leader = head(node);
        this.#c.hintWrites++;
      }
    }
    const other = bucket.units.get(slot);
    if (other?.members && node.members) {
      // Never copy an existing heap into another one just to share a wake.
      slot = node;
    } else if (other?.members) {
      this.#join(other, node);
      return;
    } else if (other) {
      other.bucket = other.slot = null;
      if (!node.members) {
        const group = { members: new Heap(this.#c), counts: new Map() };
        this.#groups++;
        this.#c.groupBuilds++;
        this.#join(group, node);
        node = group;
      }
      this.#join(node, other);
    }
    if (!other || slot === node) this.#slots++;
    node.bucket = bucket;
    node.slot = slot;
    bucket.units.set(slot, node);
    this.#c.indexWrites++;
  }

  first(probe, available) {
    if (this.#mode === "head" && this.#dirty.size === 1) {
      const bucket = this.#dirty.values().next().value;
      const { leader } = bucket;
      const best = this.#active.nodes[0];
      // A successful read leaves the bucket dirty, including after a preview.
      if (leader && (!best || this.#active.before(leader, best))) {
        this.#c.headHints++;
        if (probe(leader.entry) === null) {
          this.#c.headHits++;
          return leader.entry;
        }
      }
    }
    this.#wake(available);
    while (this.#active.nodes.length) {
      const node = this.#active.nodes[0];
      const item = head(node);
      if (node.awake) {
        node.awake = false;
        this.#c.rechecks++;
      }
      const reason = probe(item.entry);
      if (reason === null) return item.entry;
      this.#c.blocks++;
      if (node.members) {
        this.#c.groupChecks++;
        const key = predicate(item.task, reason.kind, reason.key);
        if (node.counts.get(key) !== node.members.nodes.length) {
          this.#c.splits++;
          this.#leave(item);
          this.#park(item, reason);
          continue;
        }
        this.#c.groupBlocks++;
      }
      this.#active.remove(node);
      this.#park(node, reason);
    }
    return undefined;
  }

  *entries() {
    for (const item of this.#items.values()) yield item.entry;
  }

  // Logical entries, not bytes. active + waiters = items - members + groups.
  size() {
    const { condition, mutex, quota } = this.#waiting;
    return {
      items: this.#items.size, active: this.#active.nodes.length,
      buckets: condition.size + mutex.size + quota.size, dirty: this.#dirty.size,
      waiters: this.#slots, groups: this.#groups, members: this.#members, predicates: this.#predicates,
    };
  }
}
