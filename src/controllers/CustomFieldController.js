const { CustomField } = require('../models');
const { Op } = require('sequelize');

const companyOf = (req) => req.user.activeEntityId || null;
const tidy = (value) => String(value ?? '').trim().replace(/\s+/g, ' ');
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const fail = (res, error) => res.status(error.status || 500).json({ message: error.message });

/** "a, b, b, " or ['a','b'] -> ['a', 'b'] (trimmed, no repeats, checked) */
const cleanOptions = (value) => {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const option = tidy(raw);
        if (!option || seen.has(option.toLowerCase())) continue;
        if (option.length > CustomField.OPTION_MAX) throw bad(`A choice cannot exceed ${CustomField.OPTION_MAX} characters`);
        seen.add(option.toLowerCase());
        out.push(option);
    }
    if (!out.length) throw bad('Add at least one choice');
    if (out.length > CustomField.OPTIONS_MAX) throw bad(`At most ${CustomField.OPTIONS_MAX} choices`);
    return out;
};

const cleanLabel = async (value, entityId, excludeId) => {
    const label = tidy(value);
    if (!label) throw bad('Field name is required');
    if (label.length > CustomField.LABEL_MAX) throw bad(`Field name cannot exceed ${CustomField.LABEL_MAX} characters`);
    const taken = await CustomField.findOne({
        where: { entity_id: entityId, is_deleted: false, label, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }
    });
    if (taken) throw bad('A field with this name already exists');
    return label;
};

// GET /custom-fields?all=true  (all=true also lists switched-off fields, for the manage screen)
exports.getFields = async (req, res) => {
    try {
        const entityId = companyOf(req);
        if (!entityId) return res.json([]);
        const where = { entity_id: entityId, is_deleted: false };
        if (req.query.all !== 'true') where.active = true;
        res.json(await CustomField.findAll({ where, order: [['sort_order', 'ASC'], ['created_at', 'ASC']] }));
    } catch (error) {
        fail(res, error);
    }
};

exports.createField = async (req, res) => {
    try {
        const entityId = companyOf(req);
        if (!entityId) throw bad('Select a company first');
        const count = await CustomField.count({ where: { entity_id: entityId, is_deleted: false } });
        if (count >= CustomField.MAX_PER_COMPANY) throw bad(`A company can have at most ${CustomField.MAX_PER_COMPANY} fields`);
        const type = String(req.body.type || 'text');
        if (!CustomField.TYPES.includes(type)) throw bad('Pick a field type: text, number, date or choice');
        const label = await cleanLabel(req.body.label, entityId);
        const options = type === 'choice' ? cleanOptions(req.body.options) : null;
        const maxOrder = await CustomField.max('sort_order', { where: { entity_id: entityId } });
        res.status(201).json(await CustomField.create({ entity_id: entityId, label, type, options, sort_order: (maxOrder || 0) + 1 }));
    } catch (error) {
        fail(res, error);
    }
};

// Name, choices and on/off can change; the type can't (saved values must stay valid)
exports.updateField = async (req, res) => {
    try {
        const entityId = companyOf(req);
        const field = await CustomField.findOne({ where: { id: req.params.id, entity_id: entityId, is_deleted: false } });
        if (!field) return res.status(404).json({ message: 'Field not found' });
        const changes = {};
        if (req.body.label !== undefined) changes.label = await cleanLabel(req.body.label, entityId, field.id);
        if (req.body.options !== undefined && field.type === 'choice') changes.options = cleanOptions(req.body.options);
        if (req.body.active !== undefined) changes.active = !!req.body.active;
        await field.update(changes);
        res.json(field);
    } catch (error) {
        fail(res, error);
    }
};

// Hidden everywhere; values already saved on contacts stay in the database
exports.deleteField = async (req, res) => {
    try {
        const field = await CustomField.findOne({ where: { id: req.params.id, entity_id: companyOf(req), is_deleted: false } });
        if (!field) return res.status(404).json({ message: 'Field not found' });
        await field.update({ is_deleted: true, active: false });
        res.json({ message: 'Field deleted' });
    } catch (error) {
        fail(res, error);
    }
};
