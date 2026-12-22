const express = require('express');
const router = express.Router();
const C = require('../controllers/MessageTemplateController');
const { verifyToken, isAdmin } = require('../middleware/auth.middleware');
const { scopeToTenant } = require('../middleware/tenant.middleware');

router.use(verifyToken);
router.use(scopeToTenant);

// Everyone in the company reads them; only admins change them
router.get('/', C.getTemplates);
router.post('/', isAdmin, C.createTemplate);
router.put('/:id', isAdmin, C.updateTemplate);
router.delete('/:id', isAdmin, C.deleteTemplate);

module.exports = router;
