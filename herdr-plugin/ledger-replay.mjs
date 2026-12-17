// Generated from src/todo/replay.ts by node scripts/build-herdr-ledger.mjs. Do not edit.

// src/duty.ts
var GRAPHS = ["single-loop", "fan-out/fan-in", "orchestrator-worker"];
var isGraph = (v) => typeof v === "string" && GRAPHS.includes(v);

// src/todo/fields.ts
var record = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var opt = (v, ok) => v === void 0 || ok(v);
var string = (v) => typeof v === "string";
var nonempty = (v) => string(v) && v.length > 0;
var matches = (pattern) => (v) => string(v) && pattern.test(v);
var list = (ok) => (v) => Array.isArray(v) && v.every(ok);
var UID = /^t_[a-z2-7]{10}$/;
var moveId = matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
var moved = (v) => record(v) && moveId(v.moveId) && nonempty(v.from) && nonempty(v.to) && matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)(v.at) && string(v.status) && ["pending", "in_progress", "completed"].includes(v.status);
var verdict = (v) => record(v) && string(v.kind) && ["review", "visual", "acceptance", "other"].includes(v.kind) && nonempty(v.text);
var recorded = (v) => verdict(v) && nonempty(v.who) && (v.result === "pass" || v.result === "fail") && string(v.at) && opt(v.head, matches(/^[0-9a-f]{7,64}$/));
var check = (v) => record(v) && opt(v.setup, list(nonempty)) && opt(v.commands, list(nonempty)) && opt(v.verdicts, list(verdict)) && opt(v.new, list((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)) && opt(v.recorded, list(recorded)) && opt(v.reanchor, (r) => record(r) && list(string)(r.from) && string(r.at) && nonempty(r.why)) && opt(v.runner, matches(/^[a-z][a-z0-9-]*$/)) && opt(v.result, matches(/^metadata(\.[A-Za-z_][A-Za-z0-9_-]*)+$/));
var deltaFields = (t) => opt(t.uid, matches(UID)) && opt(t.graph, isGraph) && opt(t.check, check) && opt(t.origin, (v) => record(v) && nonempty(v.session) && opt(v.id, (n) => typeof n === "number" && Number.isInteger(n) && n >= 1)) && opt(t.moved, (v) => t.status === "deleted" && moved(v)) && opt(t.evidence, list((e) => record(e) && opt(e.ref, (ref) => string(ref) && [...ref].length <= 64 && !/\s/.test(ref))));

// src/todo/replay.ts
var TODO_V1 = "todo/v1";
var TODO_DELTA = "todo/delta-v1";
var MAX_DELTAS = 31;
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var STATUSES = /* @__PURE__ */ new Set(["pending", "in_progress", "completed", "deleted"]);
var id = (v) => Number.isInteger(v) && v >= 1;
var opt2 = (v, ok) => v === void 0 || ok(v);
var str = (v) => typeof v === "string";
var name = (v) => typeof v === "string" && v.length > 0;
var evidence = (e) => isObject(e) && typeof e.command === "string" && e.command.length > 0 && opt2(e.sha, str) && (e.result === "pass" || e.result === "fail") && typeof e.at === "string";
var task = (t) => isObject(t) && id(t.id) && typeof t.subject === "string" && STATUSES.has(t.status) && opt2(t.description, str) && opt2(t.activeForm, str) && opt2(t.owner, str) && opt2(t.metadata, isObject) && opt2(t.blockedBy, (b) => Array.isArray(b) && b.every(id)) && opt2(t.points, (p) => typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 10) && opt2(t.anchor, (a) => typeof a === "string" && a.length > 0) && opt2(t.evidence, (e) => Array.isArray(e) && e.every(evidence));
var isSnapshotV1 = (data) => isObject(data) && data.v === 1 && Array.isArray(data.tasks) && data.tasks.every(task) && id(data.nextId);
var v1Of = (entry) => isObject(entry) && entry.type === "custom" && entry.customType === TODO_V1 && isSnapshotV1(entry.data) ? entry.data : void 0;
function apply(previous, entry) {
  if (!name(previous.id) || !name(entry.id) || entry.id === previous.id || !isObject(entry.data)) return;
  const { base, changes, v, nextId, sessionId, receivedMoves, parent } = entry.data;
  if (base !== previous.id || v !== 1 || !id(nextId) || !name(sessionId) || !Array.isArray(changes)) return;
  if (!opt2(receivedMoves, (x) => Array.isArray(x) && x.every(moveId) && new Set(x).size === x.length) || !opt2(parent, (x) => isObject(x) && name(x.session) && name(x.item))) return;
  const changed = /* @__PURE__ */ new Map();
  for (const row of changes) {
    if (!task(row) || changed.has(row.id) || previous.depth > 0 && !deltaFields(row)) return;
    changed.set(row.id, row);
  }
  const before = previous.snapshot.tasks;
  if (!previous.depth && new Set(before.map((row) => row.id)).size !== before.length) return;
  const tasks = before.map((row) => {
    const replacement = changed.get(row.id);
    if (!replacement) return row;
    changed.delete(row.id);
    return replacement;
  });
  for (const row of changed.values()) tasks.push(row);
  if (tasks.some((row) => row.id >= nextId || !previous.depth && !deltaFields(row))) return;
  const snapshot = { v, nextId, sessionId, tasks, ...parent !== void 0 && { parent }, ...receivedMoves !== void 0 && { receivedMoves } };
  return { id: entry.id, depth: previous.depth + 1, snapshot };
}
var LedgerTail = class {
  checkpoint;
  pending = [];
  collect(entry) {
    if (!isObject(entry) || entry.type !== "custom") return false;
    if (entry.customType === TODO_DELTA) this.pending.push(entry);
    else {
      const snapshot = v1Of(entry);
      if (snapshot) this.checkpoint = { snapshot, depth: 0, id: name(entry.id) ? entry.id : void 0 };
    }
    return !!this.checkpoint;
  }
  finish(prefix, visit) {
    let state = this.checkpoint ?? prefix;
    if (!state) return;
    visit?.(state.snapshot);
    for (let i = this.pending.length - 1; i >= 0 && state.depth < MAX_DELTAS; i--) {
      const next = apply(state, this.pending[i]);
      if (next) {
        state = next;
        visit?.(next.snapshot);
      }
    }
    return state;
  }
};
function read(entries, from = 0, prefix) {
  const tail = new LedgerTail();
  for (let i = entries.length - 1; i >= from; i--) if (tail.collect(entries[i])) break;
  return tail.finish(prefix);
}
var ledgerOfBranch = (entries) => read(entries)?.snapshot;
function ledgerScan() {
  let length = 0, leaf, state;
  return (entries) => {
    const grew = length > 0 && entries.length >= length && entries[length - 1] === leaf;
    state = grew ? read(entries, length, state) : read(entries);
    [length, leaf] = [entries.length, entries.at(-1)];
    return state?.snapshot;
  };
}
export {
  LedgerTail,
  TODO_DELTA,
  TODO_V1,
  isSnapshotV1,
  ledgerOfBranch,
  ledgerScan,
  v1Of
};
