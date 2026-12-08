import express from 'express';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Op } from 'sequelize';
import { authenticateToken } from '../middleware/auth.js';
import { requireRole } from '../middleware/roleAuth.js';
import Job from '../models/Job.js';
import TeamMember from '../models/TeamMember.js';
import ExternalResume from '../models/ExternalResume.js';
import pdfTextExtractor from '../services/pdfTextExtractor.js';
import aiClient from '../services/aiClient.js';
import { validatePdfBuffer } from '../utils/pdfValidation.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 2 } });
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = file => createHash('sha256').update(file).digest('hex');
const receiptKey = () => createHmac('sha256', process.env.JWT_SECRET).update('resume-vetting-receipt-v1').digest();
const fail = (status, message) => Object.assign(new Error(message), { status });
const endpoint = handler => async (req, res, next) => {
  try { await handler(req, res, next); }
  catch (error) {
    if (!error.status) console.error('Resume vetting error:', error.name);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Resume Vetting is temporarily unavailable.' });
  }
};
const receive = (req, res, next) => upload.single('resume')(req, res, error => {
  if (error) return res.status(400).json({ error: 'Upload one PDF or DOCX file up to 10 MB.' });
  next();
});
const skills = value => Array.isArray(value) ? [...new Set(value.filter(item => typeof item === 'string').map(item => item.trim().slice(0, 120)).filter(Boolean))].slice(0, 60) : [];
const label = value => typeof value === 'string' ? value.trim().slice(0, 200) : '';
const years = value => {
  const text = String(value ?? '').trim().replace(/\s+years?\b/gi, '');
  if (/^(freshers?|entry.level)$/i.test(text)) return 0;
  const match = text.match(/^(\d+(?:\.\d+)?)(?:\s*(?:[-\u2013\u2014]|to)\s*\d+(?:\.\d+)?|\s*\+)?$/i);
  return match ? Number(match[1]) : null;
};

router.use(authenticateToken, requireRole(['employer']), endpoint(async (req, res, next) => {
  const email = label(req.user?.email).toLowerCase();
  if (!email) throw fail(403, 'Employer identity required.');
  const memberships = await TeamMember.findAll({ where: { memberEmail: email }, limit: 2 });
  if (memberships.length > 1) throw fail(403, 'A single employer workspace is required.');
  const membership = memberships[0];
  if (membership && (membership.status !== 'active' || !['Owner', 'Recruiter', 'Team Lead', 'Hiring Manager'].includes(membership.role))) {
    throw fail(403, 'Recruiter access is required.');
  }
  const scope = (membership?.employerId || email).toLowerCase();
  const members = await TeamMember.findAll({ where: { employerId: scope, status: 'active' }, attributes: ['memberEmail'] });
  const emails = [...new Set([email, ...(scope.includes('@') ? [scope] : []), ...members.map(member => member.memberEmail.toLowerCase())])];
  req.vetting = {
    scope,
    jobWhere: {
      isActive: true,
      status: { [Op.in]: ['active', 'approved', 'published'] },
      [Op.or]: [
        { employerEmail: { [Op.in]: emails } },
        { postedByEmail: { [Op.in]: emails } },
      ],
    },
  };
  res.set('Cache-Control', 'private, no-store');
  next();
}));

const jobFields = ['id', 'jobTitle', 'title', 'location', 'positionId'];
router.get('/jobs', endpoint(async (req, res) => {
  const jobs = await Job.findAll({ where: req.vetting.jobWhere, attributes: jobFields, order: [['createdAt', 'DESC']] });
  res.json(jobs);
}));

async function postedJob(req) {
  const id = req.body?.jobId;
  if (typeof id !== 'string' || !uuid.test(id)) throw fail(400, 'Select a posted job.');
  const job = await Job.findOne({ where: { ...req.vetting.jobWhere, id } });
  if (!job) throw fail(404, 'Posted job not found in this workspace.');
  return job;
}

function isBoundedDocx(buffer) {
  if (!buffer.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) return false;
  const end = buffer.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (end < 0 || end + 22 > buffer.length) return false;
  const count = buffer.readUInt16LE(end + 10);
  if (count < 1 || count > 500) return false;
  let offset = buffer.readUInt32LE(end + 16);
  let total = 0;
  let document = false;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) return false;
    const length = buffer.readUInt16LE(offset + 28);
    const nameEnd = offset + 46 + length;
    if (nameEnd > end) return false;
    total += buffer.readUInt32LE(offset + 24);
    if (total > 30 * 1024 * 1024) return false;
    document ||= buffer.toString('utf8', offset + 46, nameEnd) === 'word/document.xml';
    offset = nameEnd + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return document && offset === end;
}

async function evaluate(job, file) {
  const extension = file?.originalname?.split('.').pop()?.toLowerCase();
  if (!file?.buffer?.length || !['pdf', 'docx'].includes(extension)) throw fail(422, 'Upload a readable PDF or DOCX resume.');
  let text;
  try {
    if (extension === 'pdf') {
      const validation = await validatePdfBuffer(file.buffer);
      if (!validation.valid) throw new Error('Invalid PDF');
    } else if (!isBoundedDocx(file.buffer)) {
      throw new Error('Invalid DOCX');
    }
    text = (await pdfTextExtractor.extractTextFromBuffer(file.buffer, file.originalname)).trim();
  } catch { throw fail(422, 'Insufficient evidence. The resume could not be read.'); }
  if (text.length < 100) throw fail(422, 'Insufficient evidence. Upload a resume with readable text.');
  let parsed;
  try { parsed = await aiClient.parseResume(text.slice(0, 40000), '', { requireParsedResult: true }); }
  catch (error) {
    if (error.status === 422) throw fail(422, 'Insufficient evidence. The document could not be parsed as a resume.');
    throw fail(503, 'Resume parsing is unavailable. Please try again.');
  }
  if (!parsed || parsed.isResume === false || parsed.is_resume === false) throw fail(422, 'Insufficient evidence. Upload a candidate resume.');

  const jd = {
    id: job.id, title: job.jobTitle || job.title, code: job.positionId, location: job.location,
    description: job.jobDescription || job.description || '', experience: job.experienceRange || job.experienceLevel,
    requiredSkills: skills(job.skills), preferredSkills: skills(job.goodToHaveSkills),
    education: Array.isArray(job.postingDetails?.educationLevel)
      ? skills(job.postingDetails.educationLevel).join(', ')
      : label(job.postingDetails?.educationLevel),
  };
  const normalize = value => value.toLowerCase().replace(/\b(react|node|vue)\.?js\b/g, '$1');
  const source = normalize(text);
  const compare = items => items.map(skill => {
    const key = normalize(skill).replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, '\\$&');
    return { skill, matched: new RegExp('(?:^|[^a-z0-9+#])' + key + '(?:$|[^a-z0-9+#])', 'i').test(source) };
  });
  const required = compare(jd.requiredSkills);
  const preferred = compare(jd.preferredSkills.filter(skill => !jd.requiredSkills.some(item => normalize(item) === normalize(skill))));
  const minimum = years(jd.experience);
  const explicit = text.match(/\b(\d+(?:\.\d+)?)\s*\+?\s*years?\s+(?:of\s+)?(?:(?:total|professional|work|relevant)\s+)?experience\b/i);
  const actual = explicit ? years(explicit[1]) : null;
  const factors = [
    { label: 'Required skills', weight: 70, score: required.length ? required.filter(item => item.matched).length / required.length : null },
    { label: 'Preferred skills', weight: 10, score: preferred.length && required.length ? preferred.filter(item => item.matched).length / preferred.length : null },
    { label: 'Experience', weight: 20, score: actual !== null && minimum !== null ? Number(actual >= minimum) : null },
  ].filter(item => item.score !== null);
  const score = factors.length ? Math.round(100 * factors.reduce((sum, item) => sum + item.score * item.weight, 0) / factors.reduce((sum, item) => sum + item.weight, 0)) : null;
  return {
    id: randomUUID(), evaluatedAt: new Date().toISOString(), jd, required, preferred, score,
    candidateName: label(parsed.name || parsed.fullName || parsed.personalInfo?.name) || 'External candidate',
    experience: { minimum, actual },
    scoring: factors.map(({ label, weight, score }) => ({ label, weight, score: Math.round(score * 100) })),
    education: (Array.isArray(parsed.education) ? parsed.education : []).slice(0, 6).map(item => label(typeof item === 'string' ? item : item?.degree)).filter(Boolean),
    projects: (Array.isArray(parsed.projects) ? parsed.projects : []).slice(0, 6).map(item => label(typeof item === 'string' ? item : item?.name || item?.title)).filter(Boolean),
    location: label(parsed.location || parsed.personalInfo?.location),
    recommendation: score === null
      ? 'Insufficient evidence. Add explicit requirements to the posting or review the resume manually.'
      : required.some(item => !item.matched)
        ? 'Review the required skills with no evidence in the resume before shortlisting.'
        : actual !== null && minimum !== null && actual < minimum
          ? 'Confirm the experience requirement before shortlisting. The resume states fewer years than the posting minimum.'
          : 'Review the recorded evidence and confirm it with the candidate before shortlisting.',
  };
}

router.post('/evaluate', receive, endpoint(async (req, res) => {
  const report = await evaluate(await postedJob(req), req.file);
  const receipt = jwt.sign({ kind: 'resume-vetting', scope: req.vetting.scope, user: String(req.user.id), digest: digest(req.file.buffer), report }, receiptKey(), { expiresIn: '20m', algorithm: 'HS256' });
  res.json({ report, receipt });
}));

function publicRecord(row) {
  return { id: row.id, fileName: row.fileName, reports: row.reports, updatedAt: row.updatedAt };
}

router.get('/pool', endpoint(async (req, res) => {
  const rows = await ExternalResume.findAll({
    where: { employerScope: req.vetting.scope },
    attributes: { exclude: ['file', 'digest'] }, order: [['updatedAt', 'DESC']], limit: 100,
  });
  res.json(rows.map(publicRecord));
}));

router.post('/pool', receive, endpoint(async (req, res) => {
  let signed;
  try { signed = jwt.verify(req.body?.receipt, receiptKey(), { algorithms: ['HS256'] }); }
  catch { throw fail(400, 'The evaluation expired. Run the match again before saving.'); }
  if (!req.file || signed.kind !== 'resume-vetting' || signed.scope !== req.vetting.scope ||
      signed.user !== String(req.user.id) || signed.digest !== digest(req.file.buffer)) throw fail(403, 'This evaluation does not match the resume or workspace.');
  const [row, created] = await ExternalResume.findOrCreate({
    where: { employerScope: req.vetting.scope, digest: signed.digest },
    defaults: { fileName: label(req.file.originalname), file: req.file.buffer, reports: [signed.report] },
  });
  if (!created) {
    await ExternalResume.sequelize.transaction(async transaction => {
      await row.reload({ transaction, lock: transaction.LOCK.UPDATE });
      if (!row.reports.some(report => report.id === signed.report.id)) {
        await row.update({ reports: [signed.report, ...row.reports] }, { transaction });
      }
    });
  }
  res.status(created ? 201 : 200).json(publicRecord(row));
}));

async function scopedResume(req) {
  if (!uuid.test(req.params.id)) throw fail(404, 'Saved resume not found.');
  const row = await ExternalResume.findOne({ where: { id: req.params.id, employerScope: req.vetting.scope } });
  if (!row) throw fail(404, 'Saved resume not found.');
  return row;
}

router.post('/pool/:id/evaluate', endpoint(async (req, res) => {
  const job = await postedJob(req);
  const row = await scopedResume(req);
  const report = await evaluate(job, { buffer: row.file, originalname: row.fileName });
  await ExternalResume.sequelize.transaction(async transaction => {
    await row.reload({ transaction, lock: transaction.LOCK.UPDATE });
    await row.update({ reports: [report, ...row.reports] }, { transaction });
  });
  res.json({ report });
}));

router.delete('/pool/:id', endpoint(async (req, res) => {
  const row = await scopedResume(req);
  await row.destroy();
  res.status(204).end();
}));

export default router;
