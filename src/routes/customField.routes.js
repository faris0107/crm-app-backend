const express = require('express');
const router = express.Router();
const C = require('../controllers/CustomFieldController');
const { verifyToken, isAdmin } = require('../middleware/auth.middleware');
const { scopeToTenant } = require('../middleware/tenant.middleware');

router.use(verifyToken);
router.use(scopeToTenant);

// Everyone in the company reads them; only admins change them
router.get('/', C.getFields);
router.post('/', isAdmin, C.createField);
router.put('/:id', isAdmin, C.updateField);
router.delete('/:id', isAdmin, C.deleteField);

module.exports = router;
