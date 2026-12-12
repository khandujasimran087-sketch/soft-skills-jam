'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',            -- live | ended
      host_hash TEXT NOT NULL,
      cohost_hash TEXT,
      cohost_name TEXT,
      cohost_can_advance INTEGER NOT NULL DEFAULT 0,
      current_activity TEXT NOT NULL DEFAULT 'lobby',  -- lobby | icebreaker | story | challenge | final | wrapup
      groups_confirmed INTEGER NOT NULL DEFAULT 0,
      timer_state TEXT NOT NULL DEFAULT 'idle',        -- idle | running | paused | ended
      timer_duration_ms INTEGER NOT NULL DEFAULT 60000,
      timer_remaining_ms INTEGER NOT NULL DEFAULT 60000, -- remaining at timer_started_at (running) or now (idle/paused)
      timer_started_at INTEGER,                        -- server epoch ms when the current running segment began
      flash TEXT,                                      -- JSON {id,text,sub,kind,at}
      judging TEXT NOT NULL,                           -- JSON {criteria[], max}
      show_winners INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS participants (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      availability TEXT NOT NULL DEFAULT 'present',   -- present | absent | unavailable
      grp TEXT,                                        -- A | B | null (nominator group)
      joined_during TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      UNIQUE (session_id, name_key)
    );

    CREATE TABLE IF NOT EXISTS activities (
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',          -- pending | active | done
      nominations_open INTEGER NOT NULL DEFAULT 0,
      config TEXT NOT NULL,
      started_at INTEGER,
      ended_at INTEGER,
      PRIMARY KEY (session_id, key)
    );

    CREATE TABLE IF NOT EXISTS volunteers (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      activity TEXT NOT NULL,
      participant_id INTEGER NOT NULL REFERENCES participants(id),
      status TEXT NOT NULL DEFAULT 'pending',          -- pending | accepted | declined | withdrawn
      created_at INTEGER NOT NULL,
      UNIQUE (session_id, activity, participant_id)
    );

    CREATE TABLE IF NOT EXISTS nominations (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      activity TEXT NOT NULL,
      nominator_id INTEGER REFERENCES participants(id),
      nominee_id INTEGER NOT NULL REFERENCES participants(id),
      status TEXT NOT NULL DEFAULT 'pending',          -- pending | approved | rejected | withdrawn | expired
      reason TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by TEXT
    );
    -- A nominee can have only one live nomination per activity, even under concurrent requests.
    CREATE UNIQUE INDEX IF NOT EXISTS nominations_live_nominee
      ON nominations(session_id, activity, nominee_id) WHERE status IN ('pending', 'approved');

    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      activity TEXT NOT NULL,
      participant_id INTEGER NOT NULL REFERENCES participants(id),
      position REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',           -- queued | current | done | skipped | removed
      source TEXT NOT NULL,                            -- volunteer | assigned | random | nomination | manual | final
      prompt TEXT,
      prompt_index INTEGER,
      topic_id INTEGER,
      override INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      completed_by TEXT
    );
    -- One live/finished turn per participant per activity; one current speaker per session.
    CREATE UNIQUE INDEX IF NOT EXISTS turns_live_participant
      ON turns(session_id, activity, participant_id) WHERE status IN ('queued', 'current', 'done');
    CREATE UNIQUE INDEX IF NOT EXISTS turns_one_current
      ON turns(session_id) WHERE status = 'current';

    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      category TEXT NOT NULL,
      text TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      used_count INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS scores (
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      participant_id INTEGER NOT NULL REFERENCES participants(id),
      scores TEXT NOT NULL,
      notes TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, participant_id)
    );

    CREATE TABLE IF NOT EXISTS winners (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      participant_id INTEGER NOT NULL REFERENCES participants(id),
      note TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (session_id, participant_id)
    );

    -- Winners per activity: the host submits, the co-host presents.
    CREATE TABLE IF NOT EXISTS activity_winners (
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      activity TEXT NOT NULL,
      entries TEXT NOT NULL,          -- JSON [{ participantId|null, name }]
      submitted_at INTEGER NOT NULL,
      submitted_by TEXT NOT NULL,
      presented_at INTEGER,           -- NULL until the co-host presents them
      PRIMARY KEY (session_id, activity)
    );

    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY,
      session_id INTEGER NOT NULL REFERENCES sessions(id),
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_session ON audit(session_id, id);
  `);
  // Additive migrations for databases created by older versions.
  const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
  if (!cols.has('timer_phase')) db.exec("ALTER TABLE sessions ADD COLUMN timer_phase TEXT NOT NULL DEFAULT 'speak'"); // prep | speak
  const pcols = new Set(db.prepare('PRAGMA table_info(participants)').all().map((c) => c.name));
  if (!pcols.has('listening')) db.exec('ALTER TABLE participants ADD COLUMN listening INTEGER NOT NULL DEFAULT 0'); // asked not to be picked to speak today
  const tcols = new Set(db.prepare('PRAGMA table_info(turns)').all().map((c) => c.name));
  if (!tcols.has('answer_mode')) db.exec("ALTER TABLE turns ADD COLUMN answer_mode TEXT NOT NULL DEFAULT 'spoke'"); // spoke | chat
  if (!cols.has('speaker_ready')) db.exec('ALTER TABLE sessions ADD COLUMN speaker_ready INTEGER NOT NULL DEFAULT 0'); // current speaker tapped "I'm ready"
  // Winners flow: which ended activity is in its intermission / winners step, and since when.
  if (!cols.has('winners_act')) db.exec('ALTER TABLE sessions ADD COLUMN winners_act TEXT');
  if (!cols.has('winners_started_at')) db.exec('ALTER TABLE sessions ADD COLUMN winners_started_at INTEGER');
  return db;
}

// Run fn inside an IMMEDIATE transaction; roll back on any throw.
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = { openDb, tx };
