/*
 * Developer mode: live robot telemetry and bench tests from the web panel.
 *
 * The ESP32 calls POST /robot/sync every ~2 s. That single request:
 *   - uploads the STM32/ESP32 messages buffered since the last sync,
 *   - keeps the robot marked online,
 *   - returns the next command (START/STOP from the database first, then any
 *     bench test queued from the web) and whether a developer is watching.
 * The ESP32 only uploads sensor telemetry while a developer is watching, so
 * normal operation sends the same small request it always did.
 *
 * Telemetry is kept in memory (it is diagnostic and short-lived); restarting
 * the API clears it. Commands START/STOP still live in PostgreSQL.
 */
import { Router } from 'express';
import { pool, withTransaction } from '../db/pool.js';
import { authenticate, authenticateRobot, requireRole } from '../middleware/auth.js';

const router = Router();
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });

export const TEST_COMMANDS = new Set([
  'TEST_MA', 'TEST_MB', 'TEST_FWD', 'TEST_REV', 'TEST_STOP', 'TEST_BODY',
  'TEST_TRAY', 'TEST_BARRIER', 'TEST_UNLOAD', 'TEST_RFID', 'TEST_AUDIO',
]);
const LOG_LIMIT = 500;
const QUEUE_LIMIT = 5;
const VIEWER_WINDOW_MS = 15000;
const MAX_ENTRIES_PER_SYNC = 60;

const debug = {
  seq: 0,
  log: [],
  queue: [],
  viewerSeenAt: 0,
  robotSyncAt: 0,
  latest: { sensors: null, battery: null, rfid: null, state: null },
};

const viewerActive = () => Date.now() - debug.viewerSeenAt <= VIEWER_WINDOW_MS;

function pushLog(source, state, data = null, text = '') {
  debug.seq += 1;
  const entry = { seq: debug.seq, at: new Date().toISOString(), source, state, data, text };
  debug.log.push(entry);
  if (debug.log.length > LOG_LIMIT) debug.log.splice(0, debug.log.length - LOG_LIMIT);
  return entry;
}

async function describeRfid(uid) {
  if (!uid || uid === 'NONE') return null;
  const { rows } = await pool.query(
    'SELECT id,category,status FROM packages WHERE rfid_uid=$1', [String(uid).toUpperCase()],
  );
  return rows[0] ? { packageId: rows[0].id, category: rows[0].category, status: rows[0].status } : null;
}

async function ingestEntry(raw) {
  if (!raw || typeof raw !== 'object') return;
  if (raw.k === 'ESP') {
    pushLog('ESP', 'ESP_LOG', null, String(raw.m || '').slice(0, 200));
    return;
  }
  const json = raw.j && typeof raw.j === 'object' ? raw.j : null;
  if (!json) return;
  const state = String(json.state || json.type || 'UNKNOWN').slice(0, 60);
  const now = new Date().toISOString();

  if (state === 'SENSOR_DEBUG') {
    debug.latest.sensors = {
      irLeft: Number(json.irLeft) || 0,
      irRight: Number(json.irRight) || 0,
      tray: Number(json.tray) || 0,
      distanceCm: Number(json.distanceCm) || 0,
      at: now,
    };
  } else if (state === 'BATTERY') {
    debug.latest.battery = { voltage: Number(json.voltage) || 0, at: now };
  } else if (state === 'TEST_RFID') {
    const uid = String(json.uid || 'NONE').toUpperCase();
    debug.latest.rfid = {
      uid, ver: json.ver, tx: json.tx, irq: json.irq, err: json.err, at: now,
      registered: await describeRfid(uid),
    };
  } else if (json.type === 'STATUS' && !state.startsWith('TEST_')) {
    debug.latest.state = { state, at: now };
  }
  pushLog('STM32', state, json);
}

/* ------------------------------- ESP32 side -------------------------------- */
router.post('/robot/sync', authenticateRobot, asyncRoute(async (req, res) => {
  debug.robotSyncAt = Date.now();
  const entries = Array.isArray(req.body?.entries) ? req.body.entries.slice(-MAX_ENTRIES_PER_SYNC) : [];
  for (const entry of entries) await ingestEntry(entry);

  await pool.query(
    `INSERT INTO robot_devices (robot_id,last_seen_at) VALUES ($1,NOW())
     ON CONFLICT (robot_id) DO UPDATE SET last_seen_at=NOW(),updated_at=NOW()`,
    [req.robotId],
  );

  // Real process commands (START/STOP) always take priority over bench tests.
  const command = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id,command,process_id FROM robot_commands
       WHERE robot_id=$1 AND status='PENDING'
       ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`, [req.robotId],
    );
    if (!rows[0]) return null;
    await client.query("UPDATE robot_commands SET status='DELIVERED',delivered_at=NOW() WHERE id=$1", [rows[0].id]);
    return rows[0];
  });

  if (command) {
    res.json({ command: command.command, commandId: command.id, processId: command.process_id, debug: viewerActive() });
    return;
  }
  const test = debug.queue.shift();
  if (test) pushLog('WEB', 'DELIVERED', { command: test.command }, `${test.command} entregado al ESP32`);
  res.json({ command: test ? test.command : null, debug: viewerActive() });
}));

/* -------------------------------- Web side --------------------------------- */
router.get('/robot/debug', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  debug.viewerSeenAt = Date.now();
  const after = Number(req.query.after) || 0;
  // A client whose cursor is ahead of the server (API restarted) gets everything.
  const entries = after > debug.seq ? debug.log : debug.log.filter((e) => e.seq > after);
  // Re-check the last tag on every poll so "Register this tag" updates as soon
  // as the package is saved.
  if (debug.latest.rfid) debug.latest.rfid.registered = await describeRfid(debug.latest.rfid.uid);
  res.json({
    seq: debug.seq,
    reset: after > debug.seq,
    entries: entries.slice(-200),
    latest: debug.latest,
    queue: debug.queue.map((q) => q.command),
    robotSyncAt: debug.robotSyncAt ? new Date(debug.robotSyncAt).toISOString() : null,
    robotLinked: Date.now() - debug.robotSyncAt <= 10000,
  });
}));

router.post('/robot/debug/commands', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  const command = String(req.body?.command || '').trim().toUpperCase();
  if (!TEST_COMMANDS.has(command)) throw fail(400, `Unknown test command: ${command || '(empty)'}.`);
  if (command !== 'TEST_STOP') {
    const { rows } = await pool.query(
      `SELECT pr.id FROM robot_devices rd JOIN processes pr ON pr.id=rd.active_process_id
       WHERE rd.robot_id=$1 AND pr.status='RUNNING'`, [process.env.ROBOT_ID || 'packbot-01'],
    );
    if (rows[0]) throw fail(409, 'A sorting process is running. Stop it before running bench tests.');
  }
  if (debug.queue.length >= QUEUE_LIMIT) throw fail(429, 'Too many tests waiting. Wait for the robot to pick them up.');
  debug.viewerSeenAt = Date.now();
  debug.queue.push({ command, by: req.user.name, at: Date.now() });
  pushLog('WEB', 'QUEUED', { command }, `${command} enviado por ${req.user.name}`);
  res.status(202).json({ queued: command, queue: debug.queue.map((q) => q.command) });
}));

router.delete('/robot/debug', authenticate, requireRole('Administrator'), (_req, res) => {
  debug.log = [];
  res.status(204).end();
});

export default router;
