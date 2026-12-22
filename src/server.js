const express = require('express');
const { Op } = require('sequelize');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const bcrypt = require('bcryptjs');
const swaggerUi = require('swagger-ui-express');
const swaggerSpecs = require('./config/swagger.config');
const { sequelize } = require('./models');
const logger = require('./utils/logger');
require('dotenv').config();

const app = express();

// --- Security Check ---
if (!process.env.JWT_SECRET) {
    console.error('❌ CRITICAL ERROR: JWT_SECRET is not defined in environment variables.');
    process.exit(1);
}

const simpleRateLimiter = require('./middleware/rateLimiter.middleware');

// --- Middleware ---
app.disable('x-powered-by'); // Extra precaution

// Tight Helmet configuration
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            "default-src": ["'self'"],
            "script-src": ["'self'", "'unsafe-inline'"],
            "style-src": ["'self'", "'unsafe-inline'"],
            "img-src": ["'self'", "data:", "https:"],
        },
    },
    xssFilter: true,
    noSniff: true,
    referrerPolicy: { policy: "same-origin" },
}));

// Restricted CORS
app.use(cors({
    origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-company-context'],
    credentials: true,
}));
app.use(morgan('dev'));
app.use(logger.request);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// --- Documentation ---
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpecs));

// --- Routes ---
// Auth routes get rate limited to prevent brute force
app.use('/api/auth', simpleRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 50, // limit each IP to 50 requests per windowMs
    message: 'Too many login attempts, please try again after 15 minutes'
}), require('./routes/auth.routes'));

app.use('/api/people', require('./routes/people.routes'));
app.use('/api/users', require('./routes/user.routes'));
app.use('/api/statuses', require('./routes/status.routes'));
app.use('/api/companies', require('./routes/company.routes'));
app.use('/api/roles', require('./routes/role.routes'));
app.use('/api/lead-sources', require('./routes/leadSource.routes'));
app.use('/api/message-templates', require('./routes/messageTemplate.routes'));
app.use('/api/custom-fields', require('./routes/customField.routes'));

// --- Health Check ---
app.get('/health', (req, res) => res.json({ status: 'UP', timestamp: new Date() }));
app.get('/', (req, res) => res.json({ service: 'Imaniya Kavalai CRM API', status: 'UP', health: '/health', docs: '/api-docs' }));

// --- Error Handler ---
app.use((err, req, res, next) => {
    logger.error(err.message, err.stack);
    res.status(err.status || 500).json({
        message: err.message || 'Internal Server Error'
    });
});

const PORT = process.env.PORT || 5000;

const initializeDatabase = async () => {
    const { Entity, User, Status, Role } = require('./models');
    console.log('🌱 Initializing/Updating default data...');

    // Drop global unique constraints that prevent multi-company usage
    try {
        const drop = async (tableName) => {
            const [indexes] = await sequelize.query(`SHOW INDEX FROM ${tableName} WHERE Key_name != 'PRIMARY'`);
            for (let idx of indexes) {
                if (idx.Non_unique === 0 && idx.Key_name !== 'PRIMARY') {
                    console.log(`Dropping unique index ${idx.Key_name} from ${tableName}`);
                    try { await sequelize.query(`ALTER TABLE ${tableName} DROP INDEX ${idx.Key_name}`); } catch(e) {}
                }
            }
        };
        const { Person } = require('./models');
        // Real table names (lowercase on Linux MySQL, where names are case-sensitive)
        await drop(`\`${User.getTableName()}\``);
        await drop(`\`${Person.getTableName()}\``);
    } catch(e) { console.error('Error dropping constraints', e); }

    // Companies saved with an empty email or mobile stored '' (unique), which blocked the next
    // company without one. Empty means NULL; MySQL allows any number of NULLs in a unique index.
    try {
        for (const field of ['primary_email', 'primary_mobile']) {
            const [count] = await Entity.update({ [field]: null }, { where: { [field]: '' } });
            if (count) console.log(`Cleared empty ${field} on ${count} companies`);
        }
    } catch (e) { console.error('Error clearing empty company fields', e.message); }

    // 1. Seed Global Roles
    const defaultRoles = [
        { name: 'SUPERADMIN', description: 'Total system access', is_system: true, entity_id: null }
    ];

    const rolesMap = {};
    for (const r of defaultRoles) {
        const [role] = await Role.findOrCreate({
            where: { name: r.name, entity_id: null },
            defaults: r
        });
        rolesMap[r.name] = role.id;
    }

    // 2. Ensure ALL companies have default roles and statuses
    const allCompanies = await Entity.findAll({ where: { is_deleted: false } });

    // Default lead sources for companies that have none yet
    try {
        const { seedDefaults } = require('./controllers/LeadSourceController');
        for (const company of allCompanies) await seedDefaults(company.id);
    } catch (e) { console.error('Error adding default lead sources', e.message); }

    // Starter WhatsApp templates for companies that never had any
    try {
        const { seedDefaults } = require('./controllers/MessageTemplateController');
        for (const company of allCompanies) await seedDefaults(company.id);
    } catch (e) { console.error('Error adding starter message templates', e.message); }

    // Notes written before the notes history existed become each contact's first note
    try {
        const added = await require('./services/NoteService').backfillFromContacts();
        if (added) console.log(`Moved ${added} contact notes into the notes history`);
    } catch (e) { console.error('Error moving notes into the history', e.message); }
    for (const company of allCompanies) {
        // Migration: Rename existing 'STAFF' roles to 'L1' (any casing)
        await Role.update(
            { name: 'L1', description: 'Level 1 Manager' },
            {
                where: {
                    name: { [Op.like]: '%staff%' },
                    entity_id: company.id
                }
            }
        ).catch(() => {
            // Fallback for DBs that don't support iLike (like SQLite)
            return Role.update(
                { name: 'L1', description: 'Level 1 Manager' },
                { where: { name: 'STAFF', entity_id: company.id } }
            );
        });

        // Roles for this company
        const companyRoles = [
            { name: 'ADMIN', description: 'Company overall administrator', is_system: false, entity_id: company.id },
            { name: 'L1', description: 'Level 1 Manager', is_system: false, entity_id: company.id },
            { name: 'L2', description: 'Level 2 Supervisor', is_system: false, entity_id: company.id },
            { name: 'USER', description: 'Standard platform users', is_system: false, entity_id: company.id }
        ];
        for (const dr of companyRoles) {
            await Role.findOrCreate({
                where: { name: dr.name, entity_id: company.id },
                defaults: dr
            });
        }

        // Statuses for this company
        const statuses = [
            { name: 'New Lead', color: '#10B981', entity_id: company.id, sort_order: 1 },
            { name: 'In Progress', color: '#3B82F6', entity_id: company.id, sort_order: 2 },
            { name: 'Following Up', color: '#F59E0B', entity_id: company.id, sort_order: 3 },
            { name: 'Lost', color: '#EF4444', entity_id: company.id, sort_order: 4 }
        ];
        for (const ds of statuses) {
            await Status.findOrCreate({
                where: { name: ds.name, entity_id: company.id },
                defaults: ds
            });
        }
    }

    // 3. Create/Update System Super Admin
    const hashedPassword = await bcrypt.hash('admin123', 10);
    const [user, created] = await User.findOrCreate({
        where: { email: 'admin@test.com' },
        defaults: {
            name: 'System Super Admin',
            role_id: rolesMap['SUPERADMIN'],
            password: hashedPassword,
            entity_id: null
        }
    });

    if (!created) {
        if (!user.password) user.password = hashedPassword;
        user.role_id = rolesMap['SUPERADMIN'];
        user.entity_id = null; // Ensure Super Admin is global
        await user.save();
    }
    console.log(`✅ Initialization complete. Verified ${allCompanies.length} companies.`);
};

// Add newly introduced columns to tables that already exist (sync() skips existing tables)
const DEFAULT_STATUS_ORDER = ['New Lead', 'In Progress', 'Following Up', 'Lost'];

const addMissingColumns = async () => {
    const { Person, Status, User, Timeline } = require('./models');
    const qi = sequelize.getQueryInterface();
    const added = [];

    for (const model of [Person, Status, User, Timeline]) {
        const table = model.getTableName();
        const existing = await qi.describeTable(table);
        for (const col of model.LATE_COLUMNS) {
            if (!existing[col]) {
                const { type, allowNull, defaultValue } = model.rawAttributes[col];
                await qi.addColumn(table, col, { type, allowNull, defaultValue });
                console.log(`Added column ${col} to ${table}`);
                added.push(`${table}.${col}`);
            }
        }
    }

    // The activity report reads the timeline by company and date
    try {
        const table = Timeline.getTableName();
        const indexes = await qi.showIndex(table);
        if (!indexes.some(i => i.name === 'timelines_entity_created')) {
            await qi.addIndex(table, ['entity_id', 'created_at'], { name: 'timelines_entity_created' });
            console.log('Added index timelines_entity_created');
        }
    } catch (e) { console.error('Error adding the timeline index', e.message); }

    // First time sort_order exists: order existing statuses per company,
    // default statuses first (in seed order), then custom ones by creation date
    if (added.includes(`${Status.getTableName()}.sort_order`)) {
        const all = await Status.findAll({ order: [['created_at', 'ASC']] });
        const byEntity = {};
        for (const s of all) (byEntity[s.entity_id] ||= []).push(s);
        for (const list of Object.values(byEntity)) {
            const rank = (s) => {
                const i = DEFAULT_STATUS_ORDER.indexOf(s.name);
                return i === -1 ? DEFAULT_STATUS_ORDER.length : i;
            };
            const sorted = [...list].sort((a, b) => rank(a) - rank(b)); // stable: keeps creation order
            for (let i = 0; i < sorted.length; i++) {
                await sorted[i].update({ sort_order: i + 1 });
            }
        }
        console.log(`Backfilled sort_order for ${all.length} statuses`);
    }
};

// sync() without { alter } only creates missing tables; it never modifies existing ones
sequelize.authenticate()
    .then(() => sequelize.sync())
    .then(addMissingColumns)
    .then(async () => {
    console.log('✅ Database connected and synced');
    await initializeDatabase();
    app.listen(PORT, () => {
        console.log('\n******************************************');
        console.log(`🚀 IMANIYA KAVALAI SERVER STARTING AT: ${new Date().toISOString()}`);
        console.log(`Backend listening on port ${PORT}`);
        console.log('******************************************\n');
        console.log('📖 API Docs: /api-docs');
    });
}).catch(err => {
    console.error('❌ Database connection failed:', err);
});

module.exports = app;
