// Accreditations: each scheme the company holds (Constructionline, CHAS and so on), where it stands,
// and the sections inside it. Everyone with a login can see it; Safety Simplified keeps it up to date.
const express = require('express');
const { q } = require('../lib/db');
const { requireUser } = require('../lib/auth');
const { clean } = require('../lib/util');

const r = express.Router();
const view = requireUser();
const owner = requireUser('owner');
const date = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
const SCHEME = ['verified', 'progress', 'expired'];
const ITEM = ['verified', 'assessing', 'action', 'not_submitted', 'expired'];
const pick = (list, v, d) => (list.includes(v) ? v : d);

r.get('/', view, async (req, res) => {
  const schemes = (await q('SELECT * FROM accreditations ORDER BY sort, id')).rows;
  const items = (await q('SELECT * FROM accreditation_items ORDER BY sort, id')).rows;
  res.json({ rows: schemes.map(s => ({ ...s, items: items.filter(i => i.accreditation_id === s.id) })) });
});

r.post('/', owner, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.scheme)) return res.status(400).json({ error: 'Enter the name of the scheme.' });
  const row = (await q(`INSERT INTO accreditations (scheme, level, member_no, status, expires_on, summary, updated_by, sort)
    VALUES ($1,$2,$3,$4,$5,$6,$7,(SELECT COALESCE(MAX(sort), 0) + 1 FROM accreditations)) RETURNING id`,
    [clean(b.scheme, 80), clean(b.level, 60) || null, clean(b.member_no, 60) || null, pick(SCHEME, b.status, 'progress'), date(b.expires_on), clean(b.summary, 600) || null, req.user.name])).rows[0];
  res.json({ id: row.id });
});

r.put('/:id', owner, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.scheme)) return res.status(400).json({ error: 'Enter the name of the scheme.' });
  const out = await q(`UPDATE accreditations SET scheme = $2, level = $3, member_no = $4, status = $5, expires_on = $6, summary = $7, updated_by = $8, updated_at = NOW() WHERE id = $1`,
    [req.params.id, clean(b.scheme, 80), clean(b.level, 60) || null, clean(b.member_no, 60) || null, pick(SCHEME, b.status, 'progress'), date(b.expires_on), clean(b.summary, 600) || null, req.user.name]);
  if (!out.rowCount) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});

r.delete('/:id', owner, async (req, res) => {
  await q('DELETE FROM accreditations WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

const touch = id => q('UPDATE accreditations SET updated_at = NOW() WHERE id = $1', [id]);

r.post('/:id/items', owner, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.name)) return res.status(400).json({ error: 'Enter the name of the section.' });
  if (!(await q('SELECT 1 FROM accreditations WHERE id = $1', [req.params.id])).rows[0]) return res.status(404).json({ error: 'Not found.' });
  await q(`INSERT INTO accreditation_items (accreditation_id, name, status, expires_on, note, sort)
    VALUES ($1,$2,$3,$4,$5,(SELECT COALESCE(MAX(sort), 0) + 1 FROM accreditation_items WHERE accreditation_id = $1))`,
    [req.params.id, clean(b.name, 120), pick(ITEM, b.status, 'not_submitted'), date(b.expires_on), clean(b.note, 400) || null]);
  await touch(req.params.id);
  res.json({ ok: true });
});

r.put('/items/:id', owner, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.name)) return res.status(400).json({ error: 'Enter the name of the section.' });
  const row = (await q('UPDATE accreditation_items SET name = $2, status = $3, expires_on = $4, note = $5, updated_at = NOW() WHERE id = $1 RETURNING accreditation_id',
    [req.params.id, clean(b.name, 120), pick(ITEM, b.status, 'not_submitted'), date(b.expires_on), clean(b.note, 400) || null])).rows[0];
  if (!row) return res.status(404).json({ error: 'Not found.' });
  await touch(row.accreditation_id);
  res.json({ ok: true });
});

r.delete('/items/:id', owner, async (req, res) => {
  const row = (await q('DELETE FROM accreditation_items WHERE id = $1 RETURNING accreditation_id', [req.params.id])).rows[0];
  if (row) await touch(row.accreditation_id);
  res.json({ ok: true });
});

module.exports = r;
