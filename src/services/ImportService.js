const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { Person, Timeline, LeadSource } = require('../models');
const NoteService = require('./NoteService');
const PeopleService = require('./PeopleService');
const CustomFieldService = require('./CustomFieldService');
const logger = require('../utils/logger');

const CHUNK = 500;
const MAX_ERRORS_KEPT = 50;
const JOB_TTL_MS = 60 * 60 * 1000;

/**
 * Spreadsheet headers are matched loosely (case, spaces and punctuation ignored),
 * so files from other sources import without renaming columns first.
 */
const HEADER_ALIASES = {
    name: ['name', 'fullname', 'contactname', 'advname', 'advocatename'],
    text_id: ['id', 'textid', 'enrolno', 'enrollno', 'enrolmentno', 'enrollmentno', 'regno', 'registrationno'],
    mobile: ['mobile', 'phone', 'ph', 'mobileno', 'phoneno', 'contactno', 'mobilenumber', 'phonenumber'],
    country_code: ['countrycode'],
    referred_by: ['referredby', 'referral', 'reference'],
    lead_source: ['leadsource', 'source'],
    tags: ['tags', 'tag', 'association', 'group'],
    notes: ['notes', 'note', 'remarks'],
    country: ['country'],
    state: ['state'],
    city: ['city', 'district', 'districts'],
    area: ['area', 'boothno', 'booth', 'locality'],
    follow_up_date: ['followupdate', 'followup']
};
const normalizeHeader = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
const ALIAS_TO_FIELD = Object.fromEntries(
    Object.entries(HEADER_ALIASES).flatMap(([field, aliases]) => aliases.map(a => [a, field]))
);

const cellText = (value) => {
    if (value === null || value === undefined) return '';
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value);
    return String(value).trim();
};
// Placeholders such as 0 or 000 mean "no number", not a number shared by many rows
const cleanMobile = (value) => {
    const mobile = cellText(value).replace(/[\s\-().]/g, '');
    return /^(0*|none|nil|null|na|n\/a|-)$/i.test(mobile) ? '' : mobile;
};

// Turns one spreadsheet row into contact fields
const mapRow = (row, headerMap) => {
    const out = {};
    for (const [header, value] of Object.entries(row)) {
        const field = headerMap[header];
        if (!field || out[field]) continue;
        out[field] = field === 'mobile' ? cleanMobile(value) : cellText(value);
    }
    return {
        name: out.name ? out.name.slice(0, 255) : '',
        text_id: out.text_id || null,
        mobile: out.mobile || null,
        country_code: out.country_code || '+91',
        referred_by: out.referred_by || null,
        tags: out.tags ? out.tags.split(',').map(t => t.trim()).filter(Boolean) : [],
        notes: out.notes ? out.notes.slice(0, 500) : null,
        country: out.country || null,
        state: out.state || null,
        city: out.city || null,
        area: out.area || null,
        follow_up_date: /^\d{4}-\d{2}-\d{2}$/.test(out.follow_up_date || '') ? out.follow_up_date : null,
        lead_source: out.lead_source || ''
    };
};

const readRows = (filePath) => new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'importWorker.js'), { workerData: { filePath } });
    worker.once('message', (msg) => (msg.error ? reject(new Error(`Could not read the file: ${msg.error}`)) : resolve(msg.rows)));
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error('Could not read the file')); });
});

/**
 * Imports run in the background: the upload request returns a job id at once and
 * the app polls for progress. Rows are inserted in chunks, so 100k contacts take
 * minutes instead of timing out. A row is skipped when its mobile number or ID is
 * already used in the company (or earlier in the same file).
 */
class ImportService {
    constructor() {
        this.jobs = new Map();
    }

    getJob(id, userId) {
        const job = this.jobs.get(id);
        if (!job || job.user_id !== userId) return null;
        const { user_id, entity_id, ...visible } = job;
        return visible;
    }

    async start(filePath, { entityId, userId, role, assignedTo }) {
        for (const job of this.jobs.values()) {
            if (job.entity_id === entityId && job.status === 'running') {
                fs.unlink(filePath, () => {});
                throw new PeopleService.ServiceError('Another import is already running for this company. Please wait for it to finish.', 409);
            }
        }
        try {
            await PeopleService.validateAssignee(assignedTo || null, userId, role, entityId);
        } catch (err) {
            fs.unlink(filePath, () => {});
            throw new PeopleService.ServiceError(err.message);
        }

        const job = {
            id: crypto.randomUUID(),
            user_id: userId,
            entity_id: entityId,
            status: 'running',
            phase: 'reading',
            total: 0,
            processed: 0,
            created: 0,
            skipped: 0,
            errors: [],
            started_at: new Date().toISOString(),
            finished_at: null,
            message: 'Reading file...'
        };
        this.jobs.set(job.id, job);

        setImmediate(() => {
            this.run(job, filePath, assignedTo || null)
                .catch(err => {
                    logger.error('IMPORT FAILED:', err.stack || err.message);
                    job.status = 'failed';
                    job.message = err.message;
                })
                .finally(() => {
                    job.finished_at = new Date().toISOString();
                    fs.unlink(filePath, () => {});
                    setTimeout(() => this.jobs.delete(job.id), JOB_TTL_MS).unref();
                });
        });
        return this.getJob(job.id, userId);
    }

    async run(job, filePath, assignedTo) {
        const rows = await readRows(filePath);

        const headers = rows.length ? Object.keys(rows[0]) : [];
        const headerMap = {};
        for (const h of headers) {
            const field = ALIAS_TO_FIELD[normalizeHeader(h)];
            if (field) headerMap[h] = field;
        }
        // Columns named like one of the company's own fields (e.g. "Course interested")
        const customFields = await CustomFieldService.activeFields(job.entity_id);
        const customByHeader = {};
        for (const h of headers) {
            if (headerMap[h]) continue;
            const field = customFields.find(cf => normalizeHeader(cf.label) === normalizeHeader(h));
            if (field) customByHeader[h] = field;
        }
        // Values that don't fit the field (e.g. text in a number field) are left empty
        const customValues = (row) => {
            const values = {};
            for (const [h, field] of Object.entries(customByHeader)) {
                const value = CustomFieldService.coerce(field, row[h], false);
                if (value !== undefined && value !== null) values[field.id] = value;
            }
            return Object.keys(values).length ? values : null;
        };

        if (!Object.values(headerMap).includes('name')) {
            throw new Error('No "Name" column found. Download the template to see the expected columns.');
        }

        job.total = rows.length;
        job.phase = 'importing';
        job.message = `Importing ${rows.length} rows...`;

        // Existing mobiles and IDs in the company, to skip duplicates without a query per row
        const existing = await Person.findAll({
            where: { entity_id: job.entity_id, is_deleted: false },
            attributes: ['mobile', 'text_id'],
            raw: true
        });
        const { mobileKey } = PeopleService;
        const mobiles = new Set(existing.map(p => mobileKey(p.mobile)).filter(Boolean));
        const textIds = new Set(existing.map(p => p.text_id).filter(Boolean));
        const statusId = await PeopleService.getDefaultStatusId(job.entity_id);
        // Lead source names in the file are matched to the company's list (case ignored)
        const sources = await LeadSource.findAll({ where: { entity_id: job.entity_id, is_deleted: false }, attributes: ['id', 'name'], raw: true });
        const sourceByName = new Map(sources.map(s => [s.name.toLowerCase(), s.id]));

        const addError = (rowNumber, error) => {
            job.skipped++;
            if (job.errors.length < MAX_ERRORS_KEPT) job.errors.push({ row: rowNumber, error });
        };

        for (let start = 0; start < rows.length; start += CHUNK) {
            const people = [];
            rows.slice(start, start + CHUNK).forEach((row, i) => {
                const rowNumber = start + i + 2; // +1 header row, +1 because Excel counts from 1
                const data = mapRow(row, headerMap);
                if (!data.name) return addError(rowNumber, 'Name is empty');
                const key = data.mobile ? mobileKey(data.mobile) : '';
                if (key && mobiles.has(key)) return addError(rowNumber, `Mobile ${data.mobile} already exists`);
                if (data.text_id && textIds.has(data.text_id)) return addError(rowNumber, `ID ${data.text_id} already exists`);
                if (key) mobiles.add(key);
                if (data.text_id) textIds.add(data.text_id);
                const { lead_source: sourceName, ...fields } = data;
                people.push({
                    ...fields,
                    lead_source_id: sourceName ? (sourceByName.get(sourceName.toLowerCase()) || null) : null,
                    custom_fields: customValues(row),
                    id: crypto.randomUUID(),
                    entity_id: job.entity_id,
                    status_id: statusId,
                    assigned_to: assignedTo,
                    created_by: job.user_id
                });
            });

            if (people.length) {
                await Person.bulkCreate(people, { validate: false });
                await Timeline.bulkCreate(people.map(p => ({
                    person_id: p.id,
                    user_id: job.user_id,
                    action: assignedTo ? 'Imported from Excel and assigned' : 'Imported from Excel',
                    entity_id: job.entity_id,
                    kinds: Timeline.kindsText(['created'])
                })));
                job.created += people.length;
            }
            job.processed = Math.min(start + CHUNK, rows.length);
            await new Promise(resolve => setImmediate(resolve)); // keep the server responsive
        }

        // Notes column of the file becomes each contact's first note in the notes history
        try {
            await NoteService.backfillFromContacts();
        } catch (e) {
            logger.error('Import notes history:', e.message);
        }

        job.status = 'done';
        job.phase = 'done';
        job.message = `Imported ${job.created} contacts` + (job.skipped ? `, skipped ${job.skipped}` : '');
        logger.info(`Import ${job.id}: ${job.message}`);
    }
}

module.exports = new ImportService();
