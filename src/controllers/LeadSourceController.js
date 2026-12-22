const { LeadSource, Person } = require('../models');
const { Op } = require('sequelize');

const NAME_MAX = 100;

// The company a request is about (a Super Admin works inside a company they switched to)
const companyOf = (req) => req.user.activeEntityId || null;

/** Adds the default sources to a company that has none yet */
exports.seedDefaults = async (entityId, transaction) => {
    const count = await LeadSource.count({ where: { entity_id: entityId }, transaction });
    if (count) return;
    await LeadSource.bulkCreate(
        LeadSource.DEFAULTS.map((name, i) => ({ name, entity_id: entityId, sort_order: i + 1 })),
        { transaction }
    );
};

// GET /lead-sources?all=true  (all=true also lists switched-off ones, for the manage screen)
exports.getLeadSources = async (req, res) => {
    try {
        const entityId = companyOf(req);
        if (!entityId) return res.json([]);
        const where = { entity_id: entityId, is_deleted: false };
        if (req.query.all !== 'true') where.active = true;
        const sources = await LeadSource.findAll({ where, order: [['sort_order', 'ASC'], ['name', 'ASC']] });
        res.json(sources);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const cleanName = (value) => String(value || '').trim().replace(/\s+/g, ' ');

const nameTaken = (entityId, name, excludeId) => LeadSource.findOne({
    where: { entity_id: entityId, is_deleted: false, name, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }
});

exports.createLeadSource = async (req, res) => {
    try {
        const entityId = companyOf(req);
        if (!entityId) return res.status(400).json({ message: 'Select a company first' });
        const name = cleanName(req.body.name);
        if (!name) return res.status(400).json({ message: 'Lead source name is required' });
        if (name.length > NAME_MAX) return res.status(400).json({ message: `Lead source name cannot exceed ${NAME_MAX} characters` });
        if (await nameTaken(entityId, name)) return res.status(400).json({ message: 'This lead source already exists' });
        const maxOrder = await LeadSource.max('sort_order', { where: { entity_id: entityId } });
        const source = await LeadSource.create({ name, entity_id: entityId, sort_order: (maxOrder || 0) + 1 });
        res.status(201).json(source);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.updateLeadSource = async (req, res) => {
    try {
        const entityId = companyOf(req);
        const source = await LeadSource.findOne({ where: { id: req.params.id, entity_id: entityId, is_deleted: false } });
        if (!source) return res.status(404).json({ message: 'Lead source not found' });
        const changes = {};
        if (req.body.name !== undefined) {
            const name = cleanName(req.body.name);
            if (!name) return res.status(400).json({ message: 'Lead source name is required' });
            if (name.length > NAME_MAX) return res.status(400).json({ message: `Lead source name cannot exceed ${NAME_MAX} characters` });
            if (await nameTaken(entityId, name, source.id)) return res.status(400).json({ message: 'This lead source already exists' });
            changes.name = name;
        }
        if (req.body.active !== undefined) changes.active = !!req.body.active;
        await source.update(changes);
        res.json(source);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// Removed from the list; contacts that already have it keep showing its name
exports.deleteLeadSource = async (req, res) => {
    try {
        const entityId = companyOf(req);
        const source = await LeadSource.findOne({ where: { id: req.params.id, entity_id: entityId, is_deleted: false } });
        if (!source) return res.status(404).json({ message: 'Lead source not found' });
        await source.update({ is_deleted: true, active: false });
        const used = await Person.count({ where: { lead_source_id: source.id, is_deleted: false } });
        res.json({ message: 'Lead source deleted', used });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};
