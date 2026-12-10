import jwt from 'jsonwebtoken';
import { pool } from '../db/pool.js';

export async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: 'Authentication required.' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const { rows } = await pool.query(
      `SELECT id, name, email, role, status, created_at AS "createdAt" FROM users WHERE id=$1`,
      [payload.sub],
    );
    if (!rows[0] || rows[0].status !== 'ACTIVE') {
      return res.status(401).json({ message: 'Account is inactive or no longer exists.' });
    }
    req.user = rows[0];
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired session.' });
  }
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'You do not have permission to perform this action.' });
    }
    next();
  };
}

export function authenticateRobot(req, res, next) {
  const configuredKey = process.env.ROBOT_API_KEY;
  const providedKey = req.get('X-Robot-Key');
  if (!configuredKey || !providedKey || providedKey !== configuredKey) {
    return res.status(401).json({ message: 'Invalid robot credentials.' });
  }
  const expectedRobotId = process.env.ROBOT_ID || 'packbot-01';
  const robotId = req.body?.robotId || req.query?.robotId || req.get('X-Robot-Id') || expectedRobotId;
  if (robotId !== expectedRobotId) {
    return res.status(403).json({ message: 'Unknown robot identifier.' });
  }
  req.robotId = robotId;
  next();
}
