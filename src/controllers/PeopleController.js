const PeopleService = require('../services/PeopleService');
const ImportService = require('../services/ImportService');
const { sequelize, Person, User, Status, Role, Timeline, LeadSource } = require('../models');
const NoteService = require('../services/NoteService');
const CustomFieldService = require('../services/CustomFieldService');
const { Op } = require('sequelize');
const xlsx = require('xlsx');
const fs = require('fs');
const logger = require('../utils/logger');

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const EXPORT_LIMIT = 100000;

// Error response with the service's status and code (e.g. 409 DUPLICATE_NAME)
const sendError = (res, error, fallbackStatus = 400) => {
    const status = error.status || (error.message?.includes('Unauthorized') ? 403 : fallbackStatus);
    res.status(status).json({ message: error.message, code: error.code, ...(error.extra || {}) });
};

// The device's "today" (users are in a different timezone than the server), else the server's
const todayFrom = (req) => (DATE_ONLY.test(req.query.today || '') ? req.query.today : new Date().toISOString().slice(0, 10));

/**
 * Turns list query parameters into a Sequelize where clause. Shared by the list and export.
 * Filters: status_id, assigned_to (id | 'null'), parent_l1, parent_admin, search,
 * follow_up (due | overdue | today | upcoming | none), city, area, state, tag, show_deleted.
 */
const buildPeopleFilter = async (req) => {
    const { assigned_to, parent_l1, parent_admin, search, status_id, show_deleted, follow_up, country, city, area, state, tag, call_status, message_status, lead_source_id } = req.query;
    const isSuperAdmin = !req.user.entity_id;
    const where = { ...req.tenantFilter };
    const and = [];

    if (show_deleted === 'true' && isSuperAdmin) {
        where.is_deleted = true;
    } else {
        where.is_deleted = false;
        where.active = true;
    }

    if (status_id) where.status_id = status_id;
    if (lead_source_id) where.lead_source_id = lead_source_id === 'none' ? null : lead_source_id;

    // Every role can view all contacts of their company (editing stays restricted in PeopleService)
    if (assigned_to === 'null') {
        where.assigned_to = null;
    } else if (assigned_to) {
        where.assigned_to = assigned_to;
    } else if (parent_l1) {
        const l2s = await User.findAll({ where: { parent_id: parent_l1 }, attributes: ['id'] });
        where.assigned_to = l2s.map(u => u.id);
    } else if (parent_admin) {
        const l1s = await User.findAll({ where: { parent_id: parent_admin }, attributes: ['id'] });
        const l2s = await User.findAll({ where: { parent_id: l1s.map(u => u.id) }, attributes: ['id'] });
        where.assigned_to = l2s.map(u => u.id);
    }

    if (search) {
        const term = `%${search.trim()}%`;
        and.push({
            [Op.or]: [
                { name: { [Op.like]: term } },
                { text_id: { [Op.like]: term } },
                { mobile: { [Op.like]: term } }
            ]
        });
    }

    const today = todayFrom(req);
    if (follow_up === 'due') where.follow_up_date = { [Op.lte]: today };
    else if (follow_up === 'overdue') where.follow_up_date = { [Op.lt]: today };
    else if (follow_up === 'today') where.follow_up_date = today;
    else if (follow_up === 'upcoming') where.follow_up_date = { [Op.gt]: today };
    else if (follow_up === 'none') where.follow_up_date = null;

    // 'none' = not set yet
    if (call_status) where.call_status = call_status === 'none' ? null : call_status;
    if (message_status) where.message_status = message_status === 'none' ? null : message_status;
    if (city) where.city = city;
    if (area) where.area = area;
    if (state) where.state = state;
    if (country) where.country = country;
    if (tag) {
        // tags is a JSON array of strings
        and.push(sequelize.where(
            sequelize.fn('JSON_CONTAINS', sequelize.col('tags'), JSON.stringify(String(tag))),
            1
        ));
    }

    // The company's own fields: cf_<field id>=value (exact match, e.g. a choice)
    for (const [key, value] of Object.entries(req.query)) {
        // The id is checked to be a plain UUID, so it can go into the JSON path as it is
        const match = /^cf_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(key);
        if (!match || value === undefined || value === '') continue;
        and.push(sequelize.where(
            sequelize.fn('JSON_UNQUOTE', sequelize.fn('JSON_EXTRACT', sequelize.col('custom_fields'), sequelize.literal(`'$."${match[1].toLowerCase()}"'`))),
            String(value)
        ));
    }

    if (and.length) where[Op.and] = and;
    return where;
};

exports.getPeople = async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit, 10) || 48, 200);
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const offset = (page - 1) * limit;

        const where = await buildPeopleFilter(req);
        // Follow-up lists read best soonest-first
        const order = req.query.follow_up ? [['follow_up_date', 'ASC'], ['created_at', 'DESC']] : undefined;

        const [people, totalCount] = await Promise.all([
            PeopleService.getAllPeople(where, limit, offset, order),
            Person.count({ where })
        ]);

        res.json({
            people,
            pagination: {
                total: totalCount,
                page,
                limit,
                hasMore: totalCount > (offset + people.length)
            }
        });
    } catch (error) {
        logger.error('SERVER ERROR IN GET_PEOPLE:', error.stack);
        res.status(500).json({ message: error.message });
    }
};

exports.getPerson = async (req, res) => {
    try {
        const person = await PeopleService.getPersonDetail(req.params.id, req.tenantFilter);
        res.json(person);
    } catch (error) {
        res.status(404).json({ message: error.message });
    }
};

exports.createPerson = async (req, res) => {
    try {
        // Company from the tenant middleware only; a body entity_id would let users reach other companies
        const entityId = req.user.activeEntityId;
        const person = await PeopleService.createPerson(req.body, entityId, req.user.id, req.user.role);
        res.status(201).json(person);
    } catch (error) {
        sendError(res, error);
    }
};

exports.updatePerson = async (req, res) => {
    try {
        // Company from the tenant middleware only; a body entity_id would let users reach other companies
        const entityId = req.user.activeEntityId;
        const person = await PeopleService.updatePerson(
            req.params.id,
            req.body,
            entityId,
            req.user.id,
            req.user.role
        );
        res.json(person);
    } catch (error) {
        sendError(res, error);
    }
};

exports.bulkAssign = async (req, res) => {
    try {
        const { ids, assigned_to } = req.body;
        const result = await PeopleService.bulkAssign(ids, assigned_to, req.user.activeEntityId, req.user.id, req.user.role);
        res.json({ ...result, message: `Updated ${result.updated} contact${result.updated === 1 ? '' : 's'}` });
    } catch (error) {
        sendError(res, error);
    }
};

// Starts a background import; the app polls getImportJob for progress
exports.bulkUpload = async (req, res) => {
    try {
        if (!req.file) throw new PeopleService.ServiceError('No file uploaded');
        const entityId = req.user.activeEntityId;
        if (!entityId) {
            fs.unlink(req.file.path, () => {});
            throw new PeopleService.ServiceError('Select a company first');
        }
        if (req.user.role === 'L2') {
            fs.unlink(req.file.path, () => {});
            throw new PeopleService.ServiceError('L2 Supervisors cannot import contacts', 403);
        }

        const job = await ImportService.start(req.file.path, {
            entityId,
            userId: req.user.id,
            role: req.user.role,
            assignedTo: req.body?.assigned_to || null
        });
        res.status(202).json({ job_id: job.id, job, message: 'Import started. This can take a few minutes for large files.' });
    } catch (error) {
        logger.error('BULK UPLOAD ERROR:', error.message);
        sendError(res, error);
    }
};

exports.getImportJob = (req, res) => {
    const job = ImportService.getJob(req.params.jobId, req.user.id);
    if (!job) return res.status(404).json({ message: 'Import not found (it may have expired)' });
    res.json(job);
};

exports.downloadTemplate = async (req, res) => {
    try {
        const templateData = [
            {
                'Name': 'John Doe',
                'ID': 'C001',
                'Mobile': '9876543210',
                'CountryCode': '+91',
                'LeadSource': 'Referral',
                'ReferredBy': 'Jane Smith',
                'Tags': 'VIP, New',
                'Notes': 'Interested in premium plan',
                'Country': 'India',
                'State': 'Tamil Nadu',
                'City': 'Chennai',
                'Area': 'T. Nagar',
                'FollowUpDate': '2026-12-31'
            }
        ];
        // A column for each of the company's own fields
        for (const field of await CustomFieldService.activeFields(req.user.activeEntityId)) {
            templateData[0][field.label] = field.type === 'choice' ? (field.options || [])[0] || ''
                : field.type === 'number' ? 1000 : field.type === 'date' ? '2026-12-31' : '';
        }

        const worksheet = xlsx.utils.json_to_sheet(templateData);
        const workbook = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Contacts Template');

        const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=contacts_template.xlsx');
        res.send(buffer);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// Excel file of the contacts matching the current filters (Admins and system admins)
exports.exportPeople = async (req, res) => {
    try {
        if (req.user.entity_id && req.user.role !== 'ADMIN') {
            return res.status(403).json({ message: 'Only admins can export contacts' });
        }
        const where = await buildPeopleFilter(req);
        const total = await Person.count({ where });
        if (total > EXPORT_LIMIT) {
            return res.status(400).json({ message: `Too many contacts (${total}). Use filters to export at most ${EXPORT_LIMIT} at a time.` });
        }

        const customFields = await CustomFieldService.activeFields(req.user.activeEntityId);
        const header = ['Name', 'ID', 'Mobile', 'CountryCode', 'Status', 'AssignedTo', 'LeadSource', 'ReferredBy', 'Tags', 'Notes',
            'Country', 'State', 'City', 'Area', 'FollowUpDate', 'FollowUpTime', 'CallStatus', 'MessageStatus', 'CreatedAt',
            ...customFields.map(cf => cf.label)];
        const rows = [header];

        // Read in pages to keep memory low
        const PAGE = 5000;
        for (let offset = 0; offset < total; offset += PAGE) {
            const people = await Person.findAll({
                where,
                include: [
                    { model: Status, attributes: ['name'] },
                    { model: User, as: 'Assignee', attributes: ['name'] },
                    { model: LeadSource, attributes: ['name'] }
                ],
                order: [['created_at', 'DESC'], ['id', 'ASC']],
                limit: PAGE,
                offset
            });
            for (const p of people) {
                rows.push([
                    p.name, p.text_id || '', p.mobile || '', p.country_code || '', p.Status?.name || '',
                    p.Assignee?.name || '', p.LeadSource?.name || '', p.referred_by || '', Array.isArray(p.tags) ? p.tags.join(', ') : '',
                    p.notes || '', p.country || '', p.state || '', p.city || '', p.area || '',
                    p.follow_up_date || '', p.follow_up_time || '', p.call_status || '', p.message_status || '',
                    p.created_at ? new Date(p.created_at).toISOString().slice(0, 10) : '',
                    ...customFields.map(cf => p.custom_fields?.[cf.id] ?? '')
                ]);
            }
        }

        const worksheet = xlsx.utils.aoa_to_sheet(rows);
        const workbook = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(workbook, worksheet, 'Contacts');
        const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });

        logger.info(`Export of ${total} contacts by ${req.user.email}`);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=contacts_${todayFrom(req)}.xlsx`);
        res.send(buffer);
    } catch (error) {
        logger.error('EXPORT ERROR:', error.stack);
        res.status(500).json({ message: error.message });
    }
};

// Values already used in the company: for the filter pickers and the typing suggestions
// on the contact form (countries, states, cities, areas, tags)
exports.getFilterOptions = async (req, res) => {
    try {
        const entityId = req.user.activeEntityId;
        if (!entityId) return res.json({ countries: [], cities: [], areas: [], states: [], tags: [] });

        const distinct = async (column) => {
            const rows = await Person.findAll({
                where: { entity_id: entityId, is_deleted: false, [column]: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] } },
                attributes: [[sequelize.fn('DISTINCT', sequelize.col(column)), 'value']],
                order: [[sequelize.col(column), 'ASC']],
                limit: 300,
                raw: true
            });
            return rows.map(r => r.value);
        };

        let tags = [];
        try {
            const [rows] = await sequelize.query(
                `SELECT DISTINCT jt.tag AS tag
                   FROM \`${Person.getTableName()}\` p, JSON_TABLE(p.tags, '$[*]' COLUMNS (tag VARCHAR(255) PATH '$')) jt
                  WHERE p.entity_id = ? AND p.is_deleted = 0 AND jt.tag <> ''
                  ORDER BY jt.tag LIMIT 300`,
                { replacements: [entityId] }
            );
            tags = rows.map(r => r.tag);
        } catch (e) {
            logger.error('Tag options unavailable:', e.message); // JSON_TABLE needs MySQL 8
        }

        const [countries, cities, areas, states] = await Promise.all([
            distinct('country'), distinct('city'), distinct('area'), distinct('state')
        ]);
        res.json({ countries, cities, areas, states, tags });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

/**
 * Per-person numbers for the team screen: contacts by status, follow-ups due and
 * activity in the last 7 days. Admins see the whole company, L1 their own team,
 * L2 only themselves.
 */
exports.getTeamStats = async (req, res) => {
    try {
        const entityId = req.user.activeEntityId;
        if (!entityId) return res.status(400).json({ message: 'Select a company first' });
        const role = req.user.role;
        const today = todayFrom(req);

        const users = await User.findAll({
            where: { entity_id: entityId, is_deleted: false },
            include: [{ model: Role, attributes: ['name'] }],
            attributes: ['id', 'name', 'parent_id'],
            order: [['name', 'ASC']]
        });

        let visible = users;
        if (role === 'L1') visible = users.filter(u => u.id === req.user.id || u.parent_id === req.user.id);
        else if (role === 'L2') visible = users.filter(u => u.id === req.user.id);
        const ids = new Set(visible.map(u => u.id));
        const showUnassigned = role !== 'L2' && role !== 'L1';

        const base = { entity_id: entityId, is_deleted: false, active: true };
        const [byStatus, due, activity, statuses] = await Promise.all([
            Person.findAll({
                where: base,
                attributes: ['assigned_to', 'status_id', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
                group: ['assigned_to', 'status_id'],
                raw: true
            }),
            Person.findAll({
                where: { ...base, follow_up_date: { [Op.lte]: today } },
                attributes: ['assigned_to', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
                group: ['assigned_to'],
                raw: true
            }),
            sequelize.query(
                `SELECT user_id, COUNT(*) AS count FROM \`${Timeline.getTableName()}\`
                  WHERE entity_id = ? AND created_at >= ? GROUP BY user_id`,
                { replacements: [entityId, new Date(Date.now() - 7 * 24 * 3600 * 1000)], type: sequelize.QueryTypes.SELECT }
            ),
            Status.findAll({
                where: { [Op.or]: [{ entity_id: entityId }, { entity_id: null }], is_deleted: false },
                attributes: ['id', 'name', 'color'],
                order: [['sort_order', 'ASC'], ['created_at', 'ASC']]
            })
        ]);

        const row = (id, name, roleName) => ({ id, name, role: roleName, total: 0, by_status: {}, follow_ups_due: 0, activity_7d: 0 });
        const members = new Map(visible.map(u => [u.id, row(u.id, u.name, u.Role?.name || '')]));
        const unassigned = row(null, 'Unassigned', '');

        for (const r of byStatus) {
            const target = r.assigned_to ? members.get(r.assigned_to) : (showUnassigned ? unassigned : null);
            if (!target) continue;
            const count = Number(r.count);
            const key = r.status_id || 'none';
            target.total += count;
            target.by_status[key] = (target.by_status[key] || 0) + count;
        }
        for (const r of due) {
            const target = r.assigned_to ? members.get(r.assigned_to) : (showUnassigned ? unassigned : null);
            if (target) target.follow_ups_due += Number(r.count);
        }
        for (const r of activity) {
            if (ids.has(r.user_id)) members.get(r.user_id).activity_7d = Number(r.count);
        }

        const list = [...members.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
        const extra = showUnassigned ? unassigned : row(null, '', '');
        res.json({
            statuses,
            members: list,
            unassigned: showUnassigned ? unassigned : null,
            totals: {
                contacts: list.reduce((n, m) => n + m.total, 0) + extra.total,
                follow_ups_due: list.reduce((n, m) => n + m.follow_ups_due, 0) + extra.follow_ups_due,
                activity_7d: list.reduce((n, m) => n + m.activity_7d, 0)
            }
        });
    } catch (error) {
        logger.error('TEAM STATS ERROR:', error.stack);
        res.status(500).json({ message: error.message });
    }
};

// Many contacts at once from the phone's contact list
exports.bulkCreateFromPhone = async (req, res) => {
    try {
        const result = await PeopleService.bulkCreateFromPhone(
            req.body.contacts, req.body.lead_source_id || null, req.user.activeEntityId, req.user.id, req.user.role
        );
        res.status(201).json(result);
    } catch (error) {
        sendError(res, error);
    }
};

// The contact a notes request is about, within the company being viewed
const findPersonForNotes = async (req) => {
    const where = { id: req.params.id, is_deleted: false, ...req.tenantFilter };
    const person = await Person.findOne({ where });
    if (!person) {
        const e = new Error('Person not found');
        e.status = 404;
        throw e;
    }
    return person;
};

exports.addNote = async (req, res) => {
    try {
        const person = await findPersonForNotes(req);
        if (!PeopleService.canEdit(person, req.user.id, req.user.role, req.user.entity_id)) {
            return res.status(403).json({ message: 'You can only add notes to contacts assigned to you' });
        }
        const note = await NoteService.add(person, req.body.text, req.user.id);
        res.status(201).json(note);
    } catch (error) {
        sendError(res, error);
    }
};

exports.deleteNote = async (req, res) => {
    try {
        const person = await findPersonForNotes(req);
        await NoteService.remove(person, req.params.noteId, req.user);
        res.json({ message: 'Note deleted' });
    } catch (error) {
        sendError(res, error);
    }
};

/**
 * Numbers for the Reports screen, for the company being viewed (or all companies for a
 * system admin): contacts by status, new contacts per week (last 8 weeks) and by lead source.
 * Everyone in a company can view all its contacts, so the numbers are company-wide.
 */
exports.getReport = async (req, res) => {
    try {
        const entityId = req.user.activeEntityId;
        const base = { ...req.tenantFilter, is_deleted: false, active: true };
        const count = [sequelize.fn('COUNT', sequelize.col('id')), 'count'];

        // Weeks start on Monday, counted back from the device's today
        const today = new Date(`${todayFrom(req)}T00:00:00Z`);
        const monday = new Date(today);
        monday.setUTCDate(today.getUTCDate() - ((today.getUTCDay() + 6) % 7));
        const start = new Date(monday);
        start.setUTCDate(monday.getUTCDate() - 7 * 7);

        const companyScope = entityId ? { [Op.or]: [{ entity_id: entityId }, { entity_id: null }] } : {};
        const [total, statusRows, dayRows, sourceRows, statuses, sources] = await Promise.all([
            Person.count({ where: base }),
            Person.findAll({ where: base, attributes: ['status_id', count], group: ['status_id'], raw: true }),
            Person.findAll({
                where: { ...base, created_at: { [Op.gte]: start } },
                attributes: [[sequelize.fn('DATE', sequelize.col('created_at')), 'day'], count],
                group: [sequelize.fn('DATE', sequelize.col('created_at'))],
                raw: true
            }),
            Person.findAll({ where: base, attributes: ['lead_source_id', count], group: ['lead_source_id'], raw: true }),
            Status.findAll({ where: companyScope, attributes: ['id', 'name', 'color'], order: [['sort_order', 'ASC'], ['created_at', 'ASC']] }),
            LeadSource.findAll({ where: entityId ? { entity_id: entityId } : {}, attributes: ['id', 'name'], order: [['sort_order', 'ASC']] })
        ]);

        // By status, in the company's status order; the same name in several companies adds up
        const statusById = new Map(statuses.map(s => [s.id, s]));
        const byStatusName = new Map(statuses.map(s => [s.name, { name: s.name, color: s.color, count: 0 }]));
        let noStatus = 0;
        for (const r of statusRows) {
            const s = statusById.get(r.status_id);
            if (s) byStatusName.get(s.name).count += Number(r.count);
            else noStatus += Number(r.count);
        }
        const byStatus = [...byStatusName.values()].filter(s => s.count > 0);
        if (noStatus) byStatus.push({ name: 'No Status', color: '#94A3B8', count: noStatus });

        // New contacts per week
        const perWeek = Array.from({ length: 8 }, (_, i) => {
            const d = new Date(start);
            d.setUTCDate(start.getUTCDate() + i * 7);
            return { week_start: d.toISOString().slice(0, 10), count: 0 };
        });
        for (const r of dayRows) {
            const day = new Date(`${String(r.day).slice(0, 10)}T00:00:00Z`);
            const index = Math.floor((day - start) / (7 * 24 * 3600 * 1000));
            if (index >= 0 && index < 8) perWeek[index].count += Number(r.count);
        }

        // By lead source (biggest first); contacts without one are "Not set"
        const sourceById = new Map(sources.map(s => [s.id, s.name]));
        const bySourceName = new Map();
        for (const r of sourceRows) {
            const name = (r.lead_source_id && sourceById.get(r.lead_source_id)) || 'Not set';
            bySourceName.set(name, (bySourceName.get(name) || 0) + Number(r.count));
        }
        const bySource = [...bySourceName.entries()]
            .map(([name, n]) => ({ name, count: n }))
            .sort((a, b) => (a.name === 'Not set') - (b.name === 'Not set') || b.count - a.count);

        res.json({ total, byStatus, perWeek, bySource });
    } catch (error) {
        logger.error('REPORT ERROR:', error.stack);
        res.status(500).json({ message: error.message });
    }
};

exports.deletePerson = async (req, res) => {
    try {
        await PeopleService.deletePerson(req.params.id, req.user.activeEntityId, req.user.id, req.user.role);
        res.json({ message: 'Contact deleted successfully' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.restorePerson = async (req, res) => {
    try {
        // Pass the user's own entity (null for system admins), not the company being viewed:
        // the app sends the contact's company as context, which would otherwise block restore
        const person = await PeopleService.restorePerson(req.params.id, req.user.entity_id || null, req.user.id, req.user.role);
        res.json(person);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// Logs a call started from the app (for the timeline and the activity report)
exports.logCall = async (req, res) => {
    try {
        const person = await findPersonForNotes(req);
        await Timeline.create({
            person_id: person.id, user_id: req.user.id, action: 'Called', entity_id: person.entity_id,
            kinds: Timeline.kindsText(['call'])
        });
        res.status(201).json({ message: 'Call logged' });
    } catch (error) {
        sendError(res, error);
    }
};

/**
 * Start of a day on the device, as a UTC time. tz = the device's getTimezoneOffset()
 * in minutes (India: -330); without it India is assumed.
 */
const deviceDayStart = (isoDate, tz) => new Date(Date.parse(`${isoDate}T00:00:00Z`) + tz * 60000);
const tzFrom = (req) => {
    const tz = Number(req.query.tz);
    return Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : -330;
};

const ACTIVITY_KINDS = ['call', 'call_result', 'status', 'followup_done', 'followup_set', 'note', 'message', 'created'];

/**
 * Work done per person, today and this week (from Monday): calls, call results, status changes,
 * follow-ups done or planned, notes, messages and contacts added.
 * Admin sees everyone in the company, L1 their team and themselves, L2 only themselves.
 */
exports.getActivity = async (req, res) => {
    try {
        const entityId = req.user.activeEntityId;
        if (!entityId) return res.status(400).json({ message: 'Select a company first' });
        const role = req.user.role;
        const today = todayFrom(req);
        const tz = tzFrom(req);

        const users = await User.findAll({
            where: { entity_id: entityId, is_deleted: false },
            include: [{ model: Role, attributes: ['name'] }],
            attributes: ['id', 'name', 'parent_id'],
            order: [['name', 'ASC']]
        });
        let visible = users;
        if (role === 'L1') visible = users.filter(u => u.id === req.user.id || u.parent_id === req.user.id);
        else if (role === 'L2') visible = users.filter(u => u.id === req.user.id);

        const dayStart = deviceDayStart(today, tz);
        const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
        const weekStart = new Date(dayStart.getTime() - weekday * 24 * 3600 * 1000);
        const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

        const sums = ACTIVITY_KINDS.flatMap(k => [
            `SUM(kinds LIKE '%,${k},%' AND created_at >= :dayStart) AS \`today_${k}\``,
            `SUM(kinds LIKE '%,${k},%') AS \`week_${k}\``
        ]).join(',\n');
        const rows = await sequelize.query(
            `SELECT user_id, MAX(created_at) AS last_at, ${sums}
               FROM \`${Timeline.getTableName()}\`
              WHERE entity_id = :entityId AND kinds IS NOT NULL AND created_at >= :weekStart AND created_at < :dayEnd
                AND user_id IN (:ids)
              GROUP BY user_id`,
            {
                replacements: { entityId, weekStart, dayStart, dayEnd, ids: visible.length ? visible.map(u => u.id) : [''] },
                type: sequelize.QueryTypes.SELECT
            }
        );
        const byUser = new Map(rows.map(r => [r.user_id, r]));
        const counts = (r, prefix) => Object.fromEntries(ACTIVITY_KINDS.map(k => [k, Number(r?.[`${prefix}_${k}`] || 0)]));
        const members = visible.map(u => {
            const r = byUser.get(u.id);
            return {
                id: u.id, name: u.name, role: u.Role?.name || '',
                today: counts(r, 'today'), week: counts(r, 'week'),
                last_active: r?.last_at || null
            };
        });
        const work = (m, period) => ACTIVITY_KINDS.reduce((n, k) => n + m[period][k], 0);
        members.sort((a, b) => work(b, 'today') - work(a, 'today') || work(b, 'week') - work(a, 'week') || a.name.localeCompare(b.name));
        res.json({ today, week_start: new Date(Date.parse(`${today}T00:00:00Z`) - weekday * 86400000).toISOString().slice(0, 10), members });
    } catch (error) {
        logger.error('ACTIVITY ERROR:', error.stack);
        res.status(500).json({ message: error.message });
    }
};

/**
 * The signed-in person's follow-ups for the phone's reminders: overdue ones and the next 14 days.
 */
exports.getReminders = async (req, res) => {
    try {
        const today = todayFrom(req);
        const until = new Date(Date.parse(`${today}T00:00:00Z`) + 14 * 86400000).toISOString().slice(0, 10);
        const where = {
            assigned_to: req.user.id,
            is_deleted: false,
            active: true,
            follow_up_date: { [Op.ne]: null, [Op.lte]: until }
        };
        if (req.user.activeEntityId) where.entity_id = req.user.activeEntityId;
        const people = await Person.findAll({
            where,
            attributes: ['id', 'name', 'follow_up_date', 'follow_up_time', 'entity_id'],
            order: [['follow_up_date', 'ASC'], ['follow_up_time', 'ASC']],
            limit: 2000,
            raw: true
        });
        res.json({ today, items: people });
    } catch (error) {
        logger.error('REMINDERS ERROR:', error.stack);
        res.status(500).json({ message: error.message });
    }
};
