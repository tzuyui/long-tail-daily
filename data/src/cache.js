// 文件缓存。接口形状故意做小，测试可换成内存实现。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createMemoryCache({ ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  const store = new Map();

  return {
    kind: 'memory',
    keyFor: (url) => createHash('sha256').update(url).digest('hex'),
    read(key) {
      const row = store.get(key);
      if (!row) return null;
      if (now() - row.fetchedAt >= row.ttlMs) return null;
      return row;
    },
    readStale(key) {
      return store.get(key) || null;
    },
    write(key, data, { ttlMs: ttl = ttlMs } = {}) {
      const row = { data, fetchedAt: now(), ttlMs: ttl };
      store.set(key, row);
      return row;
    },
    clear() {
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}

export function createFileCache({ dir, ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  if (!dir) throw new Error('createFileCache 需要 dir');

  const fileFor = (key) => path.join(dir, key.slice(0, 2), `${key}.json`);

  return {
    kind: 'file',
    dir,
    keyFor: (url) => createHash('sha256').update(url).digest('hex'),
    read(key) {
      const row = this.readStale(key);
      if (!row) return null;
      if (now() - row.fetchedAt >= row.ttlMs) return null;
      return row;
    },
    readStale(key) {
      try {
        const row = JSON.parse(fs.readFileSync(fileFor(key), 'utf8'));
        if (!row || typeof row.fetchedAt !== 'number') return null;
        return row;
      } catch {
        // 缓存文件损坏/不存在都当作未命中，不影响主流程。
        return null;
      }
    },
    write(key, data, { ttlMs: ttl = ttlMs } = {}) {
      const row = { data, fetchedAt: now(), ttlMs: ttl };
      const target = fileFor(key);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(row));
      fs.renameSync(tmp, target);
      return row;
    },
    clear() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
