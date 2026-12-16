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

router.post('/run', allowBackupRun, async (req, res) => {
    try {
        const result = await BackupService.emailBackup();
        logger.info(`Backup emailed: ${JSON.stringify(result)}`);
        res.json(result);
    } catch (error) {
        logger.error('BACKUP RUN ERROR:', error.message);
        res.status(500).json({ message: error.message });
    }
});

module.exports = router;
