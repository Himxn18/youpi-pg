import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);

export const cleanRow = (row) => {
  if (!row || typeof row !== 'object' || !Object.hasOwn(row, '_metadata')) return row;
  const { _metadata, ...rest } = row;
  return rest;
};

export const normalizeTursoUrl = (raw) => {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/^https?:\/\//i, 'libsql://');
};

function wrapLibsql(rawDb, syncUrl) {
  const wrapStmt = (stmt) => ({
    run: (...params) => stmt.run(params),
    get: (...params) => cleanRow(stmt.get(params)),
    all: (...params) => stmt.all(params).map(cleanRow),
  });
  return {
    isTurso: Boolean(syncUrl),
    exec: (sql) => rawDb.exec(sql),
    prepare: (sql) => wrapStmt(rawDb.prepare(sql)),
    sync: () => (typeof rawDb.sync === 'function' ? rawDb.sync() : undefined),
    close: () => rawDb.close(),
  };
}

export function openDatabase({ file = './data/ez.db', syncUrl = '', authToken = '', forceLibsql = false } = {}) {
  const normalizedSyncUrl = file === ':memory:' ? '' : normalizeTursoUrl(syncUrl);
  const useLibsql = forceLibsql || Boolean(normalizedSyncUrl);

  if (!useLibsql) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try { db.exec('PRAGMA journal_mode=WAL;'); } catch {}
    db.exec('PRAGMA foreign_keys=ON;');
    return {
      isTurso: false,
      exec: (sql) => db.exec(sql),
      prepare: (sql) => db.prepare(sql),
      sync: () => {},
      close: () => db.close(),
    };
  }

  const LibSQL = require('libsql');
  const localPath = file === ':memory:'
    ? ':memory:'
    : normalizedSyncUrl
      ? path.join(os.tmpdir(), `ez-turso-${path.basename(file)}`)
      : file;

  if (localPath !== ':memory:') fs.mkdirSync(path.dirname(localPath), { recursive: true });

  const opts = normalizedSyncUrl
    ? { syncUrl: normalizedSyncUrl, authToken: String(authToken || '').trim(), readYourWrites: true, syncPeriod: 30 }
    : undefined;

  const rawDb = new LibSQL(localPath, opts);
  if (normalizedSyncUrl) {
    rawDb.sync();
  } else {
    try { rawDb.exec('PRAGMA journal_mode=WAL;'); } catch {}
  }
  try { rawDb.exec('PRAGMA foreign_keys=ON;'); } catch {}
  return wrapLibsql(rawDb, normalizedSyncUrl);
}
