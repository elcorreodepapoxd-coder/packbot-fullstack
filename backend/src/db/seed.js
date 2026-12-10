import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import { pool, withTransaction } from './pool.js';

dotenv.config();
const hash = async (password) => bcrypt.hash(password, 12);
const users = [
  { id: 'USR-001', name: 'PackBot Administrator', email: process.env.SEED_ADMIN_EMAIL || 'admin@packbot.local', password: process.env.SEED_ADMIN_PASSWORD || 'PackBotAdmin!2026', role: 'Administrator' },
  { id: 'USR-002', name: 'PackBot Operator', email: process.env.SEED_OPERATOR_EMAIL || 'operator@packbot.local', password: process.env.SEED_OPERATOR_PASSWORD || 'PackBotOperator!2026', role: 'Operator' },
];
const products = [
  { id: 'PRD-001', sku: 'OFF-1001', name: 'A5 notebook set', category: 'OFFICE', description: 'Pack of three ruled notebooks', stock: 38 },
  { id: 'PRD-002', sku: 'OFF-1002', name: 'Desk organizer', category: 'OFFICE', description: 'Compact desktop organizer', stock: 16 },
  { id: 'PRD-003', sku: 'BOK-2001', name: 'Introduction to Physics', category: 'BOOKS', description: 'University textbook, 3rd edition', stock: 12 },
  { id: 'PRD-004', sku: 'BOK-2002', name: 'The Silent Planet', category: 'BOOKS', description: 'Paperback fiction title', stock: 24 },
  { id: 'PRD-005', sku: 'TOY-3001', name: 'Building blocks', category: 'TOYS', description: 'Creative construction set', stock: 20 },
  { id: 'PRD-006', sku: 'TOY-3002', name: 'Wooden puzzle', category: 'TOYS', description: '48-piece educational puzzle', stock: 9 },
];
const packages = [
  { id: 'PKG-001', rfid: 'A1B2C3D4', category: 'OFFICE', productIds: ['PRD-001', 'PRD-002'] },
  { id: 'PKG-002', rfid: '11223344', category: 'BOOKS', productIds: ['PRD-003'] },
  { id: 'PKG-003', rfid: 'DEADBEEF', category: 'TOYS', productIds: ['PRD-005', 'PRD-006'] },
  { id: 'PKG-004', rfid: 'C0FFEE21', category: 'BOOKS', productIds: ['PRD-004'] },
];

try {
  await withTransaction(async (client) => {
    for (const user of users) {
      await client.query(
        `INSERT INTO users (id, name, email, password_hash, role, status)
         VALUES ($1,$2,$3,$4,$5,'ACTIVE')
         ON CONFLICT DO NOTHING`,
        [user.id, user.name, user.email, await hash(user.password), user.role],
      );
    }
    for (const p of products) {
      await client.query(
        `INSERT INTO products (id, sku, name, category, description, stock)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT DO NOTHING`,
        [p.id, p.sku, p.name, p.category, p.description, p.stock],
      );
    }
    for (const p of packages) {
      await client.query(
        `INSERT INTO packages (id, rfid_uid, category, status) VALUES ($1,$2,$3,'REGISTERED')
         ON CONFLICT DO NOTHING`,
        [p.id, p.rfid, p.category],
      );
      for (const productId of p.productIds) {
        await client.query('INSERT INTO package_products (package_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [p.id, productId]);
      }
    }
    await client.query("INSERT INTO robot_devices (robot_id) VALUES ($1) ON CONFLICT (robot_id) DO NOTHING", [process.env.ROBOT_ID || 'packbot-01']);
  });
  console.log('[database] Missing seed records inserted; existing records and passwords were preserved.');
  console.log(`Administrator email: ${process.env.SEED_ADMIN_EMAIL || 'admin@packbot.local'}`);
  console.log(`Operator email:      ${process.env.SEED_OPERATOR_EMAIL || 'operator@packbot.local'}`);
  console.log('Initial passwords are not reset by subsequent seed runs.');
} catch (error) {
  console.error('[database] Seed failed:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
