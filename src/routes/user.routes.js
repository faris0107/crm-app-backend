const express = require('express');
const router = express.Router();
const UserController = require('../controllers/UserController');
const { verifyToken, isAdmin, isStaffOrAdmin } = require('../middleware/auth.middleware');
const { scopeToTenant } = require('../middleware/tenant.middleware');

router.use(verifyToken);
router.use(scopeToTenant);

router.get('/', isStaffOrAdmin, UserController.getUsers);
// Only people who can add users (system admin, ADMIN, L1) may run these lookups
const canAddUsers = (req, res, next) =>
    (!req.user.entity_id || ['ADMIN', 'L1'].includes(req.user.role))
        ? next()
        : res.status(403).json({ message: 'Not allowed' });
router.get('/login-id-check', canAddUsers, UserController.checkLoginId);
router.get('/person-lookup', canAddUsers, UserController.lookupPerson);
router.post('/', isStaffOrAdmin, UserController.addUser);
router.put('/:id', isStaffOrAdmin, UserController.updateUser);
router.delete('/:id', isAdmin, UserController.deleteUser);
router.post('/:id/restore', isAdmin, UserController.restoreUser);

module.exports = router;
