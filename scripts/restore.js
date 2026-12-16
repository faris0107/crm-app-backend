/**
 * Loads a backup made by the app or scripts/backup.js into the database configured in .env.
 *
 *   node scripts/restore.js <backup-file.ndjson.gz> [--force]
 *
 * The target tables must be empty (a fresh database), unless --force is given;
 * with --force, rows whose id already exists are skipped.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { sequelize } = require('../src/models');
const BackupService = require('../src/services/BackupService');

const BATCH = 1000;

(async () => {
    const file = process.argv[2];
    const force = process.argv.includes('--force');
    if (!file || !fs.existsSync(file)) {
        console.error('Usage: node scripts/restore.js <backup-file.ndjson.gz> [--force]');
        process.exit(1);
    }

    const byTable = Object.fromEntries(BackupService.MODELS.map(m => [m.getTableName(), m]));

    await sequelize.authenticate();
    await sequelize.sync(); // creates the tables in a fresh database

    if (!force) {
        for (const [table, model] of Object.entries(byTable)) {
            const count = await model.count();
            if (count > 0) {
                console.error(`Table ${table} already has ${count} rows. Use a fresh database, or pass --force.`);
                process.exit(1);
            }
        }
    }

    const lines = readline.createInterface({
        input: fs.createReadStream(file).pipe(zlib.createGunzip()),
        crlfDelay: Infinity
    });

    const pending = {};
    const counts = {};
    let transaction;
    const flush = async (table) => {
        const rows = pending[table];
        if (!rows || rows.length === 0) return;
        pending[table] = [];
        await byTable[table].bulkCreate(rows, {
            validate: false,
            hooks: false,
            silent: true,               // keep the original updated_at
            ignoreDuplicates: force,
            transaction
        });
        counts[table] = (counts[table] || 0) + rows.length;
    };

    // One transaction = one connection, so the foreign-key switch applies to every insert
    // (rows reference each other, e.g. users' parent_id, in no guaranteed order)
    transaction = await sequelize.transaction();
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0', { transaction });

    let header = null;
    try {
        for await (const line of lines) {
            if (!line.trim()) continue;
            const record = JSON.parse(line);
            if (!header) {
                header = record;
                if (header.format !== BackupService.FORMAT) throw new Error('Not a CRM backup file');
                console.log(`Restoring backup from ${header.created_at}`);
                continue;
            }
            const model = byTable[record.t];
            if (!model) continue;
            // Backup rows use column names (created_at); models use attribute names (createdAt)
            const row = {};
            for (const [column, value] of Object.entries(record.r)) {
                const attr = model.fieldRawAttributesMap[column];
                let v = value;
                // JSON stored as text (backups taken from MariaDB): decode so it isn't encoded twice
                if (attr?.type?.key === 'JSON' && typeof v === 'string') {
                    try { v = JSON.parse(v); } catch (e) { /* keep as is */ }
                }
                row[attr?.fieldName || column] = v;
            }
            (pending[record.t] ||= []).push(row);
            if (pending[record.t].length >= BATCH) await flush(record.t);
        }
        for (const table of Object.keys(pending)) await flush(table);
        await sequelize.query('SET FOREIGN_KEY_CHECKS = 1', { transaction });
        await transaction.commit();
    } catch (err) {
        await transaction.rollback();
        throw err;
    }

    for (const table of Object.keys(byTable)) console.log(`  ${table}: ${counts[table] || 0} rows`);
    console.log('Restore complete. Start the server normally; users sign in with their old passwords.');
    await sequelize.close();
})().catch(err => {
    console.error('Restore failed:', err.message);
    process.exit(1);
});
