import express from 'express';
import { DataTypes, Op } from 'sequelize';
import { sequelize } from '../config/postgresql.js';
import Application from '../models/Application.js';
import Job from '../models/Job.js';
import Profile from '../models/Profile.js';
import Resume from '../models/Resume.js';
import { normalizeSkillName } from '../services/skillNormalizer.js';
import User from '../models/User.js';
import TeamMember from '../models/TeamMember.js';
import { authenticateToken, requireRole } from '../middleware/auth.js';

const router = express.Router();
router.use(authenticateToken, requireRole(['employer', 'recruiter', 'admin']));

router.use(async (req, res, next) => {
  try {
    const email = String(req.user.email || '').trim().toLowerCase();
    if (!email) return res.status(403).json({ error: 'Employer access is required.' });
    const memberships = await TeamMember.findAll({ where: { memberEmail: email }, limit: 2 });
    const [member] = memberships;
    if (memberships.length > 1 || (member && (member.status !== 'active' ||
        !['Owner', 'Recruiter', 'Team Lead', 'Hiring Manager'].includes(member.role)))) {
      return res.status(403).json({ error: 'Recruiter access is required.' });
    }
    if (req.method === 'POST' && !req.path.startsWith('/preview/') && member && member.role !== 'Owner') {
      return res.status(403).json({ error: 'Only the workspace owner can change screening rules.' });
    }
    res.set('Cache-Control', 'private, no-store');
    next();
  } catch (error) {
    next(error);
  }
});

async function resolveSettingsOwnerEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return '';
  const membership = await TeamMember.findOne({ where: { memberEmail: { [Op.iLike]: normalized }, status: 'active' } });
  if (!membership?.employerId) return normalized;
  if (membership.employerId.includes('@')) return membership.employerId.toLowerCase();
  const owner = await TeamMember.findOne({
    where: { employerId: membership.employerId, role: 'Owner', status: 'active' },
    attributes: ['memberEmail']
  });
  return owner?.memberEmail?.toLowerCase() || normalized;
}

async function findEmployerSettings(employerEmail, jobId, aliases = []) {
  const emailConditions = [...new Set([employerEmail, ...aliases].filter(Boolean))]
    .map(email => ({ employerEmail: { [Op.iLike]: email } }));
  const where = { [Op.or]: emailConditions, jobId: jobId ? String(jobId) : null };
  return AiRejectionSetting.findOne({ where });
}

async function findEmployerJobs(employerEmail, id) {
  const ownerRecord = await TeamMember.findOne({
    where: { memberEmail: { [Op.iLike]: employerEmail }, role: 'Owner' },
    attributes: ['employerId']
  });
  const teamIds = [...new Set([employerEmail, ownerRecord?.employerId].filter(Boolean))];
  const members = await TeamMember.findAll({
    where: { employerId: { [Op.in]: teamIds }, status: 'active' },
    attributes: ['memberEmail']
  });
  const companyEmails = [...new Set([employerEmail, ...members.map(member => member.memberEmail.toLowerCase())])];
  const jobOwnerConditions = companyEmails.flatMap(email => ([
    { employerEmail: { [Op.iLike]: email } },
    { postedBy: { [Op.iLike]: email } },
    { postedByEmail: { [Op.iLike]: email } }
  ]));
  return Job.findAll({
    where: { [Op.or]: jobOwnerConditions, ...(id ? { id } : {}) }
  });
}

// ── Model ────────────────────────────────────────────────────────────────────
const AiRejectionSetting = sequelize.define('AiRejectionSetting', {
  id:                   { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  jobId:                { type: DataTypes.STRING, allowNull: true },
  employerEmail:        { type: DataTypes.STRING, allowNull: false },
  autoReject:           { type: DataTypes.BOOLEAN, defaultValue: false },
  minSkillsMatch:       { type: DataTypes.INTEGER, defaultValue: 60 },
  minExperienceMatch:   { type: DataTypes.INTEGER, defaultValue: 80 },
  minOverallScore:      { type: DataTypes.INTEGER, defaultValue: 70 },
  sendFeedback:         { type: DataTypes.BOOLEAN, defaultValue: true },
  useAiAnalysis:        { type: DataTypes.BOOLEAN, defaultValue: true },
  rejectReasons: {
    type: DataTypes.JSONB,
    defaultValue: { skillsMismatch: true, insufficientExperience: true, educationGap: false, locationMismatch: false }
  }
}, { tableName: 'ai_rejection_settings', timestamps: true });

AiRejectionSetting.sync({ alter: false }).catch(() => AiRejectionSetting.sync({ force: false }));

// ── Candidate data resolver ──────────────────────────────────────────────────
async function getCandidateData(application) {
  // Try profile by candidateId or email
  let profile = null;
  if (application.candidateId) {
    profile = await Profile.findOne({ where: { userId: application.candidateId } });
  }
  if (!profile && application.candidateEmail) {
    profile = await Profile.findOne({ where: { email: { [Op.iLike]: application.candidateEmail } } });
  }

  // Try resume parsed data
  let resumeParsed = null;
  if (application.candidateId) {
    const resume = await Resume.findOne({
      where: { userId: application.candidateId, isActive: true },
      order: [['createdAt', 'DESC']]
    });
    resumeParsed = resume?.parsedData || null;
  }

  const skills = normalizeSkillList([
    ...normalizeSkillList(profile?.skills),
    ...normalizeSkillList(application.skills),
    ...normalizeSkillList(application.resumeSkills),
    ...normalizeSkillList(resumeParsed?.skills),
  ]);
  const rawYearsExp = profile?.yearsExperience ?? application.yearsExperience ?? application.experience ?? resumeParsed?.yearsExperience;
  const yearsExp = experienceYears(rawYearsExp);
  const education = [profile?.education, profile?.educationCollege, application.education, resumeParsed?.education];
  const location = profile?.location || application.location || resumeParsed?.location || '';

  return { skills, yearsExp, education, location };
}

// Normalize skills from array, comma-separated string, or object list into a clean deduped array
function normalizeSkillList(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string' && raw.trim()) list = raw.split(',').map(s => s.trim()).filter(Boolean);
  else if (raw && typeof raw === 'object') list = Object.values(raw);
  return [...new Set(list.map(item => typeof item === 'string' ? item.trim()
    : String(item?.name || item?.skill || item?.label || '').trim()).filter(Boolean))];
}

const defaults = {
  autoReject: false, minSkillsMatch: 60, minExperienceMatch: 80, minOverallScore: 70,
  rejectReasons: { skillsMismatch: true, insufficientExperience: true, educationGap: false, locationMismatch: false }
};

const skillKeys = raw => new Set(normalizeSkillList(raw)
  .flatMap(skill => /^html\s*(?:&|\/|and)\s*css$/i.test(skill) ? ['HTML', 'CSS'] : [skill])
  .map(skill => (normalizeSkillName(skill) || skill).toLowerCase()));

function experienceYears(value) {
  const text = String(value ?? '').trim();
  if (/^(freshers?(?: welcome)?|entry.level)$/i.test(text)) return 0;
  const match = text.match(/^(\d+(?:\.\d+)?)(?:\s*\+)?(?:\s*(?:years?|yrs?))?(?=\s*(?:$|[-–—]|to\b))/i);
  return match ? Number(match[1]) : null;
}

function educationLevels(value) {
  const text = JSON.stringify(value ?? '').toLowerCase();
  return [
    /high school|secondary|class 12/,
    /diploma|associate.?s/,
    /bachelor|b\.?tech\b|b\.?sc\b|undergraduate/,
    /master|mba|m\.?tech\b|m\.?sc\b|postgraduate/,
    /doctorate|ph\.?d\b/,
  ].flatMap((pattern, index) => pattern.test(text) ? [index] : []);
}

function evaluate(candidate, job, settings = defaults) {
  const required = skillKeys(job.skills?.length ? job.skills : job.postingDetails?.requiredSkills || job.postingDetails?.skills);
  const observed = skillKeys(candidate.skills);
  const skillsScore = required.size && observed.size
    ? Math.round(100 * [...required].filter(skill => observed.has(skill)).length / required.size)
    : null;
  const requiredYears = experienceYears(job.experienceRange || job.postingDetails?.experienceRange) ??
    ({ entry: 0, mid: 2, senior: 5, lead: 8 }[String(job.experienceLevel || '').toLowerCase()] ?? null);
  const experienceScore = requiredYears == null || candidate.yearsExp == null ? null
    : requiredYears === 0 ? 100 : Math.min(100, Math.round(100 * candidate.yearsExp / requiredYears));
  const education = job.postingDetails?.educationLevel || job.postingDetails?.education;
  const requiredLevels = /no formal education/i.test(JSON.stringify(education ?? '')) ? [] : educationLevels(education);
  const observedLevels = educationLevels(candidate.education);
  const educationScore = !requiredLevels.length || !observedLevels.length ? null
    : Math.max(...observedLevels) >= Math.min(...requiredLevels) ? 100 : 0;
  const overallScore = skillsScore != null && experienceScore != null
    ? Math.round(skillsScore * 0.6 + experienceScore * 0.4) : skillsScore ?? experienceScore;
  const location = String(job.location || '').trim().toLowerCase();
  const candidateLocation = String(candidate.location || '').trim().toLowerCase();
  const reasons = settings.rejectReasons || defaults.rejectReasons;
  const reviewReasons = [];
  const check = (label, score, threshold) => {
    if (score == null) reviewReasons.push(`${label} could not be verified.`);
    else if (score < threshold) reviewReasons.push(`${label} match ${score}% is below the ${threshold}% threshold.`);
  };
  if (reasons.skillsMismatch && required.size) check('Required skills', skillsScore, settings.minSkillsMatch);
  if (reasons.insufficientExperience && requiredYears != null) check('Experience', experienceScore, settings.minExperienceMatch);
  if (overallScore != null) check('Overall', overallScore, settings.minOverallScore);
  if (reasons.educationGap && requiredLevels.length) check('Education', educationScore, 100);
  if (reasons.locationMismatch && location && !/remote|anywhere/i.test(`${job.workSetting || ''} ${location}`) &&
    (!candidateLocation || (!candidateLocation.includes(location) && !location.includes(candidateLocation)))) {
    reviewReasons.push('The location requirement needs recruiter review.');
  }
  return { skillsScore, experienceScore, educationScore, overallScore, reviewReasons };
}

async function workspaceJob(req, id) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id || '')) return null;
  const owner = await resolveSettingsOwnerEmail(req.user.email);
  return (await findEmployerJobs(owner, id))[0] || null;
}

router.get('/jobs', async (req, res) => {
  try {
    const owner = await resolveSettingsOwnerEmail(req.user.email);
    const jobs = await findEmployerJobs(owner);
    res.set('Cache-Control', 'private, no-store').json(jobs.map(job => ({
      id: job.id, title: job.jobTitle || job.title, location: job.location, code: job.positionId
    })));
  } catch {
    res.status(500).json({ error: 'Could not load screening jobs.' });
  }
});

router.get('/:jobId/results', async (req, res) => {
  try {
    const job = await workspaceJob(req, req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    const owner = await resolveSettingsOwnerEmail(req.user.email);
    const saved = await findEmployerSettings(owner, job.id, [req.user.email]);
    const applications = await Application.findAll({ where: { jobId: job.id }, order: [['createdAt', 'DESC']] });
    const candidates = [];
    for (let offset = 0; offset < applications.length; offset += 10) {
      candidates.push(...await Promise.all(applications.slice(offset, offset + 10).map(async app => ({
        id: app.id, name: app.candidateName, status: app.status,
        ...evaluate(await getCandidateData(app), job, saved || defaults)
      }))));
    }
    res.set('Cache-Control', 'private, no-store').json({ settings: saved || defaults, candidates });
  } catch (error) {
    console.error('Screening results error:', error.name);
    res.status(500).json({ error: 'Could not load screening results.' });
  }
});

export const runAutoRejection = async (application, job, dryRun = false) => {
  try {
    let jobOwnerEmail = job.employerEmail || job.postedBy || job.postedByEmail || '';
    if (!String(jobOwnerEmail).includes('@') && job.employerId) {
      const jobOwner = await User.findOne({ where: { employerId: job.employerId }, attributes: ['email'] });
      jobOwnerEmail = jobOwner?.email || '';
    }
    const employerEmail = await resolveSettingsOwnerEmail(jobOwnerEmail);
    if (!employerEmail) return { rejected: false, reason: 'employer_not_found' };
    const settingsEmails = [employerEmail, String(jobOwnerEmail).includes('@') ? jobOwnerEmail.toLowerCase() : null];
    const settings = await findEmployerSettings(employerEmail, job.id, settingsEmails);
    if (!settings?.autoReject) return { rejected: false, reason: 'no_settings' };
    const scoreBreakdown = evaluate(await getCandidateData(application), job, settings);
    const needsReview = scoreBreakdown.reviewReasons.length > 0;

    if (!dryRun) {
      await application.update({
        aiSuggestion: needsReview ? 'review' : null,
        aiScore: scoreBreakdown.overallScore,
        aiAnalysis: scoreBreakdown,
      });
    }

    return { rejected: false, needsReview, scores: scoreBreakdown, dryRun };
  } catch (err) {
    console.error('runAutoRejection error:', err.message);
    return { rejected: false, error: err.message };
  }
};

// ── GET settings ─────────────────────────────────────────────────────────────
router.get('/:jobId?', async (req, res) => {
  try {
    const { jobId } = req.params;
    if (jobId && !await workspaceJob(req, jobId)) return res.status(404).json({ error: 'Job not found.' });
    const employerEmail = await resolveSettingsOwnerEmail(req.user.email);
    const settings = await findEmployerSettings(employerEmail, jobId, [req.user.email]);
    if (!settings) return res.status(404).json({ error: 'No settings found' });
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST upsert settings + apply to existing pending apps ────────────────────
router.post('/:jobId?', async (req, res) => {
  try {
    const { jobId } = req.params;
    if (jobId && !await workspaceJob(req, jobId)) return res.status(404).json({ error: 'Job not found.' });
    const { autoReject, minSkillsMatch, minExperienceMatch,
            minOverallScore, sendFeedback, useAiAnalysis, rejectReasons } = req.body;
    for (const [field, value] of Object.entries({ minSkillsMatch, minExperienceMatch, minOverallScore })) {
      if (!Number.isInteger(Number(value)) || Number(value) < 0 || Number(value) > 100) {
        return res.status(400).json({ error: `${field} must be a whole number from 0 to 100` });
      }
    }
    const employerEmail = await resolveSettingsOwnerEmail(req.user.email);
    const values = {
      employerEmail,
      jobId: jobId ? String(jobId) : null,
      autoReject: Boolean(autoReject),
      minSkillsMatch: Number(minSkillsMatch),
      minExperienceMatch: Number(minExperienceMatch),
      minOverallScore: Number(minOverallScore),
      sendFeedback: Boolean(sendFeedback),
      useAiAnalysis: useAiAnalysis === undefined ? true : Boolean(useAiAnalysis),
      rejectReasons: {
        skillsMismatch: Boolean(rejectReasons?.skillsMismatch),
        insufficientExperience: Boolean(rejectReasons?.insufficientExperience),
        educationGap: Boolean(rejectReasons?.educationGap),
        locationMismatch: Boolean(rejectReasons?.locationMismatch)
      }
    };
    let settings = await findEmployerSettings(employerEmail, jobId, [req.user.email]);
    if (settings) await settings.update(values);
    else settings = await AiRejectionSetting.create(values);

    let flaggedForReviewCount = 0;
    if (autoReject && jobId) {
      const jobs = await findEmployerJobs(employerEmail, jobId);
      for (const j of jobs) {
        const pending = await Application.findAll({ where: { jobId: j.id, status: 'pending' } });
        for (const app of pending) {
          const result = await runAutoRejection(app, j);
          if (result.needsReview) flaggedForReviewCount++;
        }
      }
    }

    res.json({ message: 'Settings saved', settings, flaggedForReviewCount, autoRejectedCount: 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/ai-rejection-settings/preview — dry-run for a single application
router.post('/preview/:applicationId', async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.applicationId);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const job = await workspaceJob(req, application.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const owner = await resolveSettingsOwnerEmail(req.user.email);
    const settings = await findEmployerSettings(owner, job.id, [req.user.email]);
    const scores = evaluate(await getCandidateData(application), job, settings || defaults);
    res.json({
      applicationId: application.id, candidateEmail: application.candidateEmail,
      scores, needsReview: scores.reviewReasons.length > 0, wouldReject: false
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/ai-rejection-settings/bulk-reject — reject multiple apps at once
router.post('/bulk-reject/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { dryRun = false } = req.body;

    const job = await workspaceJob(req, jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    const pending = await Application.findAll({ where: { jobId, status: 'pending' } });
    const results = [];

    for (const app of pending) {
      const result = await runAutoRejection(app, job, dryRun);
      results.push({ applicationId: app.id, email: app.candidateEmail, ...result });
    }

    const flaggedForReviewCount = results.filter(result => result.needsReview).length;
    res.json({ total: pending.length, rejected: 0, flaggedForReviewCount, dryRun, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
