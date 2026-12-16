/**
 * Saves a full backup of the database configured in .env to a file.
 *
 *   node scripts/backup.js [output-folder]
 *
 * The file can be restored with scripts/restore.js.
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { sequelize } = require('../src/models');
const BackupService = require('../src/services/BackupService');

(async () => {
    const folder = path.resolve(process.argv[2] || path.join(__dirname, '..', 'backups'));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, BackupService.fileName());

    await sequelize.authenticate();
    await pipeline(BackupService.createStream(), fs.createWriteStream(file));
    const sizeMb = (fs.statSync(file).size / 1024 / 1024).toFixed(2);
    console.log(`Backup saved: ${file} (${sizeMb} MB)`);
    await sequelize.close();
})().catch(err => {
    console.error('Backup failed:', err.message);
    process.exit(1);
});
