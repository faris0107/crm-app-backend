const zlib = require('zlib');
const { PassThrough } = require('stream');
const { sequelize, Entity, Role, User, Status, Person, Timeline } = require('../models');
const MailService = require('./MailService');
const logger = require('../utils/logger');

// Restore order matters (companies before their users, contacts before timelines)
const MODELS = [Entity, Role, User, Status, Person, Timeline];
const PAGE_SIZE = 2000;
const FORMAT = 'crm-backup-v1';
// Gmail and most providers reject attachments over 25 MB
const MAX_EMAIL_BYTES = 20 * 1024 * 1024;

// Never put live session tokens in a backup file
const OMIT = { [User.getTableName()]: ['refresh_token'] };

/**
 * Backup file: gzip of newline-delimited JSON.
 *   line 1:  {"format":"crm-backup-v1","created_at":"...","tables":["Entities",...]}
 *   then:    {"t":"<table>","r":{...row}} per row
 * Rows are read in pages by primary key, so memory stays small even with 100k+ contacts.
 */
class BackupService {
    fileName(date = new Date()) {
        return `crm-backup-${date.toISOString().slice(0, 10)}.ndjson.gz`;
    }

    /** Returns a readable stream of the gzipped backup. */
    createStream() {
        const out = new PassThrough();
        const gzip = zlib.createGzip();
        gzip.pipe(out);

        (async () => {
            const tables = MODELS.map(m => m.getTableName());
            gzip.write(JSON.stringify({ format: FORMAT, created_at: new Date().toISOString(), tables }) + '\n');

            for (const model of MODELS) {
                const table = model.getTableName();
                const omit = OMIT[table] || [];
                // MariaDB returns JSON columns as text; store real JSON values in the file
                const jsonColumns = Object.values(model.rawAttributes)
                    .filter(a => a.type?.key === 'JSON').map(a => a.field);
                let lastId = '';
                for (;;) {
                    const rows = await sequelize.query(
                        `SELECT * FROM \`${table}\` WHERE id > ? ORDER BY id LIMIT ${PAGE_SIZE}`,
                        { replacements: [lastId], type: sequelize.QueryTypes.SELECT }
                    );
                    if (rows.length === 0) break;
                    for (const row of rows) {
                        for (const key of omit) delete row[key];
                        for (const col of jsonColumns) {
                            if (typeof row[col] === 'string') {
                                try { row[col] = JSON.parse(row[col]); } catch (e) { /* keep as is */ }
                            }
                        }
                        const ok = gzip.write(JSON.stringify({ t: table, r: row }) + '\n');
                        if (!ok) await new Promise(resolve => gzip.once('drain', resolve));
                    }
                    lastId = rows[rows.length - 1].id;
                    if (rows.length < PAGE_SIZE) break;
                }
            }
            gzip.end();
        })().catch(err => {
            logger.error('BACKUP FAILED:', err.stack || err.message);
            out.destroy(err);
        });

        return out;
    }

    async createBuffer() {
        const chunks = [];
        for await (const chunk of this.createStream()) chunks.push(chunk);
        return Buffer.concat(chunks);
    }

    /** Emails today's backup to BACKUP_EMAIL. Returns a short summary. */
    async emailBackup() {
        const to = process.env.BACKUP_EMAIL;
        if (!to) throw new Error('BACKUP_EMAIL is not set on the server');
        if (!MailService.isConfigured) throw new Error('Email is not configured on the server (SMTP_* settings)');

        const buffer = await this.createBuffer();
        const name = this.fileName();
        const sizeMb = (buffer.length / 1024 / 1024).toFixed(1);

        if (buffer.length > MAX_EMAIL_BYTES) {
            await MailService.send({
                to,
                subject: `CRM backup ${name}: too large to email (${sizeMb} MB)`,
                text: 'The backup is too large to attach. Download it from the app instead (Profile → Download Backup, system admin only).'
            });
            return { emailed: false, size_mb: sizeMb, reason: 'too_large' };
        }

        await MailService.send({
            to,
            subject: `CRM backup ${name} (${sizeMb} MB)`,
            text: 'Attached is the daily backup of the CRM database. Keep it somewhere safe.\n\nTo restore it into an empty database, run on a computer with the backend code:\n  node scripts/restore.js <file>',
            attachments: [{ filename: name, content: buffer, contentType: 'application/gzip' }]
        });
        return { emailed: true, size_mb: sizeMb, file: name };
    }

    /**
     * Daily email while the server is running. Render's free plan sleeps idle servers,
     * so also call POST /api/backup/run from an external daily cron (see README).
     */
    startSchedule() {
        if (!process.env.BACKUP_EMAIL || !MailService.isConfigured) return;
        const hourUtc = parseInt(process.env.BACKUP_HOUR_UTC || '20', 10); // 20:00 UTC = 01:30 IST
        let lastRunDay = null;

        const tick = async () => {
            const now = new Date();
            const day = now.toISOString().slice(0, 10);
            if (now.getUTCHours() !== hourUtc || lastRunDay === day) return;
            lastRunDay = day;
            try {
                const result = await this.emailBackup();
                logger.info(`Daily backup: ${JSON.stringify(result)}`);
            } catch (err) {
                logger.error('Daily backup failed:', err.message);
            }
        };

        setInterval(tick, 10 * 60 * 1000).unref();
        console.log(`🗄️  Daily backup email scheduled at ${hourUtc}:00 UTC`);
    }
}

const instance = new BackupService();
instance.FORMAT = FORMAT;
instance.MODELS = MODELS;

module.exports = instance;
