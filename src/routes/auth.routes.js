const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const AuthController = require('../controllers/AuthController');
const { validate } = require('../middleware/validator.middleware');
const { verifyToken } = require('../middleware/auth.middleware');

/**
 * @swagger
 * /api/auth/verify-entity:
 *   post:
 *     summary: Verify organization code
 *     tags: [Authentication]
 */
router.post('/verify-entity', [
    body('code').notEmpty().withMessage('Entity code is required').trim(),
    validate
], AuthController.verifyEntity);

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Login with User ID (or email) and password
 *     tags: [Authentication]
 */
router.post('/login', [
    body().custom(b => !!String(b.login || b.email || '').trim()).withMessage('User ID or email is required'),
    body('password').notEmpty().withMessage('Password is required'),
    validate
], AuthController.login);

/**
 * @swagger
 * /api/auth/google-login:
 *   post:
 *     summary: Login with Google ID Token
 *     tags: [Authentication]
 */
router.post('/google-login', AuthController.googleLogin);

router.post('/request-otp', [
    body('email').trim().toLowerCase().isEmail().withMessage('Valid email is required'),
    validate
], AuthController.requestOTP);

/**
 * @swagger
 * /api/auth/verify-otp:
 *   post:
 *     summary: Verify OTP and get JWT tokens
 *     tags: [Authentication]
 */
router.post('/verify-otp', [
    body('email').trim().toLowerCase().isEmail().withMessage('Valid email is required'),
    body('otp').isLength({ min: 6, max: 6 }).withMessage('OTP must be 6 digits'),
    validate
], AuthController.verifyOTP);

/**
 * @swagger
 * /api/auth/refresh-token:
 *   post:
 *     summary: Refresh expired access token
 *     tags: [Authentication]
 */
router.post('/refresh-token', AuthController.refreshToken);
router.post('/logout', AuthController.logout);

router.post('/change-password', verifyToken, AuthController.changePassword);

// Multi-company: list the signed-in person's companies, and switch between them
router.get('/companies', verifyToken, AuthController.getMyCompanies);
router.post('/switch-company', verifyToken, AuthController.switchCompany);
router.post('/forgot-password/request', AuthController.forgotPasswordRequest);
router.post('/forgot-password/reset', AuthController.forgotPasswordReset);

module.exports = router;
