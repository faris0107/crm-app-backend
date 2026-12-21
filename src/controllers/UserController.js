const { sequelize, User, Role, Person } = require('../models');
const { Op } = require('sequelize');
const bcrypt = require('bcryptjs');
const AuthService = require('../services/AuthService');

/** A role may only be given out in its own company (system roles have entity_id null) */
const roleBelongsTo = (role, entityId) => !role.entity_id || role.entity_id === entityId;

/** A manager (parent) must be an active user in the same company */
const findParentInCompany = (parentId, entityId) => User.findOne({
    where: { id: parentId, entity_id: entityId, is_deleted: false },
    include: [Role]
});

/** Error response; field errors (e.g. login_id) tell the app which input to mark */
const sendError = (res, error) => res.status(error.status || 400).json({
    message: error.message,
    ...(error.field ? { field: error.field } : {})
});

/**
 * Live checks for the Add / Edit User form (callers who can add users only).
 * GET /users/login-id-check?login_id=ravi01&email=ravi@x.com
 *   -> { status: 'available' | 'taken' | 'own' | 'invalid', message }
 * GET /users/person-lookup?email=ravi@x.com
 *   -> { exists, login_id, name }  (the person may already work in another company)
 */
exports.checkLoginId = async (req, res) => {
    try {
        const loginId = AuthService.normalizeLoginId(req.query.login_id);
        const email = AuthService.normalizeEmail(req.query.email || '');
        const formatError = AuthService.loginIdFormatError(loginId);
        if (formatError) return res.json({ status: 'invalid', message: formatError });

        const owner = await AuthService.loginIdOwner(loginId);
        if (!owner) return res.json({ status: 'available', message: 'User ID is available' });
        if (email && owner.email === email) return res.json({ status: 'own', message: 'This is the person\'s current User ID' });
        return res.json({ status: 'taken', message: `User ID "${loginId}" is already taken` });
    } catch (error) {
        sendError(res, error);
    }
};

exports.lookupPerson = async (req, res) => {
    try {
        const email = AuthService.normalizeEmail(req.query.email || '');
        if (!email || !email.includes('@')) return res.json({ exists: false });
        const row = await User.findOne({
            where: { email, is_deleted: false },
            attributes: ['name', 'login_id'],
            order: [['login_id', 'DESC']]
        });
        if (!row) return res.json({ exists: false });
        const loginId = row.login_id || await AuthService.loginIdOfEmail(email);
        res.json({ exists: true, name: row.name, login_id: loginId || null });
    } catch (error) {
        sendError(res, error);
    }
};

exports.addUser = async (req, res) => {
    try {
        const { name, role_id, entity_id, password, user_code, mobile, parent_id } = req.body;
        const email = AuthService.normalizeEmail(req.body.email);

        // Company users can only add users to their own company
        const targetEntityId = req.user.entity_id ? req.user.entity_id : (entity_id || req.user.activeEntityId);
        if (!targetEntityId) {
            return res.status(400).json({ message: 'Select a company before adding users' });
        }

        // --- Uniqueness Checks (Scoped to Company) ---
        const existingEmail = await User.findOne({ where: { email, entity_id: targetEntityId, is_deleted: false } });
        if (existingEmail) return res.status(400).json({ message: 'User with this email already exists in this company' });

        if (mobile) {
            const existingMobile = await User.findOne({ where: { mobile, entity_id: targetEntityId, is_deleted: false } });
            if (existingMobile) return res.status(400).json({ message: 'User with this mobile number already exists in this company' });
        }

        if (name) {
            const existingName = await User.findOne({ where: { name, entity_id: targetEntityId, is_deleted: false } });
            if (existingName) return res.status(400).json({ message: 'User with this name already exists in this company' });
        }
        // -------------------------

        // --- Role Hierarchy Check ---
        const targetRole = await Role.findByPk(role_id);
        if (!targetRole || !roleBelongsTo(targetRole, targetEntityId)) {
            return res.status(400).json({ message: 'Invalid role' });
        }
        if (targetRole.name === 'SUPERADMIN') {
            return res.status(403).json({ message: 'System roles cannot be assigned to company users' });
        }

        const currentUserRole = req.user.role;
        const isSystem = !req.user.entity_id;
        let finalParentId = parent_id;

        if (!isSystem) {
            if (currentUserRole === 'ADMIN') {
                if (targetRole.name === 'ADMIN') {
                    // A company admin can add a fellow admin for the same company
                    finalParentId = null;
                } else if (targetRole.name === 'L1') {
                    finalParentId = req.user.id;
                } else if (targetRole.name === 'L2') {
                    if (!finalParentId) {
                        return res.status(400).json({ message: 'An L2 Supervisor must be assigned to an L1 Manager' });
                    }
                    const parent = await findParentInCompany(finalParentId, targetEntityId);
                    if (!parent || parent.Role?.name !== 'L1') {
                         return res.status(400).json({ message: 'L2 Supervisor must report to an L1 Manager' });
                    }
                } else {
                    return res.status(403).json({ message: 'Admins can only create Admin, L1 or L2 users' });
                }
            } else if (currentUserRole === 'L1') {
                if (targetRole.name !== 'L2') {
                    return res.status(403).json({ message: 'L1 Managers can only create L2 Supervisors' });
                }
                finalParentId = req.user.id;
            } else {
                return res.status(403).json({ message: 'Insufficient permissions to create members at this level' });
            }
        } else {
            // --- Superadmin Hierarchy Rule ---
            if (targetRole.name === 'L1') {
                if (!finalParentId) {
                    return res.status(400).json({ message: 'An L1 Manager must be assigned to an Admin' });
                }
                const parent = await findParentInCompany(finalParentId, targetEntityId);
                if (!parent || parent.Role?.name !== 'ADMIN') {
                    return res.status(400).json({ message: 'L1 Manager must report to an Admin' });
                }
            } else if (targetRole.name === 'L2') {
                if (!finalParentId) {
                    return res.status(400).json({ message: 'An L2 Supervisor must be assigned to an L1 Manager' });
                }
                const parent = await findParentInCompany(finalParentId, targetEntityId);
                if (!parent || parent.Role?.name !== 'L1') {
                    return res.status(400).json({ message: 'L2 Supervisor must report to an L1 Manager' });
                }
            } else if (targetRole.name === 'ADMIN') {
                finalParentId = null;
            }
        }
        // ----------------------------

        // Same person already in another company: link to that account by reusing
        // their password, so they sign in as before and can switch companies.
        // The password typed here is ignored, so this admin never learns it.
        const existingHash = await AuthService.findExistingPasswordHash(email);
        let hashedPassword = existingHash;
        if (!existingHash && password) {
            hashedPassword = await bcrypt.hash(password, 10);
        }

        // User ID belongs to the person: reuse theirs, or require one for a new person
        const isNewPerson = !(await User.count({ where: { email, is_deleted: false } }));
        const loginId = await AuthService.resolveLoginId(email, req.body.login_id, { isNewPerson });

        const user = await User.create({
            email,
            login_id: loginId,
            name,
            role_id,
            user_code: user_code || null,
            mobile: mobile || null,
            password: hashedPassword,
            entity_id: targetEntityId,
            parent_id: finalParentId,
            created_by: req.user.id
        });

        // Don't return password in response
        const userJson = user.toJSON();
        delete userJson.password;
        delete userJson.refresh_token;

        // An existing person who had no User ID yet gets it on all their companies
        await AuthService.applyLoginIdToPerson(email, loginId);

        if (existingHash) {
            userJson.linked_existing_account = true;
            userJson.message = loginId
                ? `This person already has an account in another company. They sign in with User ID "${loginId}" and their existing password, then switch to this company.`
                : 'This person already has an account in another company. They can sign in with their existing password and switch to this company.';
        }

        res.status(201).json(userJson);
    } catch (error) {
        console.error('[USER CONTROLLER] Error adding user:', error.message);
        sendError(res, error);
    }
};

exports.getUsers = async (req, res) => {
    try {
        const { deleted, inactive, parent_id, role } = req.query;
        let where = { ...req.tenantFilter };

        // Soft delete filter: show deleted only if explicitly requested, otherwise hide them
        if (deleted === 'true') {
            where.is_deleted = true;
        } else {
            where.is_deleted = false;
        }

        // Active filter: if inactive=true, show only inactive. If all=true, show both.
        // Default: show only active
        if (inactive === 'true') {
            where.active = false;
        }

        // --- Hierarchical Filtering ---
        if (parent_id === 'null') {
            where.parent_id = null;
        } else if (parent_id) {
            where.parent_id = parent_id;
        }
        // ------------------------------

        const roleWhere = (req.user.role === 'SUPERADMIN' && req.user.activeEntityId)
            ? { name: { [Op.not]: 'SUPERADMIN' } }
            : {};

        if (role) roleWhere.name = role;

        const users = await User.findAll({
            where,
            attributes: ['id', 'name', 'role_id', 'email', 'login_id', 'user_code', 'active', 'is_deleted', 'parent_id', 'entity_id', 'createdAt', 'updatedAt'],
            include: [
                {
                    model: Role,
                    as: 'Role',
                    where: roleWhere,
                    attributes: ['name'],
                    required: true
                },
                {
                    model: User,
                    as: 'Parent',
                    attributes: ['id', 'name']
                },
                {
                    model: User,
                    as: 'Creator',
                    attributes: ['id', 'name']
                },
                {
                    model: User,
                    as: 'Updater',
                    attributes: ['id', 'name']
                }
            ]
        });
        res.json(users);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.updateUser = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, role_id, entity_id, password, user_code, mobile, parent_id } = req.body;
        const email = req.body.email ? AuthService.normalizeEmail(req.body.email) : undefined;

        // Load the user first, scoped to the caller's company (was unscoped, and was read
        // before being loaded, which crashed every edit that didn't send entity_id)
        const user = await User.findOne({
            where: { id, ...req.tenantFilter, is_deleted: false },
            include: [{ model: Role, attributes: ['name'] }]
        });
        if (!user) return res.status(404).json({ message: 'User not found' });

        // Only a system admin can move a user to another company
        const targetEntityId = (!req.user.entity_id && entity_id !== undefined) ? entity_id : user.entity_id;

        // --- Uniqueness Checks (Scoped to Company) ---
        if (email) {
            const existingEmail = await User.findOne({
                where: { email, entity_id: targetEntityId, is_deleted: false, id: { [Op.ne]: id } }
            });
            if (existingEmail) return res.status(400).json({ message: 'User with this email already exists in this company' });
        }

        if (mobile) {
            const existingMobile = await User.findOne({
                where: { mobile, entity_id: targetEntityId, is_deleted: false, id: { [Op.ne]: id } }
            });
            if (existingMobile) return res.status(400).json({ message: 'User with this mobile number already exists in this company' });
        }

        if (name) {
            const existingName = await User.findOne({
                where: { name, entity_id: targetEntityId, is_deleted: false, id: { [Op.ne]: id } }
            });
            if (existingName) return res.status(400).json({ message: 'User with this name already exists in this company' });
        }
        // -------------------------

        const currentUserRole = req.user.role;
        const isSystem = !req.user.entity_id;
        let finalParentId = parent_id !== undefined ? parent_id : user.parent_id;

        // --- Permission Check for Target User ---
        if (!isSystem) {
            if (currentUserRole === 'ADMIN') {
                if (!['ADMIN', 'L1', 'L2'].includes(user.Role.name)) {
                    return res.status(403).json({ message: 'Admins can only edit Admin, L1 or L2 users' });
                }
            } else if (currentUserRole === 'L1') {
                if (user.Role.name !== 'L2') {
                    return res.status(403).json({ message: 'L1 Managers can only edit L2 Supervisors' });
                }
            } else {
                return res.status(403).json({ message: 'Insufficient permissions to edit users' });
            }
        }
        // ----------------------------------------

        // --- Role Hierarchy Check ---
        if (role_id) {
            const targetRole = await Role.findByPk(role_id);
            if (!targetRole || !roleBelongsTo(targetRole, targetEntityId) || targetRole.name === 'SUPERADMIN') {
                return res.status(400).json({ message: 'Invalid role' });
            }

            if (!isSystem) {
                if (currentUserRole === 'ADMIN') {
                    if (String(user.id) === String(req.user.id) && targetRole.name !== 'ADMIN') {
                        return res.status(400).json({ message: 'You cannot remove your own Admin role' });
                    }
                    if (targetRole.name === 'ADMIN') {
                        finalParentId = null;
                    } else if (targetRole.name === 'L1') {
                        // e.g. an admin moved down to L1: report to the admin making the change
                        if (!finalParentId) finalParentId = req.user.id;
                    } else if (targetRole.name === 'L2') {
                        if (!finalParentId) {
                            return res.status(400).json({ message: 'An L2 Supervisor must be assigned to an L1 Manager' });
                        }
                        const parent = await findParentInCompany(finalParentId, targetEntityId);
                        if (!parent || parent.Role?.name !== 'L1') {
                             return res.status(400).json({ message: 'L2 Supervisor must report to an L1 Manager' });
                        }
                    } else if (targetRole.name !== 'L1') {
                        return res.status(403).json({ message: 'Admins can only assign Admin, L1 or L2 roles' });
                    }
                } else if (currentUserRole === 'L1') {
                    if (targetRole.name !== 'L2') {
                        return res.status(403).json({ message: 'L1 Managers can only assign L2 Supervisors' });
                    }
                    finalParentId = req.user.id;
                }
            } else {
                if (targetRole.name === 'ADMIN') finalParentId = null;
            }
        }
        // ----------------------------

        // --- People who report to this user ---
        // L2s report to an L1 and L1s report to an Admin. When this user stops being that
        // role (e.g. an L1 made Admin) or moves company, their team needs a new manager
        // of the same role, chosen by the editor (reassign_reports_to).
        let reassignTo = null;
        const oldRoleName = user.Role?.name;
        if (['ADMIN', 'L1'].includes(oldRoleName)) {
            const newRole = role_id ? await Role.findByPk(role_id, { attributes: ['name'] }) : null;
            const leavesRole = (newRole && newRole.name !== oldRoleName) || targetEntityId !== user.entity_id;
            if (leavesRole) {
                const reports = await User.findAll({
                    where: { parent_id: user.id, entity_id: user.entity_id, is_deleted: false },
                    attributes: ['id', 'name'],
                    order: [['name', 'ASC']]
                });
                if (reports.length > 0) {
                    const parentRole = oldRoleName;
                    const reportRole = oldRoleName === 'L1' ? 'L2 Supervisor' : 'L1 Manager';
                    const managerRole = oldRoleName === 'L1' ? 'L1 Manager' : 'Admin';
                    const newParentId = req.body.reassign_reports_to;
                    if (!newParentId) {
                        return res.status(409).json({
                            code: 'REASSIGN_REPORTS',
                            parent_role: parentRole,
                            entity_id: user.entity_id,
                            reports: reports.map(r => ({ id: r.id, name: r.name })),
                            message: `${reports.length} ${reportRole}${reports.length === 1 ? ' reports' : 's report'} to ${user.name}. Choose another ${managerRole} for them.`
                        });
                    }
                    const newParent = await findParentInCompany(newParentId, user.entity_id);
                    if (!newParent || String(newParent.id) === String(user.id) || newParent.Role?.name !== parentRole) {
                        return res.status(400).json({ message: `Please choose another ${managerRole} in this company` });
                    }
                    // An Admin may only hand L2s to an L1 of their own team
                    if (!isSystem && currentUserRole === 'ADMIN' && parentRole === 'L1'
                        && String(newParent.parent_id) !== String(req.user.id)) {
                        return res.status(403).json({ message: 'Choose one of your own L1 Managers' });
                    }
                    reassignTo = newParent.id;
                }
            }
        }
        // ----------------------------

        const updateData = {
            email,
            name,
            role_id,
            user_code: user_code === '' ? null : (user_code || user.user_code),
            mobile: mobile === '' ? null : (mobile || user.mobile),
            parent_id: finalParentId,
            updated_by: req.user.id
        };

        // Only SuperAdmin can change entity_id
        if (!req.user.entity_id && entity_id !== undefined) {
            updateData.entity_id = entity_id;
        }

        // --- Password & multi-company linking ---
        const finalEmail = email || user.email;
        const otherAccounts = await User.count({
            where: { email: finalEmail, is_deleted: false, id: { [Op.ne]: user.id } }
        });

        // --- User ID (one per person, shared by all their companies) ---
        const requestedLoginId = AuthService.normalizeLoginId(req.body.login_id);
        let loginIdForPerson = null; // set on every row of the person after saving
        if (email && email !== user.email) {
            // Moved to another email: take that person's ID (or the one given)
            updateData.login_id = await AuthService.resolveLoginId(finalEmail, requestedLoginId, { isNewPerson: false });
        } else if (requestedLoginId && requestedLoginId !== user.login_id) {
            if (user.login_id && otherAccounts > 0 && !isSystem) {
                return res.status(403).json({
                    field: 'login_id',
                    message: 'This person signs in to more than one company, so only a system admin can change their User ID.'
                });
            }
            const formatError = AuthService.loginIdFormatError(requestedLoginId);
            if (formatError) return res.status(400).json({ field: 'login_id', message: formatError });
            const owner = await AuthService.loginIdOwner(requestedLoginId);
            if (owner && owner.email !== finalEmail) {
                return res.status(409).json({ field: 'login_id', message: `User ID "${requestedLoginId}" is already taken. Please choose another.` });
            }
            loginIdForPerson = requestedLoginId;
        }

        if (otherAccounts > 0) {
            if (password) {
                if (!isSystem) {
                    return res.status(403).json({
                        message: 'This person signs in to more than one company, so only they can change their password (via Forgot Password).'
                    });
                }
                // System admin: one password for all of the person's accounts
                await User.update(
                    { password: await bcrypt.hash(password, 10) },
                    { where: { email: finalEmail, is_deleted: false } }
                );
            } else if (email && email !== user.email) {
                // Email changed to someone who already has accounts: link by reusing their password
                updateData.password = await AuthService.findExistingPasswordHash(finalEmail, user.id);
            }
        } else if (password) {
            updateData.password = await bcrypt.hash(password, 10);
        }

        await sequelize.transaction(async (transaction) => {
            if (reassignTo) {
                await User.update(
                    { parent_id: reassignTo, updated_by: req.user.id },
                    { where: { parent_id: user.id, entity_id: user.entity_id, is_deleted: false }, transaction }
                );
            }
            await user.update(updateData, { transaction });
        });
        await AuthService.applyLoginIdToPerson(finalEmail, loginIdForPerson);

        res.json({ message: 'User updated successfully' });
    } catch (error) {
        console.error('[USER CONTROLLER] Error updating user:', error.message);
        sendError(res, error);
    }
};

exports.restoreUser = async (req, res) => {
    try {
        const { id } = req.params;
        const user = await User.findOne({
            where: { id, ...req.tenantFilter, is_deleted: true },
            include: [{ model: Role, attributes: ['name'] }]
        });
        if (!user) return res.status(404).json({ message: 'Deleted user not found' });

        // --- Role Hierarchy Check ---
        const currentUserRole = req.user.role;
        const isSystem = !req.user.entity_id;

        if (!isSystem) {
            if (currentUserRole === 'ADMIN') {
                if (!['L1', 'L2'].includes(user.Role.name)) {
                    return res.status(403).json({ message: 'Admins can only restore L1 or L2 users' });
                }
            } else if (currentUserRole === 'L1') {
                if (user.Role.name !== 'L2') {
                    return res.status(403).json({ message: 'L1 Managers can only restore L2 Supervisors' });
                }
            } else {
                return res.status(403).json({ message: 'Insufficient permissions' });
            }
        }
        // ----------------------------

        const strippedEmail = user.email.replace(/_del_\d+$/, '');
        const strippedMobile = user.mobile ? user.mobile.replace(/_del_\d+$/, '') : null;
        const strippedUserCode = user.user_code ? user.user_code.replace(/_del_\d+$/, '') : null;
        
        const existingEmail = await User.findOne({ where: { email: strippedEmail, entity_id: user.entity_id, is_deleted: false } });
        if (existingEmail) return res.status(400).json({ message: 'Cannot restore: Email is already in use by an active user in this company.' });
        
        if (strippedMobile) {
            const existingMobile = await User.findOne({ where: { mobile: strippedMobile, entity_id: user.entity_id, is_deleted: false } });
            if (existingMobile) return res.status(400).json({ message: 'Cannot restore: Mobile number is already in use by an active user in this company.' });
        }

        await user.update({ 
            is_deleted: false, 
            active: true,
            email: strippedEmail,
            mobile: strippedMobile,
            user_code: strippedUserCode
        });
        res.json({ message: 'User restored successfully' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.deleteUser = async (req, res) => {
    try {
        const { id } = req.params;
        if (id === req.user.id) {
            return res.status(400).json({ message: 'You cannot delete yourself' });
        }

        const user = await User.findOne({
            where: { id, ...req.tenantFilter },
            include: [{ model: Role, attributes: ['name'] }]
        });
        if (!user) return res.status(404).json({ message: 'User not found' });

        // --- Hierarchy Protection Check ---
        const roleName = user.Role?.name;

        if (roleName === 'ADMIN') {
            const hasL1 = await User.findOne({ where: { parent_id: id, is_deleted: false } });
            if (hasL1) {
                return res.status(400).json({
                    message: "You can't delete this Admin because there are L1 Managers under them. Please delete all L1 Managers first."
                });
            }
        } else if (roleName === 'L1') {
            const hasL2 = await User.findOne({ where: { parent_id: id, is_deleted: false } });
            if (hasL2) {
                return res.status(400).json({
                    message: "You can't delete this L1 Manager because there are L2 Supervisors under them. Please delete all L2 Supervisors first."
                });
            }
        } else if (roleName === 'L2') {
            const hasContacts = await Person.findOne({ where: { assigned_to: id, is_deleted: false } });
            if (hasContacts) {
                return res.status(400).json({
                    message: "You can't delete this L2 Supervisor because there are Contacts assigned to them. Please re-assign or delete those Contacts first."
                });
            }
        }
        // ---------------------------------

        // --- Role Hierarchy Check ---
        const currentUserRole = req.user.role;
        const isSystem = !req.user.entity_id;

        if (!isSystem) {
            if (currentUserRole === 'ADMIN') {
                if (!['L1', 'L2'].includes(user.Role.name)) {
                    return res.status(403).json({ message: 'Admins can only delete L1 or L2 users' });
                }
            } else if (currentUserRole === 'L1') {
                if (user.Role.name !== 'L2') {
                    return res.status(403).json({ message: 'L1 Managers can only delete L2 Supervisors' });
                }
            } else {
                return res.status(403).json({ message: 'Insufficient permissions to delete users' });
            }
        }
        // ----------------------------

        const timestamp = Date.now();
        await user.update({ 
            is_deleted: true,
            email: `${user.email}_del_${timestamp}`,
            mobile: user.mobile ? `${user.mobile}_del_${timestamp}` : null,
            user_code: user.user_code ? `${user.user_code}_del_${timestamp}` : null
        });
        res.json({ message: 'User deleted successfully (soft delete)' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};
