// Company documents: policies, procedures, RAMS templates and forms kept by reference number.
// Files live in the database, never in the build. Uploading a reference that is already there supersedes the old copy.
const express = require('express');
const multer = require('multer');
const { q, pool } = require('../lib/db');
const { requireUser } = require('../lib/auth');
const { clean } = require('../lib/util');

const r = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const view = requireUser();
const admin = requireUser('admin');

const CATEGORIES = ['Policies', 'Procedures', 'RAMS', 'Environmental', 'Forms', 'Other'];
const KIND = { POL: 'Policies', PRO: 'Procedures', RAMS: 'RAMS', RA: 'RAMS', MS: 'RAMS', EMS: 'Environmental', CF: 'Forms' };
const TYPES = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS company_documents (
  id SERIAL PRIMARY KEY,
  category TEXT NOT NULL,
  reference TEXT,
  title TEXT NOT NULL,
  revision TEXT,
  current BOOLEAN NOT NULL DEFAULT TRUE,
  file_name TEXT NOT NULL,
  file_mime TEXT NOT NULL,
  file_data BYTEA NOT NULL,
  uploaded_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS company_documents_ref_idx ON company_documents (reference);`;

// "OS-POL-001 Rev 01 - HSEQ Policy.pdf" carries its own reference, revision, title and type.
function fromName(name) {
  const base = name.replace(/\.[a-z0-9]+$/i, '').trim();
  const m = /^([A-Z]{2,5}-([A-Z]{2,5})-[A-Z0-9]+)\s*(?:Rev\s*(\d+))?\s*(?:-\s*)?(.*)$/i.exec(base);
  if (!m) return { reference: null, revision: null, title: base, category: 'Other' };
  return { reference: m[1].toUpperCase(), revision: m[3] || null, title: m[4] || base, category: KIND[m[2].toUpperCase()] || 'Other' };
}

r.get('/', view, async (req, res) => {
  const rows = (await q('SELECT id, category, reference, title, revision, current, file_name, uploaded_by, created_at FROM company_documents ORDER BY current DESC, reference NULLS LAST, title, created_at DESC')).rows;
  res.json({ categories: CATEGORIES, rows });
});

r.post('/', admin, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file.' });
  const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (!TYPES[ext]) return res.status(400).json({ error: 'Only PDF, Word and Excel files can go here.' });
  if (ext === 'pdf' && req.file.buffer.subarray(0, 5).toString() !== '%PDF-') return res.status(400).json({ error: 'That file is not a readable PDF.' });
  const d = fromName(name);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    let replaced = 0;
    if (d.reference) replaced = (await c.query('UPDATE company_documents SET current = FALSE WHERE reference = $1 AND current', [d.reference])).rowCount;
    const row = (await c.query(`INSERT INTO company_documents (category, reference, title, revision, file_name, file_mime, file_data, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [d.category, d.reference, clean(d.title, 200), d.revision, clean(name, 200), TYPES[ext], req.file.buffer, req.user.name])).rows[0];
    await c.query('COMMIT');
    res.json({ id: row.id, replaced });
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
});

r.put('/:id', admin, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.title)) return res.status(400).json({ error: 'Give it a title.' });
  if (!CATEGORIES.includes(b.category)) return res.status(400).json({ error: 'Choose a section.' });
  const out = await q('UPDATE company_documents SET title = $2, reference = $3, revision = $4, category = $5 WHERE id = $1', [req.params.id, clean(b.title, 200), clean(b.reference, 40), clean(b.revision, 10), b.category]);
  if (!out.rowCount) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});

r.delete('/:id', admin, async (req, res) => { await q('DELETE FROM company_documents WHERE id = $1', [req.params.id]); res.json({ ok: true }); });

r.get('/:id/file', view, async (req, res) => {
  const f = (await q('SELECT file_name, file_mime, file_data FROM company_documents WHERE id = $1', [req.params.id])).rows[0];
  if (!f) return res.status(404).end();
  const show = f.file_mime === TYPES.pdf && !req.query.download;
  res.setHeader('Content-Type', f.file_mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${show ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.file_name)}`);
  res.send(f.file_data);
});

module.exports = r;
module.exports.SCHEMA = SCHEMA;
