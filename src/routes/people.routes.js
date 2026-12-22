const express = require('express');
const router = express.Router();
const PeopleController = require('../controllers/PeopleController');
const { verifyToken } = require('../middleware/auth.middleware');
const { scopeToTenant } = require('../middleware/tenant.middleware');
const multer = require('multer');
const upload = multer({ dest: 'uploads/', limits: { fileSize: 25 * 1024 * 1024 } });

router.use(verifyToken);
router.use(scopeToTenant);

/**
 * @swagger
 * /api/people:
 *   get:
 *     summary: List all contacts for the entity
 *     tags: [CRM]
 *   post:
 *     summary: Create a new contact
 *     tags: [CRM]
 */
router.get('/', PeopleController.getPeople);
router.post('/', PeopleController.createPerson);

/**
 * @swagger
 * /api/people/{id}:
 *   get:
 *     summary: Get detailed contact information with timeline
 *     tags: [CRM]
 *   put:
 *     summary: Update contact details (RBAC restricted)
 *     tags: [CRM]
 */
// Bulk operations (these fixed paths must come before /:id)
router.get('/download-template', PeopleController.downloadTemplate);
router.post('/bulk-upload', upload.single('file'), PeopleController.bulkUpload);
router.get('/import-jobs/:jobId', PeopleController.getImportJob);
router.post('/bulk-assign', PeopleController.bulkAssign);
router.get('/export', PeopleController.exportPeople);
router.get('/filter-options', PeopleController.getFilterOptions);
router.get('/team-stats', PeopleController.getTeamStats);
router.get('/report', PeopleController.getReport);
router.post('/bulk-create', PeopleController.bulkCreateFromPhone);
router.get('/activity', PeopleController.getActivity);
router.get('/reminders', PeopleController.getReminders);

router.get('/:id', PeopleController.getPerson);
router.put('/:id', PeopleController.updatePerson);
router.delete('/:id', PeopleController.deletePerson);
router.post('/:id/restore', PeopleController.restorePerson);
router.post('/:id/notes', PeopleController.addNote);
router.post('/:id/call', PeopleController.logCall);
router.delete('/:id/notes/:noteId', PeopleController.deleteNote);

module.exports = router;
