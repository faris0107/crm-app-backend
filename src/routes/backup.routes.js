const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const router = express.Router();
const BackupService = require('../services/BackupService');
const { verifyToken, isSystemUser } = require('../middleware/auth.middleware');
const logger = require('../utils/logger');

/**
 * @swagger
 * /api/backup/download:
 *   get:
 *     summary: Download a full database backup (system admins only)
 *     tags: [Backup]
 */
router.get('/download', verifyToken, isSystemUser, (req, res) => {
    logger.info(`Backup downloaded by ${req.user.email}`);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename=${BackupService.fileName()}`);
    const stream = BackupService.createStream();
    stream.on('error', () => res.destroy());
    stream.pipe(res);
});

// Either the BACKUP_KEY secret (for an external daily cron) or a system admin's token
const allowBackupRun = (req, res, next) => {
    const key = process.env.BACKUP_KEY;
    const given = req.headers['x-backup-key'];
    if (key && typeof given === 'string' && given.length === key.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))) {
        return next();
    }

    const token = (req.headers.authorization || '').split(' ')[1];
    try {
        const user = jwt.verify(token, process.env.JWT_SECRET);
        if (!user.entity_id) {
            req.user = user;
            return next();
        }
    } catch (e) { /* fall through */ }
    return res.status(403).json({ message: 'Not allowed' });
};

/**
 * @swagger
 * /api/backup/run:
 *   post:
 *     summary: Email a backup to BACKUP_EMAIL now (X-Backup-Key header or system admin token)
 *     tags: [Backup]
 */
// Opening /run in a browser sends GET: explain instead of "Cannot GET"
router.get('/run', (req, res) => res.status(405).json({
    message: 'Use POST /api/backup/run with the X-Backup-Key header (e.g. from cron-job.org).'
}));

// Answers at once and builds/emails the backup in the background, so callers with a
// short timeout (cron-job.org allows 30 s) don't fail while the email is being sent.
let backupRunning = false;
router.post('/run', allowBackupRun, (req, res) => {
    if (backupRunning) return res.status(202).json({ started: false, message: 'A backup is already being sent' });
    backupRunning = true;
    res.status(202).json({ started: true, message: 'Backup started; it will be emailed to BACKUP_EMAIL' });
    BackupService.emailBackup()
        .then(result => logger.info(`Backup emailed: ${JSON.stringify(result)}`))
        .catch(error => logger.error('BACKUP RUN ERROR:', error.message))
        .finally(() => { backupRunning = false; });
});

module.exports = router;
