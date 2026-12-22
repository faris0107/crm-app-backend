const { CustomField } = require('../models');

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const bad = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * One value for a field, checked against its type. '' / null mean "no value" (returns null).
 * strict=false (Excel import) returns undefined for a value that doesn't fit instead of an error.
 */
const coerce = (field, raw, strict = true) => {
    if (raw === null || raw === undefined) return null;
    if (field.type === 'date' && raw instanceof Date && !isNaN(raw)) return raw.toISOString().slice(0, 10);
    const text = String(raw).trim();
    if (!text) return null;
    const fail = (message) => { if (strict) throw bad(message); return undefined; };
    switch (field.type) {
        case 'number': {
            const n = Number(text.replace(/,/g, ''));
            return Number.isFinite(n) ? n : fail(`${field.label} must be a number`);
        }
        case 'date': {
            const value = text.slice(0, 10);
            return DATE_ONLY.test(value) && !isNaN(Date.parse(value)) ? value : fail(`${field.label} must be a date (YYYY-MM-DD)`);
        }
        case 'choice': {
            const match = (field.options || []).find(o => o.toLowerCase() === text.toLowerCase());
            return match || fail(`${field.label}: pick one of the choices`);
        }
        default:
            return text.length <= CustomField.TEXT_MAX ? text : fail(`${field.label} cannot exceed ${CustomField.TEXT_MAX} characters`);
    }
};

const sameValue = (a, b) => String(a ?? '') === String(b ?? '');

module.exports = {
    coerce,

    /** The company's fields that are switched on, in their order */
    activeFields(entityId) {
        if (!entityId) return Promise.resolve([]);
        return CustomField.findAll({
            where: { entity_id: entityId, is_deleted: false, active: true },
            order: [['sort_order', 'ASC'], ['created_at', 'ASC']]
        });
    },

    /**
     * Merges values sent by the app into a contact's saved values.
     * Only the company's switched-on fields are taken; values of other fields are kept as they were.
     * Returns { values, changed: [label + new value text] }.
     */
    async merge(input, entityId, existing) {
        const saved = existing && typeof existing === 'object' ? { ...existing } : {};
        if (input === undefined) return { values: saved, changed: [] };
        if (input === null || typeof input !== 'object' || Array.isArray(input)) throw bad('Custom fields must be an object');
        const fields = await this.activeFields(entityId);
        const changed = [];
        for (const field of fields) {
            if (!(field.id in input)) continue;
            const value = coerce(field, input[field.id]);
            if (sameValue(value, saved[field.id])) continue;
            if (value === null) delete saved[field.id];
            else saved[field.id] = value;
            changed.push(value === null ? `${field.label} cleared` : `${field.label}: ${value}`);
        }
        return { values: saved, changed };
    },
};
