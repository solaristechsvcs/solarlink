import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { hasVipRole } from '../profiles.js';

// MySQL DDL commits implicitly. These reviewed, additive steps can be resumed
// after an interruption and are also compatible with the previous application.
const migrations = {
  'migration_001_appearance.sql': {
    hash: '44f0c4dfab6448d0c895b16c7cedc3d102f29f86c8038f375fad45c78740126f',
    steps: [['profile_image'], ['background_image'], ['banner_image'], ['accent_color']]
  },
  'migration_002_staff.sql': {
    hash: '7301b9d4492af0af638e6cc08bebc2a1031b0d129cbed9c8784e840eef80ef0a',
    steps: [['role', 'suspended'], 'staff_guard', 'staff_guard:1', 'staff_audit']
  },
  'migration_003_solaris_id.sql': {
    hash: '5cf18aa7c37e04f3caca7cd60309aecf0d2cbf87bf826e5caeb3a189ba3e4e6e',
    steps: ['discord-columns-nullable', 'solaris_id_accounts']
  },
  'migration_004_link_colors.sql': {
    hash: '7e2933bfe7abd318e135acdf6d870d36b9d716e0f563ac628ae9171809b7d037',
    steps: ['profile_links.color']
  },
  'migration_005_vip_role.sql': {
    hash: '4878d066a976a3d9e1c20290472d8d1485092ac0ac469bda39c5a2b462737b11',
    steps: ['users.role:vip']
  }
};

export async function migrate(release, config, log) {
  const files = (await readdir(release)).filter(name => /^migration_.*\.sql$/i.test(name)).sort();
  if (files.join(',') !== Object.keys(migrations).join(',')) {
    throw new Error('Migration set requires operator review');
  }
  const plans = [];
  for (const file of files) {
    const sql = (await readFile(join(release, file), 'utf8')).replaceAll('\r\n', '\n');
    const { hash, steps } = migrations[file];
    if (createHash('sha256').update(sql).digest('hex') !== hash) {
      throw new Error(file + ' requires operator review');
    }
    const statements = sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
    plans.push({ file, steps, statements });
  }

  const require = createRequire(join(release, 'package.json'));
  const mysql = require('mysql2/promise');
  const { host, port, user, password, database } = config.mysql;
  const connection = await mysql.createConnection({
    host, port: Number(port || 3306), user, password, database, connectTimeout: 10000
  }).catch(error => {
    throw new Error('MySQL migration connection failed (' + (error.code ?? 'unknown') + ')');
  });
  const lock = 'solarlink:' + createHash('sha256').update(database).digest('hex').slice(0, 48);
  const query = async (sql, values) => {
    const [rows] = await connection.query({ sql, timeout: 45000 }, values).catch(error => {
      throw new Error('MySQL migration query failed (' + (error.code ?? 'unknown') + ')');
    });
    return rows;
  };
  try {
    const [result] = await query('SELECT GET_LOCK(?, 5) AS acquired', [lock]);
    if (result.acquired !== 1) throw new Error('Could not acquire the MySQL migration lock');
    await query('SET SESSION lock_wait_timeout = 5, SESSION innodb_lock_wait_timeout = 5');
    const tables = new Set((await query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND ENGINE = ?', ['InnoDB']
    )).map(row => row.name));
    if (!tables.has('users') || !tables.has('profile_links')) {
      throw new Error('Import schema.sql into the configured MySQL database first');
    }
    const columns = new Map((await query(
      'SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', ['users']
    )).map(({ name, nullable }) => [name, nullable === 'YES']));
    for (const { file, steps, statements } of plans) {
      for (const [index, step] of steps.entries()) {
        let applied;
        if (Array.isArray(step)) {
          const found = step.filter(column => columns.has(column)).length;
          if (found > 0 && found < step.length) throw new Error(file + ' has a partially applied ALTER TABLE');
          applied = found === step.length;
        } else if (step === 'users.role:vip') {
          applied = await hasVipRole(connection);
        } else if (step === 'profile_links.color') {
          applied = (await query(
            'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
            ['profile_links', 'color']
          )).length === 1;
        } else if (step === 'staff_guard:1') {
          applied = (await query('SELECT id FROM staff_guard WHERE id = 1')).length === 1;
        } else if (step === 'discord-columns-nullable') {
          applied = columns.get('discord_id') === true && columns.get('discord_username') === true;
        } else {
          applied = tables.has(step);
        }
        if (!applied) {
          log('Applying ' + file + ' step ' + (index + 1));
          await query(statements[index]);
        }
      }
    }
    await query('SELECT profile_image, background_image, banner_image, accent_color, role, suspended FROM users LIMIT 0');
    await query('SELECT id, actor_id, target_id, action, old_value, new_value, reason, created_at FROM staff_audit LIMIT 0');
    await query('SELECT issuer, subject, user_id FROM solaris_id_accounts LIMIT 0');
    await query('SELECT color FROM profile_links LIMIT 0');
    if (!(await hasVipRole(connection))) throw new Error('VIP role migration did not update users.role');
  } finally {
    // Closing the dedicated connection releases the advisory lock, including on failure.
    connection.destroy();
  }
}
