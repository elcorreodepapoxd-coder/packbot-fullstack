import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { pool, withTransaction } from '../db/pool.js';
import { authenticate, authenticateRobot, requireRole } from '../middleware/auth.js';

const router = Router();
const CATEGORIES = new Set(['OFFICE', 'BOOKS', 'TOYS']);
const ROBOT_ID = () => process.env.ROBOT_ID || 'packbot-01';
const id = (prefix) => `${prefix}-${randomUUID()}`;
const clientRecordId = (value, prefix) => {
  const candidate = String(value || '');
  return /^[A-Za-z0-9_-]{3,80}$/.test(candidate) ? candidate : id(prefix);
};
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
const validUid = (uid) => /^(?:[A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})$/.test(uid);
const safeUser = (row) => ({
  id: row.id, name: row.name, email: row.email, role: row.role,
  status: row.status, createdAt: row.createdAt || row.created_at,
});

/* ------------------------------- Authentication ------------------------------ */
router.post('/auth/login', asyncRoute(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) throw fail(400, 'Email and password are required.');
  const { rows } = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
  const user = rows[0];
  if (!user || user.status !== 'ACTIVE' || !(await bcrypt.compare(password, user.password_hash))) {
    throw fail(401, 'Incorrect email or password.');
  }
  const token = jwt.sign({ sub: user.id, role: user.role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '12h',
  });
  res.json({ token, user: safeUser(user) });
}));

router.get('/auth/me', authenticate, (req, res) => res.json({ user: req.user }));

router.post('/auth/change-password', authenticate, asyncRoute(async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 10) throw fail(400, 'New password must contain at least 10 characters.');
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
  if (!(await bcrypt.compare(currentPassword, rows[0].password_hash))) throw fail(400, 'Current password is incorrect.');
  const passwordHash = await bcrypt.hash(newPassword, 12);
  await pool.query('UPDATE users SET password_hash=$1, updated_at=NOW() WHERE id=$2', [passwordHash, req.user.id]);
  res.json({ message: 'Password updated.' });
}));

/* ----------------------------------- Users ----------------------------------- */
router.get('/users', authenticate, requireRole('Administrator'), asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, email, role, status, created_at AS "createdAt" FROM users ORDER BY created_at DESC`,
  );
  res.json(rows);
}));

router.post('/users', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  const { name, email, role, password } = req.body || {};
  if (!String(name || '').trim() || !/^\S+@\S+\.\S+$/.test(String(email || ''))) throw fail(400, 'A valid name and email are required.');
  if (!['Administrator', 'Operator'].includes(role)) throw fail(400, 'Invalid role.');
  if (String(password || '').length < 10) throw fail(400, 'Initial password must contain at least 10 characters.');
  const passwordHash = await bcrypt.hash(password, 12);
  const { rows } = await pool.query(
    `INSERT INTO users (id,name,email,password_hash,role) VALUES ($1,$2,$3,$4,$5)
     RETURNING id,name,email,role,status,created_at AS "createdAt"`,
    [clientRecordId(req.body?.id, 'USR'), String(name).trim(), String(email).trim().toLowerCase(), passwordHash, role],
  );
  res.status(201).json(safeUser(rows[0]));
}));

router.put('/users/:id', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  const { name, email, role, status, password } = req.body || {};
  if (!String(name || '').trim() || !/^\S+@\S+\.\S+$/.test(String(email || ''))) throw fail(400, 'A valid name and email are required.');
  if (!['Administrator', 'Operator'].includes(role)) throw fail(400, 'Invalid role.');
  if (status && !['ACTIVE', 'INACTIVE'].includes(status)) throw fail(400, 'Invalid account status.');
  if (req.params.id === req.user.id && status === 'INACTIVE') throw fail(400, 'You cannot deactivate your own account.');
  if (req.params.id === req.user.id && role !== req.user.role) throw fail(400, 'You cannot change your own application role.');
  const passwordHash = password ? await bcrypt.hash(String(password), 12) : null;
  const { rows } = await pool.query(
    `UPDATE users SET name=$1,email=$2,role=$3,status=COALESCE($4,status),
       password_hash=COALESCE($5,password_hash),updated_at=NOW() WHERE id=$6
     RETURNING id,name,email,role,status,created_at AS "createdAt"`,
    [String(name).trim(), String(email).trim().toLowerCase(), role, status || null, passwordHash, req.params.id],
  );
  if (!rows[0]) throw fail(404, 'User not found.');
  res.json(safeUser(rows[0]));
}));

router.delete('/users/:id', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  if (req.params.id === req.user.id) throw fail(400, 'You cannot delete your own account.');
  const result = await pool.query('DELETE FROM users WHERE id=$1', [req.params.id]);
  if (!result.rowCount) throw fail(404, 'User not found.');
  res.status(204).end();
}));

/* --------------------------------- Products --------------------------------- */
router.get('/products', authenticate, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id,sku,name,category,description,stock,created_at AS "createdAt" FROM products ORDER BY created_at DESC,name`,
  );
  res.json(rows);
}));

router.post('/products', authenticate, asyncRoute(async (req, res) => {
  const { sku, name, category, description = '', stock = 0 } = req.body || {};
  if (!String(sku || '').trim() || !String(name || '').trim() || !CATEGORIES.has(category)) throw fail(400, 'SKU, product name, and a valid category are required.');
  const quantity = Number(stock);
  if (!Number.isInteger(quantity) || quantity < 0) throw fail(400, 'Stock must be a non-negative integer.');
  const { rows } = await pool.query(
    `INSERT INTO products (id,sku,name,category,description,stock) VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id,sku,name,category,description,stock,created_at AS "createdAt"`,
    [clientRecordId(req.body?.id, 'PRD'), String(sku).trim().toUpperCase(), String(name).trim(), category, String(description || ''), quantity],
  );
  res.status(201).json(rows[0]);
}));

router.put('/products/:id', authenticate, asyncRoute(async (req, res) => {
  const { sku, name, category, description = '', stock = 0 } = req.body || {};
  if (!String(sku || '').trim() || !String(name || '').trim() || !CATEGORIES.has(category)) throw fail(400, 'SKU, product name, and a valid category are required.');
  const quantity = Number(stock);
  if (!Number.isInteger(quantity) || quantity < 0) throw fail(400, 'Stock must be a non-negative integer.');
  const { rows } = await pool.query(
    `UPDATE products SET sku=$1,name=$2,category=$3,description=$4,stock=$5,updated_at=NOW() WHERE id=$6
     RETURNING id,sku,name,category,description,stock,created_at AS "createdAt"`,
    [String(sku).trim().toUpperCase(), String(name).trim(), category, String(description || ''), quantity, req.params.id],
  );
  if (!rows[0]) throw fail(404, 'Product not found.');
  res.json(rows[0]);
}));

router.delete('/products/:id', authenticate, asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM products WHERE id=$1', [req.params.id]);
  if (!result.rowCount) throw fail(404, 'Product not found.');
  res.status(204).end();
}));

/* --------------------------------- Packages --------------------------------- */
async function getPackage(client, packageId) {
  const { rows } = await client.query(
    `SELECT p.id,p.rfid_uid AS rfid,p.category,p.status,p.created_at AS "createdAt",
       COALESCE(array_agg(pp.product_id) FILTER (WHERE pp.product_id IS NOT NULL), ARRAY[]::text[]) AS "productIds"
     FROM packages p LEFT JOIN package_products pp ON pp.package_id=p.id
     WHERE p.id=$1 GROUP BY p.id`, [packageId],
  );
  return rows[0];
}

async function savePackage(req, isUpdate) {
  const rfid = String(req.body?.rfidUid || req.body?.rfid || '').replace(/\s/g, '').toUpperCase();
  const productIds = Array.isArray(req.body?.productIds) ? [...new Set(req.body.productIds.map(String))] : [];
  if (!validUid(rfid)) throw fail(400, 'RFID UID must be 8, 14, or 20 hexadecimal characters.');
  if (!productIds.length) throw fail(400, 'Select at least one product for this package.');

  return withTransaction(async (client) => {
    const productRows = await client.query('SELECT id,category FROM products WHERE id = ANY($1::text[])', [productIds]);
    if (productRows.rowCount !== productIds.length) throw fail(400, 'One or more selected products do not exist.');
    const categories = new Set(productRows.rows.map((p) => p.category));
    if (categories.size !== 1) throw fail(400, 'All products in a package must share the same category.');
    const category = [...categories][0];
    let packageId = req.params.id;

    if (isUpdate) {
      const update = await client.query(
        `UPDATE packages SET rfid_uid=$1,category=$2,updated_at=NOW() WHERE id=$3 RETURNING id`,
        [rfid, category, packageId],
      );
      if (!update.rowCount) throw fail(404, 'Package not found.');
      await client.query('DELETE FROM package_products WHERE package_id=$1', [packageId]);
    } else {
      packageId = clientRecordId(req.body?.id, 'PKG');
      await client.query('INSERT INTO packages (id,rfid_uid,category,status) VALUES ($1,$2,$3,\'REGISTERED\')', [packageId, rfid, category]);
    }
    for (const productId of productIds) {
      await client.query('INSERT INTO package_products (package_id,product_id) VALUES ($1,$2)', [packageId, productId]);
    }
    return getPackage(client, packageId);
  });
}

router.get('/packages', authenticate, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id,p.rfid_uid AS rfid,p.category,p.status,p.created_at AS "createdAt",
       COALESCE(array_agg(pp.product_id) FILTER (WHERE pp.product_id IS NOT NULL), ARRAY[]::text[]) AS "productIds"
     FROM packages p LEFT JOIN package_products pp ON pp.package_id=p.id
     GROUP BY p.id ORDER BY p.created_at DESC`,
  );
  res.json(rows);
}));
router.post('/packages', authenticate, asyncRoute(async (req, res) => res.status(201).json(await savePackage(req, false))));
router.put('/packages/:id', authenticate, asyncRoute(async (req, res) => res.json(await savePackage(req, true))));
router.delete('/packages/:id', authenticate, asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM packages WHERE id=$1', [req.params.id]);
  if (!result.rowCount) throw fail(404, 'Package not found.');
  res.status(204).end();
}));

/* --------------------------------- Processes -------------------------------- */
router.get('/processes', authenticate, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT pr.id,pr.started_at AS "startedAt",pr.completed_at AS "completedAt",pr.status,
       COALESCE(u.name,'Former user') AS "user",
       (SELECT COUNT(*)::int FROM process_packages pp WHERE pp.process_id=pr.id) AS packages,
       COALESCE((SELECT array_agg(DISTINCT pp.category) FILTER (WHERE pp.category IS NOT NULL) FROM process_packages pp WHERE pp.process_id=pr.id), ARRAY[]::text[]) AS categories,
       COALESCE((SELECT json_agg(json_build_object('rfid',pp.rfid_uid,'category',pp.category,'status',pp.result_status) ORDER BY pp.created_at)
         FROM process_packages pp WHERE pp.process_id=pr.id), '[]'::json) AS details
     FROM processes pr LEFT JOIN users u ON u.id=pr.started_by ORDER BY pr.started_at DESC LIMIT 200`,
  );
  const mapped = rows.map((p) => {
    const seconds = p.completedAt ? Math.max(0, Math.round((new Date(p.completedAt) - new Date(p.startedAt)) / 1000)) : null;
    return { ...p, duration: seconds == null ? '—' : `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}` };
  });
  res.json(mapped);
}));

/* -------------------------------- Robot status ------------------------------- */
router.get('/robot/status', authenticate, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT rd.*,pr.status AS process_status FROM robot_devices rd
     LEFT JOIN processes pr ON pr.id=rd.active_process_id WHERE rd.robot_id=$1`, [ROBOT_ID()],
  );
  const device = rows[0] || {};
  const lastSeen = device.last_seen_at ? new Date(device.last_seen_at) : null;
  const windowSeconds = Number(process.env.ROBOT_ONLINE_WINDOW_SECONDS || 25);
  const online = !!lastSeen && (Date.now() - lastSeen.getTime()) <= windowSeconds * 1000;
  const processQueued = device.process_status === 'RUNNING' && device.last_state === 'START_QUEUED';
  const processRunning = device.process_status === 'RUNNING' && !processQueued;
  res.json({
    robotId: ROBOT_ID(), online, processRunning, processQueued,
    activeProcessId: device.active_process_id || null,
    status: online ? (processQueued ? 'PENDING' : processRunning ? 'RUNNING' : 'IDLE') : 'OFFLINE',
    lastState: device.last_state || 'OFFLINE',
    lastSeen: lastSeen ? lastSeen.toISOString() : null,
    batteryVoltage: device.battery_voltage == null ? null : Number(device.battery_voltage),
  });
}));

router.get('/robot/events', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 80));
  const { rows } = await pool.query(
    `SELECT id,event_type AS type,state,message,payload,created_at AS "createdAt",created_at AS time
     FROM robot_events WHERE robot_id=$1 ORDER BY created_at DESC LIMIT $2`,
    [ROBOT_ID(), limit],
  );
  res.json(rows.map((e) => ({ ...e, time: new Date(e.time).toLocaleTimeString('en-GB'), tone: eventTone(e.state) })));
}));

router.delete('/robot/events', authenticate, requireRole('Administrator'), asyncRoute(async (_req, res) => {
  await pool.query('DELETE FROM robot_events WHERE robot_id=$1', [ROBOT_ID()]);
  res.status(204).end();
}));

router.post('/robot/start', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  const robotId = ROBOT_ID();
  const result = await withTransaction(async (client) => {
    const deviceQuery = await client.query('SELECT * FROM robot_devices WHERE robot_id=$1 FOR UPDATE', [robotId]);
    const device = deviceQuery.rows[0];
    const windowSeconds = Number(process.env.ROBOT_ONLINE_WINDOW_SECONDS || 25);
    if (!device?.last_seen_at || Date.now() - new Date(device.last_seen_at).getTime() > windowSeconds * 1000) {
      throw fail(409, 'PackBot is offline. Check ESP32 Wi-Fi/API connection and wait for a heartbeat before starting.');
    }
    if (device.active_process_id) {
      const active = await client.query("SELECT id FROM processes WHERE id=$1 AND status='RUNNING'", [device.active_process_id]);
      if (active.rowCount) throw fail(409, 'A PackBot process is already running.');
    }
    const processId = id('RUN');
    const commandId = id('CMD');
    await client.query('INSERT INTO processes (id,robot_id,started_by,status) VALUES ($1,$2,$3,\'RUNNING\')', [processId, robotId, req.user.id]);
    await client.query('INSERT INTO robot_commands (id,robot_id,process_id,command,requested_by) VALUES ($1,$2,$3,\'START\',$4)', [commandId, robotId, processId, req.user.id]);
    await client.query("UPDATE robot_devices SET active_process_id=$1,last_state='START_QUEUED',updated_at=NOW() WHERE robot_id=$2", [processId, robotId]);
    await client.query(
      `INSERT INTO robot_events (robot_id,event_type,state,message,payload)
       VALUES ($1,'COMMAND','START_QUEUED','Administrator queued an automatic sorting process',$2::jsonb)`,
      [robotId, JSON.stringify({ processId, commandId, requestedBy: req.user.id })],
    );
    return { processId, commandId };
  });
  res.status(202).json({ ...result, status: 'QUEUED', message: 'START command queued for the ESP32 bridge.' });
}));

router.post('/robot/stop', authenticate, requireRole('Administrator'), asyncRoute(async (req, res) => {
  const robotId = ROBOT_ID();
  const result = await withTransaction(async (client) => {
    const deviceQuery = await client.query('SELECT * FROM robot_devices WHERE robot_id=$1 FOR UPDATE', [robotId]);
    const device = deviceQuery.rows[0];
    if (!device?.active_process_id) throw fail(409, 'There is no active PackBot process to stop.');
    const pendingStart = await client.query(
      `UPDATE robot_commands SET status='CANCELLED'
       WHERE robot_id=$1 AND process_id=$2 AND command='START' AND status='PENDING'
       RETURNING id`, [robotId, device.active_process_id],
    );
    if (pendingStart.rowCount) {
      // START had not been claimed by the ESP32. Cancel the process directly;
      // sending STOP to an idle STM32 would not generate PROCESS_STOPPED.
      await client.query("UPDATE processes SET status='CANCELLED',completed_at=NOW() WHERE id=$1 AND status='RUNNING'", [device.active_process_id]);
      await client.query("UPDATE robot_devices SET active_process_id=NULL,last_state='CANCELLED_BEFORE_START',updated_at=NOW() WHERE robot_id=$1", [robotId]);
      await client.query(
        `INSERT INTO robot_events (robot_id,event_type,state,message,payload)
         VALUES ($1,'COMMAND','START_CANCELLED','START was cancelled before delivery to the ESP32',$2::jsonb)`,
        [robotId, JSON.stringify({ processId: device.active_process_id, commandId: pendingStart.rows[0].id })],
      );
      return { commandId: null, processId: device.active_process_id, status: 'CANCELLED_BEFORE_START' };
    }

    const windowSeconds = Number(process.env.ROBOT_ONLINE_WINDOW_SECONDS || 25);
    const offline = !device.last_seen_at || Date.now() - new Date(device.last_seen_at).getTime() > windowSeconds * 1000;
    const existingStop = await client.query(
      `SELECT id FROM robot_commands WHERE robot_id=$1 AND process_id=$2 AND command='STOP' LIMIT 1`,
      [robotId, device.active_process_id],
    );

    if (Boolean(req.body?.force) || existingStop.rowCount > 0 || offline || device.last_state === 'IDLE') {
      await client.query(
        "UPDATE process_packages SET result_status='FAILED',completed_at=NOW() WHERE process_id=$1 AND result_status='CLASSIFYING'",
        [device.active_process_id],
      );
      await client.query(
        "UPDATE processes SET status='CANCELLED',completed_at=NOW() WHERE id=$1 AND status='RUNNING'",
        [device.active_process_id],
      );
      await client.query(
        "UPDATE robot_commands SET status='CANCELLED' WHERE robot_id=$1 AND process_id=$2 AND status='PENDING'",
        [robotId, device.active_process_id],
      );
      await client.query(
        "UPDATE robot_devices SET active_process_id=NULL,last_state='PROCESS_STOPPED',updated_at=NOW() WHERE robot_id=$1",
        [robotId],
      );
      await client.query(
        `INSERT INTO robot_events (robot_id,event_type,state,message,payload)
         VALUES ($1,'COMMAND','FORCE_STOPPED','Process force-stopped and unlocked by administrator',$2::jsonb)`,
        [robotId, JSON.stringify({ processId: device.active_process_id })],
      );
      return { commandId: null, processId: device.active_process_id, status: 'FORCE_STOPPED' };
    }

    const commandId = id('CMD');
    await client.query('INSERT INTO robot_commands (id,robot_id,process_id,command,requested_by) VALUES ($1,$2,$3,\'STOP\',$4)', [commandId, robotId, device.active_process_id, req.user.id]);
    await client.query("UPDATE robot_devices SET last_state='STOP_QUEUED',updated_at=NOW() WHERE robot_id=$1", [robotId]);
    await client.query(
      `INSERT INTO robot_events (robot_id,event_type,state,message,payload)
       VALUES ($1,'COMMAND','STOP_QUEUED','Administrator requested a robot stop',$2::jsonb)`,
      [robotId, JSON.stringify({ processId: device.active_process_id, commandId })],
    );
    return { commandId, processId: device.active_process_id, status: 'QUEUED' };
  });
  const responseMessage = result.status === 'CANCELLED_BEFORE_START'
    ? 'START was cancelled before delivery to the ESP32.'
    : result.status === 'FORCE_STOPPED'
      ? 'Process force-stopped and unlocked.'
      : 'STOP command queued for the ESP32 bridge.';
  res.status(202).json({ ...result, message: responseMessage });
}));

/* ---------------------------- ESP32 robot endpoints --------------------------- */
router.get('/robot/commands/next', authenticateRobot, asyncRoute(async (req, res) => {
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
  res.json(command ? { command: command.command, commandId: command.id, processId: command.process_id } : { command: null });
}));

router.post('/robot/classify', authenticateRobot, asyncRoute(async (req, res) => {
  const uid = String(req.body?.uid || '').replace(/\s/g, '').toUpperCase();
  const requestId = Number(req.body?.requestId || 0);
  if (!validUid(uid) || !Number.isSafeInteger(requestId) || requestId < 0) throw fail(400, 'A valid RFID UID and requestId are required.');
  const result = await withTransaction(async (client) => {
    const packageQuery = await client.query(
      `SELECT id,rfid_uid,category,status FROM packages WHERE rfid_uid=$1`, [uid],
    );
    const pkg = packageQuery.rows[0];
    const deviceQuery = await client.query('SELECT active_process_id FROM robot_devices WHERE robot_id=$1 FOR UPDATE', [req.robotId]);
    const processId = deviceQuery.rows[0]?.active_process_id;
    let validProcessId = null;
    if (processId) {
      const active = await client.query("SELECT id FROM processes WHERE id=$1 AND status='RUNNING'", [processId]);
      if (active.rowCount) validProcessId = processId;
    }
    if (!pkg || pkg.status === 'ARCHIVED') {
      if (validProcessId) {
        await client.query(
          `INSERT INTO process_packages (process_id,rfid_uid,category,result_status)
           VALUES ($1,$2,NULL,'CLASSIFYING')`, [validProcessId, uid],
        );
      }
      await client.query(
        `INSERT INTO robot_events (robot_id,event_type,state,message,payload) VALUES ($1,'CLASSIFY','NOT_FOUND',$2,$3::jsonb)`,
        [req.robotId, `RFID ${uid} is not registered`, JSON.stringify({ uid, requestId })],
      );
      return { status: 'NOT_FOUND' };
    }
    if (validProcessId) {
      await client.query(
        `INSERT INTO process_packages (process_id,package_id,rfid_uid,category,result_status)
         VALUES ($1,$2,$3,$4,'CLASSIFYING')`, [validProcessId, pkg.id, uid, pkg.category],
      );
    }
    await client.query(
      `INSERT INTO robot_events (robot_id,event_type,state,message,payload) VALUES ($1,'CLASSIFY','CLASSIFIED',$2,$3::jsonb)`,
      [req.robotId, `RFID ${uid} classified as ${pkg.category}`, JSON.stringify({ uid, requestId, packageId: pkg.id, category: pkg.category })],
    );
    return { status: 'OK', category: pkg.category, packageId: pkg.id };
  });
  res.json(result);
}));

router.post('/robot/events', authenticateRobot, asyncRoute(async (req, res) => {
  const state = String(req.body?.state || 'UNKNOWN').slice(0, 80);
  const batteryVoltage = req.body?.batteryVoltage == null ? null : Number(req.body.batteryVoltage);
  if (batteryVoltage != null && (!Number.isFinite(batteryVoltage) || batteryVoltage < 0 || batteryVoltage > 20)) {
    throw fail(400, 'Invalid battery voltage.');
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO robot_events (robot_id,event_type,state,message,payload)
       VALUES ($1,'STATUS',$2,$3,$4::jsonb)`,
      [req.robotId, state, stateMessage(state), JSON.stringify(req.body || {})],
    );
    await client.query(
      `INSERT INTO robot_devices (robot_id,last_seen_at,last_state,battery_voltage)
       VALUES ($1,NOW(),$2,$3)
       ON CONFLICT (robot_id) DO UPDATE SET last_seen_at=NOW(),
         last_state=CASE WHEN $2='BATTERY' THEN robot_devices.last_state ELSE $2 END,
         battery_voltage=COALESCE($3,robot_devices.battery_voltage),updated_at=NOW()`,
      [req.robotId, state, batteryVoltage],
    );

    const device = await client.query('SELECT active_process_id FROM robot_devices WHERE robot_id=$1 FOR UPDATE', [req.robotId]);
    const processId = device.rows[0]?.active_process_id;
    if (!processId) return;

    if (state === 'CLASSIFIED_REJECT') {
      // A tag may be unreadable or classification may time out before reaching
      // the API. Create a placeholder result so the physical rejection is still
      // represented in process history. If classification already created a
      // pending row, leave that row for PACKAGE_REJECTED to complete.
      const pending = await client.query(
        `SELECT id FROM process_packages WHERE process_id=$1 AND result_status='CLASSIFYING'
         ORDER BY created_at DESC LIMIT 1`, [processId],
      );
      if (!pending.rowCount) {
        await client.query(
          `INSERT INTO process_packages (process_id,rfid_uid,category,result_status)
           VALUES ($1,'RFID_UNREADABLE',NULL,'CLASSIFYING')`, [processId],
        );
      }
    }

    if (state.startsWith('SORTED_') || state === 'PACKAGE_REJECTED') {
      const category = state.startsWith('SORTED_') ? state.slice('SORTED_'.length) : null;
      const targetStatus = state === 'PACKAGE_REJECTED' ? 'REJECTED' : 'SORTED';
      await client.query(
        `UPDATE process_packages SET result_status=$1,completed_at=NOW()
         WHERE id=(SELECT id FROM process_packages WHERE process_id=$2 AND result_status='CLASSIFYING'
           AND ($3::text IS NULL OR category=$3) ORDER BY created_at DESC LIMIT 1)`,
        [targetStatus, processId, category],
      );
      if (category && !CATEGORIES.has(category)) {
        // A category not recognized by this server is recorded as a failed package result.
        await client.query(
          `UPDATE process_packages SET result_status='FAILED',completed_at=NOW()
           WHERE process_id=$1 AND result_status='SORTED' AND category<>ALL($2::text[])`,
          [processId, [...CATEGORIES]],
        );
      }
    }

    if (state === 'PROCESS_COMPLETED' || state === 'MAX_PACKAGE_LIMIT_REACHED') {
      await client.query("UPDATE processes SET status='COMPLETED',completed_at=NOW() WHERE id=$1 AND status='RUNNING'", [processId]);
      await client.query("UPDATE robot_commands SET status='ACKNOWLEDGED',acknowledged_at=NOW() WHERE process_id=$1 AND command='START' AND status='DELIVERED'", [processId]);
      await client.query("UPDATE robot_devices SET active_process_id=NULL WHERE robot_id=$1", [req.robotId]);
    } else if (state === 'PROCESS_STOPPED') {
      await client.query("UPDATE process_packages SET result_status='FAILED',completed_at=NOW() WHERE process_id=$1 AND result_status='CLASSIFYING'", [processId]);
      await client.query("UPDATE processes SET status='CANCELLED',completed_at=NOW() WHERE id=$1 AND status='RUNNING'", [processId]);
      await client.query("UPDATE robot_commands SET status='ACKNOWLEDGED',acknowledged_at=NOW() WHERE process_id=$1 AND command='STOP' AND status='DELIVERED'", [processId]);
      await client.query("UPDATE robot_devices SET active_process_id=NULL WHERE robot_id=$1", [req.robotId]);
    } else if (state === 'PROCESS_FAULT' || state.startsWith('ERROR_')) {
      await client.query("UPDATE process_packages SET result_status='FAILED',completed_at=NOW() WHERE id=(SELECT id FROM process_packages WHERE process_id=$1 AND result_status='CLASSIFYING' ORDER BY created_at DESC LIMIT 1)", [processId]);
      await client.query("UPDATE processes SET status='FAILED',completed_at=NOW(),error_message=$2 WHERE id=$1 AND status='RUNNING'", [processId, state]);
      await client.query("UPDATE robot_devices SET active_process_id=NULL WHERE robot_id=$1", [req.robotId]);
    } else if (state === 'PROCESS_STARTED') {
      await client.query("UPDATE robot_commands SET status='ACKNOWLEDGED',acknowledged_at=NOW() WHERE process_id=$1 AND command='START' AND status='DELIVERED'", [processId]);
    } else if (state === 'IDLE') {
      const pendingStart = await client.query(
        "SELECT id FROM robot_commands WHERE robot_id=$1 AND process_id=$2 AND command='START' AND status='PENDING' LIMIT 1",
        [req.robotId, processId],
      );
      if (!pendingStart.rowCount) {
        const procRes = await client.query(
          "SELECT started_at FROM processes WHERE id=$1 AND status='RUNNING'",
          [processId],
        );
        const stopCmd = await client.query(
          "SELECT id FROM robot_commands WHERE robot_id=$1 AND process_id=$2 AND command='STOP' LIMIT 1",
          [req.robotId, processId],
        );
        const hasStop = stopCmd.rowCount > 0;
        const staleRun = procRes.rowCount > 0 && (Date.now() - new Date(procRes.rows[0].started_at).getTime() > 8000);
        if (hasStop || staleRun) {
          await client.query(
            "UPDATE process_packages SET result_status='FAILED',completed_at=NOW() WHERE process_id=$1 AND result_status='CLASSIFYING'",
            [processId],
          );
          await client.query(
            `UPDATE processes SET status=$2,completed_at=NOW() WHERE id=$1 AND status='RUNNING'`,
            [processId, hasStop ? 'CANCELLED' : 'COMPLETED'],
          );
          await client.query(
            "UPDATE robot_commands SET status='ACKNOWLEDGED',acknowledged_at=NOW() WHERE process_id=$1 AND status='DELIVERED'",
            [processId],
          );
          await client.query("UPDATE robot_devices SET active_process_id=NULL WHERE robot_id=$1", [req.robotId]);
        }
      }
    }
  });
  res.status(202).json({ accepted: true });
}));

function stateMessage(state) {
  const messages = {
    IDLE: 'Robot is idle and waiting for a command.',
    PROCESS_STARTED: 'Automatic sorting process started.',
    APPROACHING_SHELF: 'Following the floor line toward the shelf.',
    WITHDRAWING_PACKAGE: 'Withdrawing the package from the shelf.',
    READING_RFID: 'Reading package RFID UID.',
    WAITING_CLASSIFICATION: 'Waiting for package classification.',
    MOVING_TO_DESTINATION: 'Moving toward the selected destination.',
    UNLOADING: 'Unloading package.',
    RETURNING_TO_PICKUP: 'Returning to pickup position.',
    PROCESS_COMPLETED: 'Sorting process completed.',
    PROCESS_STOPPED: 'Sorting process stopped.',
    PROCESS_FAULT: 'Robot reported a process fault.',
    BATTERY: 'Battery telemetry received.',
  };
  return messages[state] || state.replaceAll('_', ' ').toLowerCase();
}

function eventTone(state) {
  if (state.includes('ERROR') || state.includes('FAULT') || state === 'NOT_FOUND') return 'warning';
  if (state.includes('SORTED') || state.includes('CLASSIFIED') || state === 'PROCESS_COMPLETED') return 'success';
  if (state.includes('CLASSIFY') || state.includes('RFID') || state.includes('APPROACH') || state.includes('MOVING')) return 'info';
  return 'neutral';
}

export default router;
