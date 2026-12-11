// Staff hours: one figure per person per day, entered a week at a time by the office or a supervisor.
// A simple timesheet with a CSV for payroll; no rates or costs here.
const express = require('express');
const { q } = require('../lib/db');
const { requireUser } = require('../lib/auth');
const { csv } = require('../lib/util');

const r = express.Router();
const view = requireUser();
const edit = requireUser('manager');
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// The Monday of the week a date falls in (today in the UK if none given).
function monday(iso) {
  const base = isDate(iso) ? iso : new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  const d = new Date(base + 'T12:00:00Z');
  return addDays(base, -((d.getUTCDay() + 6) % 7));
}

// One week: everyone currently working (plus anyone with hours that week), and what has been entered.
r.get('/', view, async (req, res) => {
  const from = monday(req.query.week), to = addDays(from, 6);
  const entries = (await q("SELECT operative_id, to_char(work_date, 'YYYY-MM-DD') AS work_date, hours::float AS hours FROM staff_hours WHERE work_date BETWEEN $1 AND $2", [from, to])).rows;
  const people = (await q(`SELECT id, full_name, role, office FROM operatives
      WHERE active OR id IN (SELECT operative_id FROM staff_hours WHERE work_date BETWEEN $1 AND $2) ORDER BY office, full_name`, [from, to])).rows;
  res.json({ from, to, days: [0, 1, 2, 3, 4, 5, 6].map(i => addDays(from, i)), people, entries });
});

// Save a week: each cell sent replaces what was there; an empty or zero cell clears it.
r.put('/', edit, async (req, res) => {
  const cells = Array.isArray((req.body || {}).cells) ? req.body.cells.slice(0, 5000) : [];
  for (const c of cells) {
    const id = parseInt(c.operative_id, 10), h = c.hours === '' || c.hours == null ? 0 : Number(c.hours);
    if (!id || !isDate(c.date)) continue;
    if (!Number.isFinite(h) || h < 0 || h > 24) return res.status(400).json({ error: 'Hours for a day need to be between 0 and 24.' });
    if (!h) await q('DELETE FROM staff_hours WHERE operative_id = $1 AND work_date = $2', [id, c.date]);
    else await q(`INSERT INTO staff_hours (operative_id, work_date, hours, entered_by) VALUES ($1,$2,$3,$4)
        ON CONFLICT (operative_id, work_date) DO UPDATE SET hours = EXCLUDED.hours, entered_by = EXCLUDED.entered_by, updated_at = NOW()`, [id, c.date, h, req.user.name]);
  }
  res.json({ ok: true });
});

// For payroll: one line per person per day between two dates (defaults to the week asked for).
r.get('/hours.csv', view, async (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : monday(req.query.week), to = isDate(req.query.to) ? req.query.to : addDays(from, 6);
  const rows = (await q(`SELECT o.full_name, o.role, to_char(h.work_date, 'DD/MM/YYYY') AS day, to_char(h.work_date, 'Dy') AS dow, h.hours::float AS hours
      FROM staff_hours h JOIN operatives o ON o.id = h.operative_id WHERE h.work_date BETWEEN $1 AND $2 ORDER BY o.full_name, h.work_date`, [from, to])).rows;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="staff-hours ${from} to ${to}.csv"`);
  res.send(csv(rows, [{ label: 'Name', key: 'full_name' }, { label: 'Role', key: 'role' }, { label: 'Day', key: 'dow' }, { label: 'Date', key: 'day' }, { label: 'Hours', key: 'hours' }]));
});

module.exports = r;
