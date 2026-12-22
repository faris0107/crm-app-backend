const express = require('express');
const router = express.Router();
const LeadSourceController = require('../controllers/LeadSourceController');
const { verifyToken, isAdmin } = require('../middleware/auth.middleware');
const { scopeToTenant } = require('../middleware/tenant.middleware');

router.use(verifyToken);
router.use(scopeToTenant);

/**
 * @swagger
 * /api/lead-sources:
 *   get:
 *     summary: Lead sources of the company (all=true includes switched-off ones)
 *     tags: [CRM]
 */
router.get('/', LeadSourceController.getLeadSources);
router.post('/', isAdmin, LeadSourceController.createLeadSource);
router.put('/:id', isAdmin, LeadSourceController.updateLeadSource);
router.delete('/:id', isAdmin, LeadSourceController.deleteLeadSource);

module.exports = router;
