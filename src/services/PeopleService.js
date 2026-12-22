const { sequelize, Person, Status, User, Timeline, LeadSource, PersonNote } = require('../models');
const NoteService = require('./NoteService');
const CustomFieldService = require('./CustomFieldService');
const { Op } = require('sequelize');

// Fields a client may set on a contact. Everything else (entity_id, is_deleted,
// created_by, ...) is controlled by the server.
const EDITABLE_FIELDS = [
    'name', 'text_id', 'mobile', 'country_code', 'tags', 'referred_by', 'status_id', 'assigned_to',
    'notes', 'country', 'state', 'city', 'area', 'follow_up_date', 'call_status', 'message_status', 'lead_source_id',
    'follow_up_time', 'custom_fields'
];
const BULK_MAX = 500;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const TIME_24H = /^([01]\d|2[0-3]):[0-5]\d$/;

// An error with an HTTP status and an optional machine-readable code for the app
class ServiceError extends Error {
    constructor(message, status = 400, code = undefined, extra = undefined) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

/**
 * Spellings of the same Indian-style number: the app saves "+919876543210",
 * imports usually have "9876543210". Matching on all of them catches duplicates.
 */
const mobileVariants = (mobile) => {
    const raw = String(mobile).trim();
    const digits = raw.replace(/\D/g, '');
    const variants = new Set([raw, digits]);
    if (digits.length >= 10) {
        const last10 = digits.slice(-10);
        variants.add(last10).add(`91${last10}`).add(`+91${last10}`).add(`0${last10}`);
    }
    return [...variants].filter(Boolean);
};
// Comparison key for a mobile number (last 10 digits)
const mobileKey = (mobile) => {
    const digits = String(mobile || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
};

const pickEditable = (data) => {
    const picked = Object.fromEntries(
        Object.entries(data || {}).filter(([key]) => EDITABLE_FIELDS.includes(key))
    );
    if (picked.follow_up_date !== undefined) {
        const value = picked.follow_up_date ? String(picked.follow_up_date).slice(0, 10) : null;
        if (value && (!DATE_ONLY.test(value) || isNaN(Date.parse(value)))) {
            throw new ServiceError('Follow-up date must be a valid date (YYYY-MM-DD)');
        }
        picked.follow_up_date = value;
    }
    if (picked.follow_up_time !== undefined) {
        const value = picked.follow_up_time ? String(picked.follow_up_time).trim() : null;
        if (value && !TIME_24H.test(value)) throw new ServiceError('Follow-up time must be HH:MM (24-hour), e.g. 15:30');
        picked.follow_up_time = value;
    }
    for (const field of ['call_status', 'message_status']) {
        if (picked[field] !== undefined) {
            const value = picked[field] === null ? '' : String(picked[field]).trim();
            if (value.length > 100) {
                throw new ServiceError(`${field === 'call_status' ? 'Call' : 'Message'} status cannot exceed 100 characters`);
            }
            picked[field] = value || null;
        }
    }
    return picked;
};

class PeopleService {
    async getAllPeople(filter, limit = null, offset = null, order = null) {
        const options = {
            where: { ...filter },
            include: [
                { model: Status, attributes: ['name', 'color'] },
                { model: User, as: 'Assignee', attributes: ['name'] },
                { model: User, as: 'Creator', attributes: ['name'] },
                { model: User, as: 'Updater', attributes: ['name'] },
                { model: LeadSource, attributes: ['name'] }
            ],
            order: order || [['created_at', 'DESC']]
        };

        if (filter.is_deleted === undefined) {
            options.where.is_deleted = false;
        }
        if (filter.active === undefined) {
            options.where.active = true;
        }

        if (limit) options.limit = parseInt(limit);
        if (offset) options.offset = parseInt(offset);

        // console.log('DEBUG: getAllPeople options:', JSON.stringify(options, null, 2));
        return await Person.findAll(options);
    }

    async getPersonDetail(id, filter) {
        const query = typeof filter === 'object' ? { id, ...filter } : { id, entity_id: filter };
        const whereClause = { ...query };
        if (whereClause.is_deleted === undefined) whereClause.is_deleted = false;
        if (whereClause.active === undefined) whereClause.active = true;

        const person = await Person.findOne({
            where: whereClause,
            include: [
                { model: Status },
                { model: User, as: 'Assignee', attributes: ['name'] },
                { model: User, as: 'Creator', attributes: ['name'] },
                { model: User, as: 'Updater', attributes: ['name'] },
                { model: LeadSource, attributes: ['id', 'name'] },
                {
                    model: Timeline,
                    include: [{ model: User, attributes: ['name'] }]
                },
                {
                    model: PersonNote,
                    include: [{ model: User, attributes: ['name'] }]
                }
            ],
            // Newest first (an order inside an include is ignored by Sequelize)
            order: [[Timeline, 'createdAt', 'DESC'], [PersonNote, 'createdAt', 'DESC']]
        });
        if (!person) throw new Error('Person not found');
        return person;
    }

    /**
     * Who a contact may be assigned to:
     * - nobody (unassigned), or the current user themselves (any role)
     * - L2 users can only assign to themselves
     * - otherwise an L2 Supervisor; an L1 may only pick L2s in their own team
     */
    async validateAssignee(assigneeId, userId, currentUserRole, entityId) {
        if (!assigneeId || assigneeId === userId) return;

        if (currentUserRole === 'L2') {
            throw new Error('As an L2 Supervisor, you can only assign contacts to yourself');
        }

        const { Role } = require('../models');
        const targetUser = await User.findByPk(assigneeId, {
            include: [{ model: Role, attributes: ['name'] }]
        });

        // Must be an active user of the same company as the contact
        if (!targetUser || targetUser.is_deleted || targetUser.entity_id !== entityId || targetUser.Role?.name !== 'L2') {
            throw new Error('Contacts can only be assigned to yourself or an L2 Supervisor');
        }

        if (currentUserRole === 'L1' && targetUser.parent_id !== userId) {
            throw new Error('You can only assign contacts to your own L2 team');
        }
    }

    // A status must be the company's own or a system-wide one
    async validateStatus(statusId, entityId) {
        const status = await Status.findOne({
            where: { id: statusId, is_deleted: false, [Op.or]: [{ entity_id: entityId }, { entity_id: null }] }
        });
        if (!status) throw new Error('Invalid status for this company');
    }

    // A lead source must be one of the company's own
    async validateLeadSource(leadSourceId, entityId) {
        if (!leadSourceId) return;
        const source = await LeadSource.findOne({ where: { id: leadSourceId, entity_id: entityId, is_deleted: false } });
        if (!source) throw new ServiceError('Invalid lead source for this company');
    }

    /** Who may change a contact (and add notes to it): L2 only their own contacts */
    canEdit(person, userId, role, entityId) {
        if (!entityId) return true; // system admin
        if (role === 'SUPERADMIN' || role === 'ADMIN' || role === 'L1') return true;
        return role === 'L2' && person.assigned_to === userId;
    }

    // First status in display order for the company; the default for new contacts
    async getDefaultStatusId(entityId) {
        const status = await Status.findOne({
            where: {
                [Op.or]: [{ entity_id: entityId }, { entity_id: null }],
                is_deleted: false,
                active: true
            },
            order: [['sort_order', 'ASC'], ['created_at', 'ASC']]
        });
        return status ? status.id : null;
    }

    /**
     * Same mobile number or ID in the company: refused.
     * Same name: refused with code DUPLICATE_NAME unless allowName, because two
     * different people can share a name (the app asks the user to confirm).
     */
    async checkDuplicates({ mobile, text_id, name }, entityId, excludeId, allowName) {
        const base = { entity_id: entityId, is_deleted: false };
        if (excludeId) base.id = { [Op.ne]: excludeId };
        const brief = (p) => ({ id: p.id, name: p.name, text_id: p.text_id, mobile: p.mobile });

        if (mobile) {
            const existing = await Person.findOne({ where: { ...base, mobile: { [Op.in]: mobileVariants(mobile) } } });
            if (existing) {
                throw new ServiceError(`This mobile number is already used by ${existing.name}`, 409, 'DUPLICATE_MOBILE', { existing: brief(existing) });
            }
        }
        if (text_id) {
            const existing = await Person.findOne({ where: { ...base, text_id } });
            if (existing) {
                throw new ServiceError(`This ID is already used by ${existing.name}`, 409, 'DUPLICATE_ID', { existing: brief(existing) });
            }
        }
        if (name && !allowName) {
            const existing = await Person.findOne({ where: { ...base, name } });
            if (existing) {
                throw new ServiceError(`A contact named ${existing.name} already exists`, 409, 'DUPLICATE_NAME', { existing: brief(existing) });
            }
        }
    }

    /**
     * Assigns (or unassigns, with null) many contacts at once.
     * Same rules as single assignment; L2 users can't bulk assign.
     */
    async bulkAssign(ids, assignedTo, entityId, userId, role) {
        if (!entityId) throw new ServiceError('Select a company first');
        if (role === 'L2') throw new ServiceError('L2 Supervisors cannot assign contacts in bulk', 403);
        if (!Array.isArray(ids) || ids.length === 0) throw new ServiceError('No contacts selected');
        if (ids.length > 500) throw new ServiceError('You can assign at most 500 contacts at a time');

        const target = assignedTo || null;
        await this.validateAssignee(target, userId, role, entityId);

        const people = await Person.findAll({
            where: { id: ids, entity_id: entityId, is_deleted: false },
            attributes: ['id', 'assigned_to']
        });
        const toChange = people.filter(p => p.assigned_to !== target).map(p => p.id);
        if (toChange.length === 0) return { updated: 0 };

        let action = 'Unassigned contact (bulk)';
        if (target) {
            const assignee = await User.findByPk(target, { attributes: ['name'] });
            action = `Assigned to ${assignee?.name || 'user'} (bulk)`;
        }

        await Person.update(
            { assigned_to: target, updated_by: userId },
            { where: { id: toChange, entity_id: entityId } }
        );
        await Timeline.bulkCreate(toChange.map(personId => ({
            person_id: personId, user_id: userId, action, entity_id: entityId, kinds: Timeline.kindsText(['assigned'])
        })));
        return { updated: toChange.length };
    }

    async createPerson(rawData, entityId, userId, currentUserRole) {
        const data = pickEditable(rawData);
        const finalAssignedTo = data.assigned_to || null;
        await this.validateAssignee(finalAssignedTo, userId, currentUserRole, entityId);

        if (data.status_id) await this.validateStatus(data.status_id, entityId);
        await this.validateLeadSource(data.lead_source_id, entityId);
        const statusId = data.status_id || await this.getDefaultStatusId(entityId);

        await this.checkDuplicates(data, entityId, null, rawData?.allow_duplicate_name === true);

        const firstNote = String(data.notes || '').trim();
        delete data.notes; // kept in the notes history (and copied back to the contact)
        data.custom_fields = (await CustomFieldService.merge(data.custom_fields, entityId, null)).values;
        if (!Object.keys(data.custom_fields).length) data.custom_fields = null;
        if (!data.follow_up_date) data.follow_up_time = null;
        const person = await Person.create({
            ...data,
            entity_id: entityId,
            status_id: statusId,
            assigned_to: finalAssignedTo,
            created_by: userId
        });
        await Timeline.create({
            person_id: person.id,
            user_id: userId,
            action: finalAssignedTo ? 'Created and assigned contact' : 'Created unassigned contact',
            entity_id: entityId,
            kinds: Timeline.kindsText(['created'])
        });
        if (firstNote) {
            await NoteService.add(person, firstNote.slice(0, PersonNote.MAX_LENGTH), userId, { timeline: false });
            person.notes = firstNote.slice(0, 500);
        }
        return person;
    }

    async updatePerson(id, rawData, entityId, userId, role) {
        const data = pickEditable(rawData);
        const person = await Person.findOne({ where: { id, entity_id: entityId } });
        if (!person) throw new Error('Person not found');

        // RBAC check: 
        // 1. Super Admin can edit everything
        // 2. Admin and L1 can edit all contacts in their company
        // 3. L2 can ONLY edit contacts assigned to them
        const isSuperAdmin = !entityId;

        if (!isSuperAdmin) {
            // Only fields that change are checked, so saving an existing duplicate still works
            const changed = {
                mobile: data.mobile && data.mobile !== person.mobile ? data.mobile : undefined,
                text_id: data.text_id && data.text_id !== person.text_id ? data.text_id : undefined,
                name: data.name && data.name !== person.name ? data.name : undefined
            };
            await this.checkDuplicates(changed, entityId, id, rawData?.allow_duplicate_name === true);

            let canEdit = false;
            // SUPERADMIN works in a company through "view as company"
            if (role === 'SUPERADMIN' || role === 'ADMIN' || role === 'L1') {
                canEdit = true;
            } else if (role === 'L2') {
                canEdit = person.assigned_to === userId;
            }

            if (!canEdit) {
                throw new Error('Unauthorized: You can only edit contacts assigned to you');
            }

            // Only validate when the assignee actually changes, so editing a contact
            // that is already assigned (e.g. to an L1) doesn't fail
            if (data.status_id && data.status_id !== person.status_id) {
                await this.validateStatus(data.status_id, person.entity_id);
            }

            if (data.assigned_to !== undefined && (data.assigned_to || null) !== person.assigned_to) {
                await this.validateAssignee(data.assigned_to, userId, role, person.entity_id);
            }
        }
        if (data.lead_source_id !== undefined && (data.lead_source_id || null) !== (person.lead_source_id || null)) {
            await this.validateLeadSource(data.lead_source_id, person.entity_id);
        }
        if (data.lead_source_id === '') data.lead_source_id = null;

        // Notes are a history now: a changed note (older app versions, offline edits) is added
        // as a new note; clearing the box does not delete earlier notes
        const newNote = String(data.notes || '').trim();
        const addNote = !!newNote && newNote !== String(person.notes || '').trim();
        delete data.notes;

        // A new follow-up date without a time drops the old time (it was for the old date)
        if (data.follow_up_date !== undefined && data.follow_up_date !== person.follow_up_date && data.follow_up_time === undefined) {
            data.follow_up_time = null;
        }
        if ((data.follow_up_date === undefined ? person.follow_up_date : data.follow_up_date) === null) data.follow_up_time = null;

        let customChanged = [];
        if (data.custom_fields !== undefined) {
            const merged = await CustomFieldService.merge(data.custom_fields, person.entity_id, person.custom_fields);
            customChanged = merged.changed;
            if (customChanged.length) data.custom_fields = Object.keys(merged.values).length ? merged.values : null;
            else delete data.custom_fields;
        }

        // Saving only the call (or message) status is a new outcome even when it's the same as before
        const sentKeys = Object.keys(rawData || {}).filter(k => EDITABLE_FIELDS.includes(k));
        const outcomeOnly = sentKeys.length === 1 && ['call_status', 'message_status'].includes(sentKeys[0]) && !!data[sentKeys[0]];

        const action = await this.describeChanges(person, data, customChanged, outcomeOnly);
        const kinds = this.kindsOf(person, data, customChanged, outcomeOnly);
        const onlyNote = addNote && !kinds.length;
        await person.update({
            ...data,
            updated_by: userId
        });
        if (!onlyNote) {
            await Timeline.create({
                person_id: person.id,
                user_id: userId,
                action,
                entity_id: entityId || person.entity_id,
                kinds: Timeline.kindsText(kinds.length ? kinds : ['edit'])
            });
        }
        if (addNote) {
            await NoteService.add(person, newNote.slice(0, PersonNote.MAX_LENGTH), userId);
            person.notes = newNote.slice(0, 500);
        }
        return person;
    }

    // Timeline text for an edit, e.g. "Status: In Progress · Follow-up: 2026-12-20"
    async describeChanges(person, data, customChanged = [], outcomeOnly = false) {
        const parts = [];
        if (data.status_id && data.status_id !== person.status_id) {
            const status = await Status.findByPk(data.status_id, { attributes: ['name'] });
            parts.push(`Status: ${status?.name || 'changed'}`);
        }
        if (data.assigned_to !== undefined && (data.assigned_to || null) !== person.assigned_to) {
            if (data.assigned_to) {
                const user = await User.findByPk(data.assigned_to, { attributes: ['name'] });
                parts.push(`Assigned to ${user?.name || 'user'}`);
            } else {
                parts.push('Unassigned');
            }
        }
        const dateChanged = data.follow_up_date !== undefined && data.follow_up_date !== person.follow_up_date;
        const timeChanged = data.follow_up_time !== undefined && (data.follow_up_time || null) !== (person.follow_up_time || null);
        if (dateChanged || (timeChanged && (data.follow_up_date ?? person.follow_up_date))) {
            const date = data.follow_up_date === undefined ? person.follow_up_date : data.follow_up_date;
            const time = data.follow_up_time === undefined ? person.follow_up_time : data.follow_up_time;
            parts.push(date ? `Follow-up: ${date}${time ? ` ${time}` : ''}` : 'Follow-up done');
        }
        if (data.call_status !== undefined && ((data.call_status || null) !== (person.call_status || null) || (outcomeOnly && data.call_status))) {
            parts.push(data.call_status ? `Call: ${data.call_status}` : 'Call status cleared');
        }
        if (data.message_status !== undefined && ((data.message_status || null) !== (person.message_status || null) || (outcomeOnly && data.message_status))) {
            parts.push(data.message_status ? `Message: ${data.message_status}` : 'Message status cleared');
        }
        if (data.lead_source_id !== undefined && (data.lead_source_id || null) !== (person.lead_source_id || null)) {
            const source = data.lead_source_id ? await LeadSource.findByPk(data.lead_source_id, { attributes: ['name'] }) : null;
            parts.push(source ? `Source: ${source.name}` : 'Source cleared');
        }
        const detailFields = ['name', 'text_id', 'mobile', 'country_code', 'referred_by', 'country', 'state', 'city', 'area'];
        if (detailFields.some(f => data[f] !== undefined && (data[f] || '') !== (person[f] || ''))) {
            parts.push('Details updated');
        }
        parts.push(...customChanged);
        return parts.length ? parts.join(' · ').slice(0, 255) : 'Updated contact details';
    }

    /** The kinds of work in an edit, for the activity report (see Timeline.KINDS) */
    kindsOf(person, data, customChanged = [], outcomeOnly = false) {
        const kinds = [];
        const changed = (f) => data[f] !== undefined && (data[f] || null) !== (person[f] || null);
        if (data.status_id && data.status_id !== person.status_id) kinds.push('status');
        if (data.call_status && (changed('call_status') || outcomeOnly)) kinds.push('call_result');
        if (data.message_status && (changed('message_status') || outcomeOnly)) kinds.push('message');
        if (data.follow_up_date !== undefined && data.follow_up_date !== person.follow_up_date) {
            kinds.push(data.follow_up_date ? 'followup_set' : (person.follow_up_date ? 'followup_done' : null));
        } else if (changed('follow_up_time')) {
            kinds.push('followup_set');
        }
        if (data.assigned_to !== undefined && (data.assigned_to || null) !== person.assigned_to) kinds.push('assigned');
        if (changed('lead_source_id') || customChanged.length ||
            ['name', 'text_id', 'mobile', 'country_code', 'referred_by', 'country', 'state', 'city', 'area', 'tags'].some(f => data[f] !== undefined && JSON.stringify(data[f] ?? '') !== JSON.stringify(person[f] ?? ''))) {
            kinds.push('edit');
        }
        return kinds.filter(Boolean);
    }

    /**
     * Adds many contacts picked from the phone's contact list: { name, mobile } each.
     * New contacts get the default status and are assigned to the person adding them.
     * Numbers already in the company (or twice in the list) are skipped and reported.
     */
    async bulkCreateFromPhone(contacts, leadSourceId, entityId, userId, role) {
        if (!entityId) throw new ServiceError('Select a company first');
        if (!Array.isArray(contacts) || contacts.length === 0) throw new ServiceError('No contacts selected');
        if (contacts.length > BULK_MAX) throw new ServiceError(`You can add at most ${BULK_MAX} contacts at a time`);
        await this.validateLeadSource(leadSourceId, entityId);

        const existing = await Person.findAll({
            where: { entity_id: entityId, is_deleted: false, mobile: { [Op.ne]: null } },
            attributes: ['name', 'mobile'],
            raw: true
        });
        const taken = new Map(existing.map(p => [mobileKey(p.mobile), p.name]));
        const statusId = await this.getDefaultStatusId(entityId);
        // A system admin working in a company leaves them unassigned
        const assignedTo = role === 'SUPERADMIN' ? null : userId;

        const toCreate = [];
        const skipped = [];
        for (const c of contacts) {
            const mobile = String(c?.mobile || '').trim().slice(0, 30);
            const name = String(c?.name || '').trim().slice(0, 255) || mobile;
            const key = mobileKey(mobile);
            if (!mobile || key.length < 6) { skipped.push({ name, mobile, reason: 'No valid mobile number' }); continue; }
            if (taken.has(key)) {
                skipped.push({ name, mobile, reason: `Already saved as ${taken.get(key)}` });
                continue;
            }
            taken.set(key, name);
            toCreate.push({
                id: require('crypto').randomUUID(),
                name,
                mobile,
                country_code: String(c?.country_code || '').trim().slice(0, 8) || '+91',
                entity_id: entityId,
                status_id: statusId,
                assigned_to: assignedTo,
                lead_source_id: leadSourceId || null,
                created_by: userId
            });
        }

        if (toCreate.length) {
            await sequelize.transaction(async (transaction) => {
                await Person.bulkCreate(toCreate, { transaction });
                await Timeline.bulkCreate(toCreate.map(p => ({
                    person_id: p.id, user_id: userId, action: 'Added from phone contacts', entity_id: entityId,
                    kinds: Timeline.kindsText(['created'])
                })), { transaction });
            });
        }
        return { created: toCreate.length, skipped };
    }

    async deletePerson(id, entityId, userId, role) {
        const person = await Person.findOne({ where: { id, entity_id: entityId } });
        if (!person) throw new Error('Person not found');

        // RBAC check for deletion
        if (role === 'L2' && person.assigned_to !== userId) {
            throw new Error('Unauthorized: L2 can only delete their assigned contacts');
        }

        const timestamp = Date.now();
        await person.update({ 
            is_deleted: true,
            mobile: person.mobile ? `${person.mobile}_del_${timestamp}` : null
        });
        await Timeline.create({
            person_id: person.id,
            user_id: userId,
            action: 'Deleted contact (soft delete)',
            entity_id: entityId
        });
        return { success: true };
    }

    async restorePerson(id, entityId, userId, role) {
        // Only Super Admin or possibly Admin? User said "superadmin can see that deleted contact as they can restore it"
        // I'll stick to Super Admin (entityId is null for them)
        if (entityId) throw new Error('Unauthorized: Only System Admins can restore contacts');

        const person = await Person.findOne({ where: { id, is_deleted: true } });
        if (!person) throw new Error('Deleted contact not found');

        const strippedMobile = person.mobile ? person.mobile.replace(/_del_\d+$/, '') : null;
        
        if (strippedMobile) {
            const existingMobile = await Person.findOne({ where: { mobile: strippedMobile, is_deleted: false } });
            if (existingMobile) throw new Error('Cannot restore: Mobile number is already in use by an active Contact.');
        }

        await person.update({ 
            is_deleted: false,
            mobile: strippedMobile 
        });
        await Timeline.create({
            person_id: person.id,
            user_id: userId,
            action: 'Restored contact',
            entity_id: person.entity_id
        });
        return person;
    }
}

module.exports = new PeopleService();
module.exports.ServiceError = ServiceError;
module.exports.mobileKey = mobileKey;
