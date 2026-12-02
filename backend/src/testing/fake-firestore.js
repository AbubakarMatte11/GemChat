'use strict';

/**
 * In-memory implementation of the small subset of the Firestore Admin API that the repository
 * uses. Used by the unit/integration tests and the mock server so that the REAL repository code
 * is exercised without credentials or network.
 *
 * Supported: collection(), doc(), doc.get/set({merge})/create, collection.add, query
 * where(==, <, <=, >, >=, array-contains) / orderBy / limit / get, batch() with set/create,
 * runTransaction() with document get + set/create (optimistic concurrency: a transaction whose
 * read documents changed before commit is retried, like Firestore's contention handling),
 * FieldValue.increment and Timestamp.
 */

const crypto = require('node:crypto');

class Timestamp {
  /**
   * @param {number} seconds
   * @param {number} nanoseconds
   */
  constructor(seconds, nanoseconds) {
    this.seconds = seconds;
    this.nanoseconds = nanoseconds;
    Object.freeze(this);
  }
  /** @param {number} ms */
  static fromMillis(ms) {
    const seconds = Math.floor(ms / 1000);
    return new Timestamp(seconds, Math.round((ms - seconds * 1000) * 1e6));
  }
  /** @param {Date} date */
  static fromDate(date) {
    return Timestamp.fromMillis(date.getTime());
  }
  static now() {
    return Timestamp.fromMillis(Date.now());
  }
  toMillis() {
    return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6);
  }
  toDate() {
    return new Date(this.toMillis());
  }
  /** @param {Timestamp} other */
  isEqual(other) {
    return (
      other instanceof Timestamp &&
      other.seconds === this.seconds &&
      other.nanoseconds === this.nanoseconds
    );
  }
  valueOf() {
    return this.toMillis();
  }
}

class IncrementSentinel {
  /** @param {number} by */
  constructor(by) {
    this.by = by;
  }
}

const FieldValue = Object.freeze({
  /** @param {number} by */
  increment: (by) => new IncrementSentinel(by),
});

class FakeFirestoreError extends Error {
  /**
   * @param {number} code gRPC status code like the real client (5 NOT_FOUND, 6 ALREADY_EXISTS)
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
}

/** Deep clone of stored data; Timestamps (immutable) are kept as is. */
function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value instanceof Date) return Timestamp.fromDate(value); // Firestore stores Dates as Timestamps
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    return out;
  }
  return value;
}

function assertStorable(value, where) {
  if (value === undefined) {
    throw new Error(`Cannot use "undefined" as a Firestore value (found in field "${where}")`);
  }
  if (Array.isArray(value)) value.forEach((v, i) => assertStorable(v, `${where}.${i}`));
  else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) assertStorable(v, where ? `${where}.${k}` : k);
  }
}

/** Resolves increment sentinels against the existing value. */
function resolve(value, existing) {
  if (value instanceof IncrementSentinel) {
    return (typeof existing === 'number' ? existing : 0) + value.by;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolve(v, undefined);
    return out;
  }
  return clone(value);
}

/** Deep merge used by set(..., { merge: true }): maps merge, everything else replaces. */
function mergeInto(target, patch) {
  const out = isPlainObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v)) out[k] = mergeInto(out[k], v);
    else out[k] = resolve(v, out[k]);
  }
  return out;
}

function getField(data, fieldPath) {
  let cur = data;
  for (const part of fieldPath.split('.')) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function comparable(v) {
  if (v instanceof Timestamp) return v.toMillis();
  return v;
}

function compare(a, b) {
  const x = comparable(a);
  const y = comparable(b);
  if (x === y) return 0;
  if (x === undefined) return -1;
  if (y === undefined) return 1;
  return x < y ? -1 : 1;
}

function sameKind(a, b) {
  return a instanceof Timestamp === b instanceof Timestamp && typeof a === typeof b;
}

function matches(data, { field, op, value }) {
  const actual = getField(data, field);
  switch (op) {
    case '==':
      return actual !== undefined && sameKind(actual, value) && compare(actual, value) === 0;
    case '<':
      return actual !== undefined && sameKind(actual, value) && compare(actual, value) < 0;
    case '<=':
      return actual !== undefined && sameKind(actual, value) && compare(actual, value) <= 0;
    case '>':
      return actual !== undefined && sameKind(actual, value) && compare(actual, value) > 0;
    case '>=':
      return actual !== undefined && sameKind(actual, value) && compare(actual, value) >= 0;
    case 'array-contains':
      return Array.isArray(actual) && actual.includes(value);
    default:
      throw new Error(`Fake Firestore does not support where operator "${op}"`);
  }
}

class DocumentSnapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this._data = data;
    this.exists = data !== undefined;
  }
  data() {
    return this._data === undefined ? undefined : clone(this._data);
  }
  get(fieldPath) {
    return this._data === undefined ? undefined : clone(getField(this._data, fieldPath));
  }
}

class QuerySnapshot {
  constructor(docs) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
  forEach(fn) {
    this.docs.forEach(fn);
  }
}

class DocumentReference {
  constructor(store, path) {
    this._store = store;
    this.path = path;
    this.id = path.split('/').pop();
  }
  collection(name) {
    return new CollectionReference(this._store, `${this.path}/${name}`);
  }
  async get() {
    return new DocumentSnapshot(this, this._store.read(this.path));
  }
  async set(data, options) {
    this._store.write([{ kind: 'set', ref: this, data, options }]);
  }
  async create(data) {
    this._store.write([{ kind: 'create', ref: this, data }]);
  }
}

class Query {
  constructor(store, collectionPath, filters = [], order = [], max = null) {
    this._store = store;
    this._collectionPath = collectionPath;
    this._filters = filters;
    this._order = order;
    this._limit = max;
  }
  where(field, op, value) {
    if (value === undefined) throw new Error('Fake Firestore: where() value must not be undefined');
    return new Query(
      this._store,
      this._collectionPath,
      [...this._filters, { field, op, value }],
      this._order,
      this._limit,
    );
  }
  orderBy(field, direction = 'asc') {
    if (direction !== 'asc' && direction !== 'desc') throw new Error('bad orderBy direction');
    return new Query(
      this._store,
      this._collectionPath,
      this._filters,
      [...this._order, { field, direction }],
      this._limit,
    );
  }
  limit(n) {
    if (!Number.isInteger(n) || n < 0) throw new Error('limit must be a non-negative integer');
    return new Query(this._store, this._collectionPath, this._filters, this._order, n);
  }
  async get() {
    let rows = this._store.list(this._collectionPath);
    rows = rows.filter(({ data }) => this._filters.every((f) => matches(data, f)));
    // Like Firestore, orderBy excludes documents that do not have the field.
    rows = rows.filter(({ data }) =>
      this._order.every((o) => getField(data, o.field) !== undefined),
    );
    rows.sort((a, b) => {
      for (const { field, direction } of this._order) {
        const c = compare(getField(a.data, field), getField(b.data, field));
        if (c !== 0) return direction === 'desc' ? -c : c;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    if (this._limit !== null) rows = rows.slice(0, this._limit);
    return new QuerySnapshot(
      rows.map(
        ({ path, data }) => new DocumentSnapshot(new DocumentReference(this._store, path), data),
      ),
    );
  }
}

class CollectionReference extends Query {
  constructor(store, path) {
    super(store, path);
    this.path = path;
    this.id = path.split('/').pop();
  }
  doc(id) {
    const docId = id ?? autoId();
    if (typeof docId !== 'string' || docId === '' || docId.includes('/')) {
      throw new Error(`Invalid document id "${docId}"`);
    }
    return new DocumentReference(this._store, `${this.path}/${docId}`);
  }
  async add(data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

class WriteBatch {
  constructor(store) {
    this._store = store;
    this._ops = [];
    this._committed = false;
  }
  set(ref, data, options) {
    this._ops.push({ kind: 'set', ref, data, options });
    return this;
  }
  create(ref, data) {
    this._ops.push({ kind: 'create', ref, data });
    return this;
  }
  async commit() {
    if (this._committed) throw new Error('Batch already committed');
    this._committed = true;
    this._store.write(this._ops);
  }
}

class Transaction {
  constructor(store) {
    this._store = store;
    /** @type {Map<string, number>} path -> version seen */
    this._reads = new Map();
    this._ops = [];
  }
  async get(ref) {
    if (!(ref instanceof DocumentReference)) {
      throw new Error('Fake Firestore transactions only support document reads');
    }
    if (this._ops.length > 0) {
      throw new Error('Firestore transactions require all reads to be executed before all writes.');
    }
    this._reads.set(ref.path, this._store.version(ref.path));
    return new DocumentSnapshot(ref, this._store.read(ref.path));
  }
  set(ref, data, options) {
    this._ops.push({ kind: 'set', ref, data, options });
    return this;
  }
  create(ref, data) {
    this._ops.push({ kind: 'create', ref, data });
    return this;
  }
}

function autoId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = '';
  for (const b of bytes) id += chars[b % chars.length];
  return id;
}

class Store {
  constructor() {
    /** @type {Map<string, object>} */
    this.docs = new Map();
    /** @type {Map<string, number>} */
    this.versions = new Map();
    this.writeCount = 0;
    this.transactionRetries = 0;
  }
  version(path) {
    return this.versions.get(path) ?? 0;
  }
  read(path) {
    return this.docs.get(path);
  }
  list(collectionPath) {
    const depth = collectionPath.split('/').length + 1;
    const rows = [];
    for (const [path, data] of this.docs) {
      if (path.startsWith(`${collectionPath}/`) && path.split('/').length === depth) {
        rows.push({ path, id: path.split('/').pop(), data });
      }
    }
    return rows;
  }
  /** Applies operations atomically: validates all first, then writes. */
  write(ops) {
    const next = new Map();
    const current = (path) => (next.has(path) ? next.get(path) : this.docs.get(path));
    for (const { kind, ref, data, options } of ops) {
      if (!isPlainObject(data)) throw new Error('Document data must be a plain object');
      assertStorable(data, '');
      const existing = current(ref.path);
      if (kind === 'create') {
        if (existing !== undefined) {
          throw new FakeFirestoreError(6, `ALREADY_EXISTS: Document already exists: ${ref.path}`);
        }
        next.set(ref.path, mergeInto({}, data));
      } else if (options && options.merge) {
        next.set(ref.path, mergeInto(existing, data));
      } else {
        next.set(ref.path, mergeInto({}, data));
      }
    }
    for (const [path, data] of next) {
      this.docs.set(path, data);
      this.versions.set(path, this.version(path) + 1);
    }
    this.writeCount += ops.length;
  }
}

/** Creates a fresh in-memory database. */
function createFakeFirestore() {
  let store = new Store();
  return {
    collection(name) {
      return new CollectionReference(store, name);
    },
    doc(path) {
      return new DocumentReference(store, path);
    },
    batch() {
      return new WriteBatch(store);
    },
    /**
     * @template T
     * @param {(tx: Transaction) => Promise<T>} fn
     * @param {{ maxAttempts?: number }} [options]
     * @returns {Promise<T>}
     */
    async runTransaction(fn, { maxAttempts = 5 } = {}) {
      const target = store;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const tx = new Transaction(target);
        const result = await fn(tx);
        const stale = [...tx._reads].some(([path, v]) => target.version(path) !== v);
        if (stale) {
          target.transactionRetries += 1;
          continue;
        }
        target.write(tx._ops); // synchronous: check + write are atomic
        return result;
      }
      throw new FakeFirestoreError(10, 'ABORTED: Too much contention on these documents.');
    },
    /** Test helper: how many transaction attempts were retried because of contention. */
    get transactionRetries() {
      return store.transactionRetries;
    },
    /** Test helper: drop all data. */
    reset() {
      store = new Store();
    },
    /** Test helper: number of documents (optionally under a path prefix). */
    count(prefix = '') {
      return [...store.docs.keys()].filter((p) => p.startsWith(prefix)).length;
    },
    /** Test helper: raw stored data of a document, or undefined. */
    dump(path) {
      const data = store.read(path);
      return data === undefined ? undefined : clone(data);
    },
  };
}

module.exports = { createFakeFirestore, FieldValue, Timestamp, FakeFirestoreError };
