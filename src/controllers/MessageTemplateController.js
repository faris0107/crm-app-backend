const { MessageTemplate } = require('../models');

// The company a request is about (a Super Admin works inside a company they switched to)
const companyOf = (req) => req.user.activeEntityId || null;
const tidy = (value) => String(value ?? '').trim();

/** Adds the starter templates to a company that never had any */
exports.seedDefaults = async (entityId, transaction) => {
    const count = await MessageTemplate.count({ where: { entity_id: entityId }, transaction });
    if (count) return;
    await MessageTemplate.bulkCreate(
        MessageTemplate.DEFAULTS.map((t, i) => ({ ...t, entity_id: entityId, sort_order: i + 1 })),
        { transaction }
    );
};

/** Checks title and body; returns { title, body } or throws a 400 */
const clean = (input, partial = false) => {
    const out = {};
    if (!partial || input.title !== undefined) {
        const title = tidy(input.title).replace(/\s+/g, ' ');
        if (!title) throw Object.assign(new Error('Template name is required'), { status: 400 });
        if (title.length > MessageTemplate.TITLE_MAX) throw Object.assign(new Error(`Template name cannot exceed ${MessageTemplate.TITLE_MAX} characters`), { status: 400 });
        out.title = title;
    }
    if (!partial || input.body !== undefined) {
        const body = tidy(input.body);
        if (!body) throw Object.assign(new Error('Write the message'), { status: 400 });
        if (body.length > MessageTemplate.BODY_MAX) throw Object.assign(new Error(`The message cannot exceed ${MessageTemplate.BODY_MAX} characters`), { status: 400 });
        out.body = body;
    }
    return out;
};

const fail = (res, error) => res.status(error.status || 500).json({ message: error.message });

exports.getTemplates = async (req, res) => {
    try {
        const entityId = companyOf(req);
        if (!entityId) return res.json([]);
        res.json(await MessageTemplate.findAll({
            where: { entity_id: entityId, is_deleted: false },
            order: [['sort_order', 'ASC'], ['created_at', 'ASC']]
        }));
    } catch (error) {
        fail(res, error);
    }
};

exports.createTemplate = async (req, res) => {
    try {
        const entityId = companyOf(req);
        if (!entityId) return res.status(400).json({ message: 'Select a company first' });
        const data = clean(req.body || {});
        const maxOrder = await MessageTemplate.max('sort_order', { where: { entity_id: entityId } });
        res.status(201).json(await MessageTemplate.create({ ...data, entity_id: entityId, sort_order: (maxOrder || 0) + 1 }));
    } catch (error) {
        fail(res, error);
    }
};

exports.updateTemplate = async (req, res) => {
    try {
        const template = await MessageTemplate.findOne({ where: { id: req.params.id, entity_id: companyOf(req), is_deleted: false } });
        if (!template) return res.status(404).json({ message: 'Template not found' });
        await template.update(clean(req.body || {}, true));
        res.json(template);
    } catch (error) {
        fail(res, error);
    }
};

exports.deleteTemplate = async (req, res) => {
    try {
        const template = await MessageTemplate.findOne({ where: { id: req.params.id, entity_id: companyOf(req), is_deleted: false } });
        if (!template) return res.status(404).json({ message: 'Template not found' });
        await template.update({ is_deleted: true });
        res.json({ message: 'Template deleted' });
    } catch (error) {
        fail(res, error);
    }
};
