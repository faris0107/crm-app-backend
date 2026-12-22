const crypto = require('crypto');
const { sequelize, Person, PersonNote, Timeline, User } = require('../models');

/**
 * Notes history of a contact. Notes are added and deleted, never edited.
 * The contact's own "notes" column keeps a copy of the newest note, so the list
 * search and the Excel export keep working as before.
 */
class NoteService {
    clean(text) {
        const value = String(text || '').trim();
        if (!value) {
            const e = new Error('Write a note first');
            e.status = 400;
            throw e;
        }
        if (value.length > PersonNote.MAX_LENGTH) {
            const e = new Error(`A note cannot exceed ${PersonNote.MAX_LENGTH} characters`);
            e.status = 400;
            throw e;
        }
        return value;
    }

    /** Adds a note to a contact (and a timeline line). Returns the note with its author. */
    async add(person, text, userId, { transaction, timeline = true } = {}) {
        const value = this.clean(text);
        const note = await PersonNote.create({
            person_id: person.id, entity_id: person.entity_id, user_id: userId, text: value
        }, { transaction });
        await Person.update({ notes: value.slice(0, 500) }, { where: { id: person.id }, transaction, silent: true });
        if (timeline) {
            await Timeline.create({ person_id: person.id, user_id: userId, action: 'Note added', entity_id: person.entity_id, kinds: Timeline.kindsText(['note']) }, { transaction });
        }
        return PersonNote.findByPk(note.id, { include: [{ model: User, attributes: ['name'] }], transaction });
    }

    /** Deletes a note: its writer, a company Admin or a system admin may */
    async remove(person, noteId, user) {
        const note = await PersonNote.findOne({ where: { id: noteId, person_id: person.id } });
        if (!note) {
            const e = new Error('Note not found');
            e.status = 404;
            throw e;
        }
        const isAdmin = !user.entity_id || user.role === 'ADMIN' || user.role === 'SUPERADMIN';
        if (!isAdmin && String(note.user_id) !== String(user.id)) {
            const e = new Error('Only the person who wrote this note, or an Admin, can delete it');
            e.status = 403;
            throw e;
        }
        await note.destroy();
        const latest = await PersonNote.findOne({ where: { person_id: person.id }, order: [['created_at', 'DESC']] });
        await Person.update({ notes: latest ? latest.text.slice(0, 500) : null }, { where: { id: person.id }, silent: true });
        await Timeline.create({ person_id: person.id, user_id: user.id, action: 'Note deleted', entity_id: person.entity_id });
    }

    /**
     * Contacts that have text in their notes column but no notes history yet (notes written
     * before the history existed, or imported from Excel) get that text as their first note.
     * Returns how many notes were added.
     */
    async backfillFromContacts() {
        const people = Person.getTableName();
        const notes = PersonNote.getTableName();
        const [rows] = await sequelize.query(
            `SELECT p.id, p.entity_id, p.notes, COALESCE(p.updated_by, p.created_by) AS user_id,
                    COALESCE(p.updated_at, p.created_at) AS written_at
               FROM \`${people}\` p
              WHERE p.notes IS NOT NULL AND p.notes <> ''
                AND NOT EXISTS (SELECT 1 FROM \`${notes}\` n WHERE n.person_id = p.id)
              LIMIT 50000`
        );
        if (!rows.length) return 0;
        for (let i = 0; i < rows.length; i += 1000) {
            // Inserted as-is so each note keeps the date it was written
            await sequelize.getQueryInterface().bulkInsert(notes, rows.slice(i, i + 1000).map(r => ({
                id: crypto.randomUUID(),
                person_id: r.id,
                entity_id: r.entity_id,
                user_id: r.user_id,
                text: String(r.notes).slice(0, PersonNote.MAX_LENGTH),
                created_at: r.written_at || new Date(),
                updated_at: r.written_at || new Date(),
            })));
        }
        return rows.length;
    }
}

module.exports = new NoteService();
