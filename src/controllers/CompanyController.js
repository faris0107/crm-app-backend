const { sequelize, Entity, User, Person, Status, Role, Timeline } = require('../models');
const { Op } = require('sequelize');
const bcrypt = require('bcryptjs');
const AuthService = require('../services/AuthService');

// Optional fields left empty are stored as NULL. They used to be saved as '', and the
// unique index then refused every second company without an email or mobile ("Validation error").
const blankToNull = (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v);

const FIELD_LABELS = { code: 'code', primary_email: 'email', primary_mobile: 'mobile number' };

/**
 * Codes, emails and mobiles stay unique across deleted companies too (database index),
 * so look at deleted ones as well and say which company holds the value.
 */
const findClash = async (fields, excludeId) => {
    for (const [field, value] of Object.entries(fields)) {
        if (!value) continue;
        const where = { [field]: value };
        if (excludeId) where.id = { [Op.ne]: excludeId };
        const other = await Entity.findOne({ where, attributes: ['id', 'name', 'is_deleted'] });
        if (other) {
            return {
                field,
                message: other.is_deleted
                    ? `The deleted company "${other.name}" already uses this ${FIELD_LABELS[field]}. Restore it from Deleted Companies, or use a different ${FIELD_LABELS[field]}.`
                    : `Company with this ${FIELD_LABELS[field]} already exists`,
            };
        }
    }
    return null;
};

// Last line of defence: turn a database unique error into a message people can act on
const companyError = (res, error) => {
    if (error.name === 'SequelizeUniqueConstraintError') {
        const field = error.errors?.[0]?.path;
        const label = FIELD_LABELS[field] || 'value';
        return res.status(400).json({ field, message: `Another company already uses this ${label}` });
    }
    return res.status(400).json({ message: error.message });
};

exports.createCompany = async (req, res) => {
    try {
        const { admin_name, admin_email, admin_password } = req.body;
        const name = blankToNull(req.body.name);
        const code = blankToNull(req.body.code);
        const primary_email = blankToNull(req.body.primary_email);
        const primary_mobile = blankToNull(req.body.primary_mobile);
        if (!name || !code) return res.status(400).json({ message: 'Company name and code are required' });

        // --- Uniqueness Checks (deleted companies included) ---
        const clash = await findClash({ code, primary_email, primary_mobile });
        if (clash) return res.status(400).json(clash);
        // -------------------------

        const adminEmail = AuthService.normalizeEmail(admin_email);
        if (!adminEmail || !admin_name) {
            return res.status(400).json({ message: 'Admin name and email are required' });
        }

        // If the admin already works in another company, link to that person's account
        // (same password) instead of creating an unrelated login
        const existingHash = await AuthService.findExistingPasswordHash(adminEmail);
        if (!existingHash && !admin_password) {
            return res.status(400).json({ message: 'Admin password is required' });
        }
        const hashedPassword = existingHash || await bcrypt.hash(admin_password, 10);

        // The admin's User ID: theirs if they already have one, required for a new person
        let adminLoginId;
        try {
            adminLoginId = await AuthService.resolveLoginId(adminEmail, req.body.admin_login_id, { isNewPerson: !existingHash });
        } catch (e) {
            return res.status(e.status || 400).json({ message: e.message, field: 'admin_login_id' });
        }

        // All-or-nothing: a failure part-way no longer leaves a half-created company
        const { entity, adminUser } = await sequelize.transaction(async (transaction) => {
            // 1. Create the Company (Entity)
            const entity = await Entity.create({ name, code, primary_email, primary_mobile }, { transaction });

            // 2. Seed Default Roles for this Company
            const companyRoles = [
                { name: 'ADMIN', description: 'Company overall administrator', is_system: false, entity_id: entity.id },
                { name: 'L1', description: 'Level 1 Manager', is_system: false, entity_id: entity.id },
                { name: 'L2', description: 'Level 2 Supervisor', is_system: false, entity_id: entity.id },
                { name: 'USER', description: 'Standard platform users', is_system: false, entity_id: entity.id }
            ];
            const createdRoles = {};
            for (const r of companyRoles) {
                const role = await Role.create(r, { transaction });
                createdRoles[r.name] = role.id;
            }

            // 3. Seed Default Statuses for this Company (the first is the default for new contacts)
            await Status.bulkCreate([
                { name: 'New Lead', color: '#10B981', entity_id: entity.id, sort_order: 1 },
                { name: 'In Progress', color: '#3B82F6', entity_id: entity.id, sort_order: 2 },
                { name: 'Following Up', color: '#F59E0B', entity_id: entity.id, sort_order: 3 },
                { name: 'Lost', color: '#EF4444', entity_id: entity.id, sort_order: 4 }
            ], { transaction });

            // Default lead sources (Referral, Walk-in, ...)
            await require('./LeadSourceController').seedDefaults(entity.id, transaction);
            await require('./MessageTemplateController').seedDefaults(entity.id, transaction);

            // 4. Create the Admin for this Company
            const adminUser = await User.create({
                email: adminEmail,
                login_id: adminLoginId,
                name: admin_name,
                password: hashedPassword,
                role_id: createdRoles['ADMIN'],
                entity_id: entity.id,
                active: true,
                created_by: req.user.id
            }, { transaction });

            // An existing person without a User ID gets the new one on all their companies
            await AuthService.applyLoginIdToPerson(adminEmail, adminLoginId, transaction);

            return { entity, adminUser };
        });

        res.status(201).json({
            message: existingHash
                ? `Company created. The admin already has an account in another company and signs in with ${adminLoginId ? `User ID "${adminLoginId}"` : 'their email'} and their existing password.`
                : `Company created. The admin signs in with User ID "${adminLoginId}".`,
            company: entity,
            admin: { id: adminUser.id, name: adminUser.name, email: adminUser.email, login_id: adminLoginId },
            linked_existing_account: !!existingHash
        });
    } catch (error) {
        companyError(res, error);
    }
};

exports.getCompanies = async (req, res) => {
    try {
        const { deleted } = req.query;
        let where = {};

        if (deleted === 'true') {
            where.is_deleted = true;
        } else {
            where.is_deleted = false;
        }

        const companies = await Entity.findAll({
            where,
            include: [{
                model: User,
                where: { role_id: { [Op.ne]: null } }, // Simplified check since we now use role_id
                attributes: ['id', 'name', 'email', 'mobile'],
                required: false
            }]
        });
        res.json(companies);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.updateCompany = async (req, res) => {
    try {
        const { id } = req.params;
        const entity = await Entity.findByPk(id);
        if (!entity) throw new Error('Company not found');

        // Only the company's own fields; empty optional fields become NULL
        const changes = {};
        for (const key of ['name', 'code', 'primary_email', 'primary_mobile', 'active']) {
            if (req.body[key] !== undefined) changes[key] = blankToNull(req.body[key]);
        }
        if (('name' in changes && !changes.name) || ('code' in changes && !changes.code)) {
            return res.status(400).json({ message: 'Company name and code are required' });
        }

        // --- Uniqueness Checks (deleted companies included) ---
        const clash = await findClash({
            code: changes.code, primary_email: changes.primary_email, primary_mobile: changes.primary_mobile,
        }, id);
        if (clash) return res.status(400).json(clash);
        // -------------------------

        await entity.update(changes);
        res.json(entity);
    } catch (error) {
        companyError(res, error);
    }
};

exports.deleteCompany = async (req, res) => {
    try {
        const entity = await Entity.findByPk(req.params.id);
        if (!entity) throw new Error('Company not found');

        // Note: In a production environment, you might want to use soft-delete (active: false)
        // or ensure all dependent data is handled. For now, we'll do a hard delete if allowed.

        await entity.update({ is_deleted: true });
        res.json({ message: 'Company deleted successfully (soft delete)' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.restoreCompany = async (req, res) => {
    try {
        const entity = await Entity.findOne({
            where: { id: req.params.id, is_deleted: true }
        });
        if (!entity) return res.status(404).json({ message: 'Deleted company not found' });

        await entity.update({ is_deleted: false, active: true });
        res.json({ message: 'Company restored successfully' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.getStats = async (req, res) => {
    try {
        // Exclude soft-deleted records. Users are counted as people (distinct emails),
        // since one person can have an account in several companies.
        const companyCount = await Entity.count({ where: { is_deleted: false } });
        const userCount = await User.count({ where: { is_deleted: false }, distinct: true, col: 'email' });
        const contactCount = await Person.count({ where: { is_deleted: false } });

        res.json({
            companies: companyCount,
            users: userCount,
            contacts: contactCount
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
