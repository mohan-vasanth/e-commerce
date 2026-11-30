import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS test_runs (
      id TEXT PRIMARY KEY, test_type TEXT NOT NULL, mode TEXT NOT NULL, users INTEGER NOT NULL,
      status TEXT NOT NULL, result TEXT, target_host TEXT NOT NULL,
      started_at TEXT NOT NULL, ended_at TEXT, duration_s REAL,
      successful INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, crashes INTEGER DEFAULT 0,
      avg_page_load_ms REAL, avg_login_ms REAL,
      config_json TEXT, report_json TEXT, report_html TEXT, error TEXT
    );`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS discoveries (
      id TEXT PRIMARY KEY, target_host TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, ended_at TEXT,
      options_json TEXT, report_json TEXT, error TEXT, approved_json TEXT, approved_at TEXT
    );`);
  db.exec(`CREATE TABLE IF NOT EXISTS run_artifacts (run_id TEXT PRIMARY KEY, sessions_json TEXT, recordings_json TEXT);`);
  try { db.exec('ALTER TABLE run_artifacts ADD COLUMN evidence_json TEXT'); } catch { /* column already exists */ }
  db.prepare("UPDATE discoveries SET status='failed', error='Server restarted during discovery', ended_at=? WHERE status IN ('running','starting')").run(new Date().toISOString());
  // Anything left "running" by a previous process can no longer be trusted.
  db.prepare("UPDATE test_runs SET status='failed', result='INCONCLUSIVE', error='Server restarted while test was running', ended_at=? WHERE status IN ('running','starting','stopping')").run(new Date().toISOString());
  return db;
}

export const runs = (db) => ({
  insert: (r) => db.prepare('INSERT INTO test_runs (id,test_type,mode,users,status,target_host,started_at,config_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(r.id, r.testType, r.mode, r.users, r.status, r.targetHost, r.startedAt, JSON.stringify(r.config)),
  finish: (id, f) => db.prepare(`UPDATE test_runs SET status=?, result=?, ended_at=?, duration_s=?, successful=?, failed=?, crashes=?,
      avg_page_load_ms=?, avg_login_ms=?, report_json=?, report_html=?, error=? WHERE id=?`)
    .run(f.status, f.result, f.endedAt, f.durationS, f.successful, f.failed, f.crashes, f.avgPageLoadMs, f.avgLoginMs, f.reportJson, f.reportHtml, f.error || null, id),
  setStatus: (id, status) => db.prepare('UPDATE test_runs SET status=? WHERE id=?').run(status, id),
  list: (limit = 50, offset = 0) => db.prepare(`SELECT id,test_type,mode,users,status,result,target_host,started_at,ended_at,duration_s,successful,failed,crashes,avg_page_load_ms,avg_login_ms
      FROM test_runs ORDER BY started_at DESC LIMIT ? OFFSET ?`).all(limit, offset),
  get: (id) => db.prepare('SELECT * FROM test_runs WHERE id=?').get(id),
});

export const discoveriesDb = (db) => ({
  insert: (d) => db.prepare('INSERT INTO discoveries (id,target_host,status,created_at,options_json) VALUES (?,?,?,?,?)').run(d.id, d.host, 'running', d.createdAt, JSON.stringify(d.options)),
  finish: (id, f) => db.prepare('UPDATE discoveries SET status=?, ended_at=?, report_json=?, error=? WHERE id=?').run(f.status, f.endedAt, f.reportJson, f.error || null, id),
  approve: (id, approved) => db.prepare('UPDATE discoveries SET approved_json=?, approved_at=? WHERE id=?').run(JSON.stringify(approved), new Date().toISOString(), id),
  get: (id) => db.prepare('SELECT * FROM discoveries WHERE id=?').get(id),
  list: () => db.prepare('SELECT id,target_host,status,created_at,ended_at,approved_at FROM discoveries ORDER BY created_at DESC LIMIT 50').all(),
});

export const artifactsDb = (db) => ({
  save: (runId, sessions, recordings, evidence) => db.prepare('INSERT OR REPLACE INTO run_artifacts (run_id,sessions_json,recordings_json,evidence_json) VALUES (?,?,?,?)').run(runId, JSON.stringify(sessions), JSON.stringify(recordings), JSON.stringify(evidence || null)),
  get: (runId) => { const r = db.prepare('SELECT sessions_json, recordings_json, evidence_json FROM run_artifacts WHERE run_id=?').get(runId); return r ? { sessions: JSON.parse(r.sessions_json), recordings: JSON.parse(r.recordings_json), evidence: r.evidence_json ? JSON.parse(r.evidence_json) : null } : null; },
});
