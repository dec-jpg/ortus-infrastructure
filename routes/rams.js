// RAMS built inside the portal: a master (method statement, risk assessments, COSHH) kept by Safety Simplified,
// and a site RAMS per job made from the master plus the site sheet. Issuing one renders the PDF onto the job
// (read only) and puts a short site briefing on the job pack for the lads to confirm.
const express = require('express');
const { q } = require('../lib/db');
const client = require('../lib/client');
const { requireUser } = require('../lib/auth');
const { clean } = require('../lib/util');
const { render } = require('../lib/ramspdf');

const r = express.Router();
const view = requireUser();
const edit = requireUser('manager');
const owner = requireUser('owner');
const date = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
const ddmmyy = iso => { const [y, m, d] = iso.split('-'); return `${d}-${m}-${y.slice(2)}`; };
const monthYear = iso => (iso ? new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');

async function currentMaster() {
  const m = (await q('SELECT * FROM rams_masters ORDER BY version DESC LIMIT 1')).rows[0];
  if (!m) throw Object.assign(new Error('No RAMS master has been set up for this portal yet.'), { status: 400 });
  return m;
}
function pdfBuffer(doc) {
  return new Promise((resolve, reject) => { const chunks = []; doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
}

// The document for a job is the company core plus that job's own sections and add-ons, in order.
const partsOf = async jobId => (await q('SELECT id, kind, title, body, note, sort, created_by, updated_at FROM rams_parts WHERE job_id = $1 ORDER BY sort, id', [jobId])).rows;
function compose(master, parts) {
  const ps = parts || [];
  return { ...master,
    // the job's own sections sit after the core method and before the core's closing sections (health, PPE, emergency)
    sections: [...(master.sections || []).filter(x => !x.after), ...ps.filter(p => (p.body.blocks || []).length).map(p => ({ label: p.title, blocks: p.body.blocks })), ...(master.sections || []).filter(x => x.after)],
    risks: [...(master.risks || []), ...ps.flatMap(p => p.body.risks || [])],
    coshh: [...(master.coshh || []), ...ps.flatMap(p => p.body.coshh || [])] };
}
const partBody = b => ({ blocks: Array.isArray(b && b.blocks) ? b.blocks : [], risks: Array.isArray(b && b.risks) ? b.risks : [], coshh: Array.isArray(b && b.coshh) ? b.coshh : [] });

// ---------- master ----------
r.get('/master', view, async (req, res) => {
  const m = (await q('SELECT * FROM rams_masters ORDER BY version DESC LIMIT 1')).rows[0] || null;
  const versions = (await q('SELECT id, version, note, created_by, created_at FROM rams_masters ORDER BY version DESC')).rows;
  res.json({ master: m, versions });
});

// Saving the master always makes a new version; nothing issued before changes.
r.put('/master', owner, async (req, res) => {
  const b = req.body || {}, body = b.body;
  if (!body || !Array.isArray(body.sections) || !Array.isArray(body.risks)) return res.status(400).json({ error: 'The master needs its sections and risk assessments.' });
  const prev = (await q('SELECT version FROM rams_masters ORDER BY version DESC LIMIT 1')).rows[0];
  const version = prev ? prev.version + 1 : 1;
  const row = (await q('INSERT INTO rams_masters (version, title, body, note, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, version',
    [version, clean(body.title, 120) || 'Method Statement & Risk Assessments', JSON.stringify(body), clean(b.note, 300), req.user.name])).rows[0];
  res.json({ id: row.id, version: row.version });
});

// ---------- site RAMS ----------
r.get('/jobs/:id', view, async (req, res) => {
  const rows = (await q(`SELECT rs.id, rs.ref, rs.issue_no, rs.issue_date, rs.fields, rs.status, rs.document_id, rs.briefing_id, rs.created_by, rs.created_at, m.version AS master_version,
      (SELECT COUNT(*)::int FROM signoffs s WHERE s.document_id = rs.briefing_id) AS briefed
      FROM rams rs JOIN rams_masters m ON m.id = rs.master_id WHERE rs.job_id = $1 ORDER BY rs.issue_no DESC`, [req.params.id])).rows;
  const m = (await q('SELECT id, version, body FROM rams_masters ORDER BY version DESC LIMIT 1')).rows[0] || null;
  // Next issue number follows whatever is current on the job, including a RAMS uploaded as a file (its revision, if numeric).
  const cur = (await q("SELECT revision FROM documents WHERE job_id = $1 AND kind = 'rams' AND current ORDER BY created_at DESC LIMIT 1", [req.params.id])).rows[0];
  const curNo = cur && /^\d+$/.test(cur.revision || '') ? parseInt(cur.revision, 10) : null;
  const next = Math.max(rows[0] ? rows[0].issue_no + 1 : 1, curNo !== null ? curNo + 1 : 1);
  const job = (await q('SELECT ref, notes FROM jobs WHERE id = $1', [req.params.id])).rows[0] || {};
  const last = rows[0] ? rows[0].fields || {} : {};
  res.json({ rows, next_issue: next, parts: await partsOf(req.params.id), scale: m ? m.body.scale || 3 : 3,
    defaults: m ? { ...(m.body.defaults || {}), ...(last.scope ? { scope: last.scope } : job.notes ? { scope: job.notes } : {}), ref: (rows[0] && rows[0].ref) || job.ref || m.body.ref || '', master_version: m.version } : null });
});

// Make and issue a site RAMS for a job. Each issue is the next issue number; the previous one is superseded.
r.post('/jobs/:id', edit, async (req, res) => {
  const job = (await q('SELECT * FROM jobs WHERE id = $1', [req.params.id])).rows[0];
  if (!job) return res.status(404).json({ error: 'Not found.' });
  const m = await currentMaster();
  const b = req.body || {};
  const f = {
    project: clean(b.project, 160) || job.name, client: clean(b.client, 120) || job.client || '', address: clean(b.address, 300) || job.address || '',
    start_text: clean(b.start_text, 40) || monthYear(job.start_on) || '', end_text: clean(b.end_text, 40) || 'TBC',
    author: clean(b.author, 80) || (m.body.defaults || {}).author || '', reviewer: clean(b.reviewer, 80) || (m.body.defaults || {}).reviewer || '',
    emergency_contact: clean(b.emergency_contact, 160) || (m.body.defaults || {}).emergency_contact || '', site_supervisor: clean(b.site_supervisor, 80) || (m.body.defaults || {}).site_supervisor || '',
    scope: clean(b.scope, 2000) || job.notes || (m.body.defaults || {}).scope || '', site_notes: clean(b.site_notes, 4000) || '',
  };
  const issue_date = date(b.issue_date) || new Date().toISOString().slice(0, 10);
  const ref = clean(b.ref, 40) || job.ref || m.body.ref || '';
  const prev = (await q('SELECT * FROM rams WHERE job_id = $1 ORDER BY issue_no DESC LIMIT 1', [job.id])).rows[0];
  const curDoc = (await q("SELECT revision FROM documents WHERE job_id = $1 AND kind = 'rams' AND current ORDER BY created_at DESC LIMIT 1", [job.id])).rows[0];
  const curNo = curDoc && /^\d+$/.test(curDoc.revision || '') ? parseInt(curDoc.revision, 10) : 0;
  const issue_no = b.issue_no !== undefined && b.issue_no !== '' ? parseInt(b.issue_no, 10) : Math.max(prev ? prev.issue_no + 1 : 1, curNo + 1);
  if (!Number.isInteger(issue_no) || issue_no < 0) return res.status(400).json({ error: 'Issue number must be a whole number.' });
  const review_months = (m.body.defaults || {}).review_months || 12;

  // 1. the PDF
  const site = { ...f, ref, issue_no, issue_date_text: ddmmyy(issue_date), review_text: `${review_months} months` };
  const parts = (await partsOf(job.id)).map(p => ({ kind: p.kind, title: p.title, body: p.body, note: p.note }));
  f.parts = parts;
  const pdf = await pdfBuffer(render(compose(m.body, parts), site));
  const fileName = `${client.company} - RAMS - ${f.project} - Issue ${issue_no}.pdf`.replace(/[\\/:*?"<>|]+/g, '');
  await q("UPDATE documents SET current = FALSE WHERE job_id = $1 AND kind = 'rams' AND current", [job.id]);
  const doc = (await q(`INSERT INTO documents (job_id, kind, title, reference, revision, requires_signoff, current, file_name, file_mime, file_data, uploaded_by)
      VALUES ($1,'rams',$2,$3,$4,FALSE,TRUE,$5,'application/pdf',$6,$7) RETURNING id`,
    [job.id, `RAMS: ${f.project}`, ref, String(issue_no), fileName, pdf, req.user.name])).rows[0];

  // 2. the site briefing: what the lads confirm when they start on this site
  const briefing = [
    `Site: ${f.project}`, `Client: ${f.client}`, `Address: ${f.address}`, `Dates: ${f.start_text} to ${f.end_text}`,
    `Site supervisor: ${f.site_supervisor}`, `Emergency contact: ${f.emergency_contact.replace(/\n/g, ', ')}`,
    '', `Scope of work: ${f.scope}`,
    f.site_notes ? `\nSite-specific arrangements:\n${f.site_notes}` : '',
    '', `The full RAMS for this site is ${ref} Issue ${issue_no} (${ddmmyy(issue_date)}), based on the company RAMS master. It is on this job pack to read. By confirming below you agree that you have been briefed on this site, have read the RAMS and will work to them.`,
  ].join('\n');
  await q("UPDATE documents SET current = FALSE WHERE job_id = $1 AND kind = 'briefing' AND current", [job.id]);
  const brief = (await q(`INSERT INTO documents (job_id, kind, title, reference, revision, requires_signoff, current, content, uploaded_by)
      VALUES ($1,'briefing',$2,$3,$4,TRUE,TRUE,$5,$6) RETURNING id`,
    [job.id, `Site briefing: ${f.project}`, ref, String(issue_no), briefing, req.user.name])).rows[0];

  // 3. the record
  if (prev) await q("UPDATE rams SET status = 'superseded' WHERE job_id = $1 AND status = 'issued'", [job.id]);
  const row = (await q(`INSERT INTO rams (job_id, master_id, ref, issue_no, issue_date, fields, document_id, briefing_id, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [job.id, m.id, ref, issue_no, issue_date, JSON.stringify(f), doc.id, brief.id, req.user.name])).rows[0];
  res.json({ id: row.id, document_id: doc.id, briefing_id: brief.id, issue_no });
});

// The RAMS with the operatives' electronic sign-offs on its signature page, rendered fresh each time it is opened,
// so the document carries every confirmation made so far.
r.get('/:id/signed.pdf', view, async (req, res) => {
  const rs = (await q('SELECT rs.*, m.body AS master, j.name AS job_name FROM rams rs JOIN rams_masters m ON m.id = rs.master_id JOIN jobs j ON j.id = rs.job_id WHERE rs.id = $1', [req.params.id])).rows[0];
  if (!rs) return res.status(404).end();
  const sigs = rs.briefing_id ? (await q(`SELECT COALESCE(o.full_name, s.name_given) AS name, s.signed_at, s.signature FROM signoffs s LEFT JOIN operatives o ON o.id = s.operative_id
      WHERE s.document_id = $1 ORDER BY s.signed_at`, [rs.briefing_id])).rows : [];
  const f = rs.fields || {};
  const site = { ...f, ref: rs.ref, issue_no: rs.issue_no, issue_date_text: ddmmyy(String(rs.issue_date)), review_text: `${(rs.master.defaults || {}).review_months || 12} months` };
  const pdf = await pdfBuffer(render(compose(rs.master, f.parts), site, { signatures: sigs }));
  const name = `${client.company} - RAMS - ${f.project || rs.job_name} - Issue ${rs.issue_no}${sigs.length ? ' - signed' : ''}.pdf`.replace(/[\\/:*?"<>|]+/g, '');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.send(pdf);
});

// ---------- a job's sections and add-ons ----------
r.post('/jobs/:id/parts', owner, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.title)) return res.status(400).json({ error: 'Give it a title.' });
  if (!(await q('SELECT 1 FROM jobs WHERE id = $1', [req.params.id])).rows[0]) return res.status(404).json({ error: 'Not found.' });
  let body = partBody(b.body), source = null;
  if (b.library_id) { const l = (await q('SELECT * FROM rams_library WHERE id = $1', [b.library_id])).rows[0]; if (!l) return res.status(404).json({ error: 'Not in the library.' }); body = l.body; source = `From the library (${l.source || 'saved add-on'})`; }
  const row = (await q(`INSERT INTO rams_parts (job_id, kind, title, body, note, created_by, sort) VALUES ($1,$2,$3,$4,$5,$6,(SELECT COALESCE(MAX(sort), 0) + 1 FROM rams_parts WHERE job_id = $1)) RETURNING id`,
    [req.params.id, b.kind === 'job' ? 'job' : 'addon', clean(b.title, 160), JSON.stringify(body), clean(b.note, 300) || source, req.user.name])).rows[0];
  res.json({ id: row.id });
});
r.put('/parts/:id', owner, async (req, res) => {
  const b = req.body || {};
  if (!clean(b.title)) return res.status(400).json({ error: 'Give it a title.' });
  const out = await q('UPDATE rams_parts SET kind = $2, title = $3, body = $4, note = $5, updated_at = NOW() WHERE id = $1', [req.params.id, b.kind === 'job' ? 'job' : 'addon', clean(b.title, 160), JSON.stringify(partBody(b.body)), clean(b.note, 300) || null]);
  if (!out.rowCount) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});
r.delete('/parts/:id', owner, async (req, res) => { await q('DELETE FROM rams_parts WHERE id = $1', [req.params.id]); res.json({ ok: true }); });
r.get('/library', owner, async (req, res) => res.json({ rows: (await q('SELECT id, title, source, created_at FROM rams_library ORDER BY title')).rows }));
r.post('/parts/:id/library', owner, async (req, res) => {
  const p = (await q('SELECT p.*, j.name AS job_name FROM rams_parts p JOIN jobs j ON j.id = p.job_id WHERE p.id = $1', [req.params.id])).rows[0];
  if (!p) return res.status(404).json({ error: 'Not found.' });
  const had = (await q('SELECT id FROM rams_library WHERE LOWER(title) = LOWER($1)', [p.title])).rows[0];
  if (had) await q('UPDATE rams_library SET body = $2, source = $3, created_by = $4, created_at = NOW() WHERE id = $1', [had.id, JSON.stringify(p.body), p.job_name, req.user.name]);
  else await q('INSERT INTO rams_library (title, body, source, created_by) VALUES ($1,$2,$3,$4)', [p.title, JSON.stringify(p.body), p.job_name, req.user.name]);
  res.json({ ok: true });
});

r.delete('/:id', owner, async (req, res) => {
  const rs = (await q('SELECT * FROM rams WHERE id = $1', [req.params.id])).rows[0];
  if (!rs) return res.status(404).json({ error: 'Not found.' });
  await q('DELETE FROM documents WHERE id = ANY($1)', [[rs.document_id, rs.briefing_id].filter(Boolean)]);
  await q('DELETE FROM rams WHERE id = $1', [rs.id]);
  if (rs.status === 'issued') {
    const prev = (await q('SELECT * FROM rams WHERE job_id = $1 ORDER BY issue_no DESC LIMIT 1', [rs.job_id])).rows[0];
    if (prev) {
      await q("UPDATE rams SET status = 'issued' WHERE id = $1", [prev.id]);
      await q('UPDATE documents SET current = TRUE WHERE id = ANY($1)', [[prev.document_id, prev.briefing_id].filter(Boolean)]);
    }
  }
  res.json({ ok: true });
});

module.exports = r;
