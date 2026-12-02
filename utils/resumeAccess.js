import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Op } from 'sequelize';
import Resume from '../models/Resume.js';
import User from '../models/User.js';
import Profile from '../models/Profile.js';
import Job from '../models/Job.js';
import Application from '../models/Application.js';
import TeamMember from '../models/TeamMember.js';
import { isViewOnlyUser } from '../middleware/teamAuth.js';
import { getResumeStreamFromS3, toSafeS3Url } from '../services/s3Service.js';
import { detectBufferMimeType, extensionForMimeType } from './pdfValidation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_ROOT = path.resolve(__dirname, '..', 'uploads');

export const RESUME_PLACEHOLDERS = [
  'resume_from_quick_apply',
  'resume_from_profile',
  'resume_uploaded',
];

export function isPlaceholderResumeUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const trimmed = url.trim();
  if (!trimmed) return true;
  return RESUME_PLACEHOLDERS.includes(trimmed);
}

function getNormalizedRole(user) {
  return String(user?.role || user?.userType || '').trim().toLowerCase();
}

export function isAdminRole(user) {
  const role = getNormalizedRole(user);
  return role === 'admin' || role === 'super_admin';
}

export function isEmployerSideRole(user) {
  const role = getNormalizedRole(user);
  return ['employer', 'recruiter', 'manager', 'team_member'].includes(role);
}

/**
 * Resolves the company owner email and active team member emails for a user.
 */
export async function resolveTeamEmailsForUser(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return [];

  let ownerEmail = normalized;
  const membership = await TeamMember.findOne({
    where: { memberEmail: { [Op.iLike]: normalized }, status: 'active' },
  });

  if (membership?.employerId) {
    if (membership.employerId.includes('@')) {
      ownerEmail = membership.employerId.toLowerCase();
    } else {
      const ownerRecord = await TeamMember.findOne({
        where: { employerId: membership.employerId, role: 'Owner' },
        attributes: ['memberEmail'],
      });
      if (ownerRecord?.memberEmail) {
        ownerEmail = ownerRecord.memberEmail.toLowerCase();
      }
    }
  }

  const ownerRecord = await TeamMember.findOne({
    where: { memberEmail: { [Op.iLike]: ownerEmail }, role: 'Owner' },
    attributes: ['employerId', 'memberEmail'],
  });
  const teamIds = [...new Set([ownerEmail, ownerRecord?.employerId, membership?.employerId].filter(Boolean))];
  const teamMembers = await TeamMember.findAll({
    where: { employerId: { [Op.in]: teamIds }, status: 'active' },
    attributes: ['memberEmail'],
  });

  const emails = new Set([normalized, ownerEmail]);
  for (const m of teamMembers) {
    if (m.memberEmail) emails.add(m.memberEmail.toLowerCase());
  }
  return [...emails];
}

/**
 * Verifies whether the authenticated user can access a specific job application's resume.
 */
export async function authorizeApplicationResumeAccess(reqUser, application) {
  if (!reqUser) {
    return { allowed: false, status: 401, error: 'Authentication required' };
  }
  if (!application) {
    return { allowed: false, status: 404, error: 'Application not found' };
  }

  if (isAdminRole(reqUser)) {
    return { allowed: true };
  }

  const userEmail = String(reqUser.email || '').trim().toLowerCase();
  if (
    (application.candidateId && reqUser.id && String(application.candidateId) === String(reqUser.id)) ||
    (application.candidateEmail && userEmail && application.candidateEmail.toLowerCase() === userEmail)
  ) {
    return { allowed: true };
  }

  if (userEmail && (await isViewOnlyUser(userEmail))) {
    return { allowed: false, status: 403, error: 'Viewer role does not have access to candidate resumes' };
  }

  const activeTeamMember = userEmail
    ? await TeamMember.findOne({ where: { memberEmail: { [Op.iLike]: userEmail }, status: 'active' } })
    : null;

  if (!isEmployerSideRole(reqUser) && !activeTeamMember) {
    return { allowed: false, status: 403, error: 'You do not have permission to access this resume' };
  }

  const teamEmails = await resolveTeamEmailsForUser(userEmail);
  const job = application.jobId
    ? await Job.findOne({
        where: {
          [Op.or]: [{ id: application.jobId }, { positionId: application.jobId }],
        },
      })
    : null;

  const ownerEmails = [
    application.employerEmail,
    job?.employerEmail,
    job?.postedByEmail,
    job?.assignedTo,
  ]
    .filter(Boolean)
    .map((e) => String(e).trim().toLowerCase());

  const matchesTeamEmail = ownerEmails.some((e) => teamEmails.includes(e));
  const matchesOwnerId =
    (application.employerId && reqUser.id && String(application.employerId) === String(reqUser.id)) ||
    (job?.employerId && reqUser.id && String(job.employerId) === String(reqUser.id));

  if (matchesTeamEmail || matchesOwnerId) {
    return { allowed: true, job };
  }

  return { allowed: false, status: 403, error: 'You do not have permission to access this candidate resume' };
}

/**
 * Verifies whether the authenticated user can access a candidate's resume by candidate email.
 */
export async function authorizeCandidateEmailResumeAccess(reqUser, candidateEmail) {
  if (!reqUser) {
    return { allowed: false, status: 401, error: 'Authentication required' };
  }
  const targetEmail = String(candidateEmail || '').trim().toLowerCase();
  if (!targetEmail) {
    return { allowed: false, status: 400, error: 'Candidate email is required' };
  }

  if (isAdminRole(reqUser)) {
    return { allowed: true };
  }

  const userEmail = String(reqUser.email || '').trim().toLowerCase();
  if (userEmail && userEmail === targetEmail) {
    return { allowed: true };
  }

  if (userEmail && (await isViewOnlyUser(userEmail))) {
    return { allowed: false, status: 403, error: 'Viewer role does not have access to candidate resumes' };
  }

  const activeTeamMember = userEmail
    ? await TeamMember.findOne({ where: { memberEmail: { [Op.iLike]: userEmail }, status: 'active' } })
    : null;

  if (!isEmployerSideRole(reqUser) && !activeTeamMember) {
    return { allowed: false, status: 403, error: 'You do not have permission to access this resume' };
  }

  const teamEmails = await resolveTeamEmailsForUser(userEmail);

  // Employers/team members can always view resumes of candidates who applied to their jobs
  const matchingApp = await Application.findOne({
    where: {
      candidateEmail: { [Op.iLike]: targetEmail },
      [Op.or]: [
        { employerEmail: { [Op.in]: teamEmails } },
        ...(reqUser.id ? [{ employerId: reqUser.id }] : []),
      ],
    },
  });
  if (matchingApp) {
    return { allowed: true };
  }

  // Also check if candidate applied to a job owned/posted/assigned to the employer team
  const candidateApps = await Application.findAll({
    where: { candidateEmail: { [Op.iLike]: targetEmail } },
    attributes: ['jobId'],
  });
  const jobIds = candidateApps.map((a) => a.jobId).filter(Boolean);
  if (jobIds.length > 0) {
    const ownedJob = await Job.findOne({
      where: {
        [Op.and]: [
          { [Op.or]: [{ id: { [Op.in]: jobIds } }, { positionId: { [Op.in]: jobIds } }] },
          {
            [Op.or]: [
              { employerEmail: { [Op.in]: teamEmails } },
              { postedByEmail: { [Op.in]: teamEmails } },
              { assignedTo: { [Op.in]: teamEmails } },
              ...(reqUser.id ? [{ employerId: String(reqUser.id) }] : []),
            ],
          },
        ],
      },
    });
    if (ownedJob) return { allowed: true };
  }

  // Respect candidate's profileVisibility privacy setting if they have not applied directly
  const profile = await Profile.findOne({
    where: { email: { [Op.iLike]: targetEmail } },
    attributes: ['profileVisibility'],
  });
  if (profile?.profileVisibility === 'private') {
    return { allowed: false, status: 403, error: 'This candidate has restricted resume visibility' };
  }

  return { allowed: true };
}

/**
 * Resolves the active resume URL and filename for a job application without returning stale deactivated records.
 */
export async function resolveApplicationResume(application) {
  if (!application) return null;

  const orClauses = [];
  if (application.candidateId) orClauses.push({ userId: application.candidateId });
  if (application.candidateEmail) orClauses.push({ email: { [Op.iLike]: application.candidateEmail } });

  if (orClauses.length > 0) {
    const resume = await Resume.findOne({
      where: {
        isActive: { [Op.ne]: false },
        [Op.or]: orClauses,
      },
      order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']],
    });
    if (resume?.fileUrl && !isPlaceholderResumeUrl(resume.fileUrl)) {
      return {
        fileUrl: toSafeS3Url(resume.fileUrl),
        fileName: resume.fileName || '',
        candidateName: application.candidateName || '',
      };
    }
  }

  if (application.candidateEmail) {
    const user = await User.findOne({
      where: { email: { [Op.iLike]: application.candidateEmail } },
      attributes: ['id', 'name', 'resumeUrl'],
    });
    if (user?.resumeUrl && !isPlaceholderResumeUrl(user.resumeUrl)) {
      return {
        fileUrl: toSafeS3Url(user.resumeUrl),
        fileName: '',
        candidateName: application.candidateName || user.name || '',
      };
    }

    const profile = await Profile.findOne({
      where: { email: { [Op.iLike]: application.candidateEmail } },
      attributes: ['resumeUrl', 'resume', 'name'],
    });
    if (profile?.resumeUrl && !isPlaceholderResumeUrl(profile.resumeUrl)) {
      return {
        fileUrl: toSafeS3Url(profile.resumeUrl),
        fileName: profile.resume?.fileName || '',
        candidateName: application.candidateName || profile.name || '',
      };
    }
  }

  if (application.resumeUrl && !isPlaceholderResumeUrl(application.resumeUrl)) {
    return {
      fileUrl: toSafeS3Url(application.resumeUrl),
      fileName: '',
      candidateName: application.candidateName || '',
    };
  }

  return null;
}

/**
 * Resolves a candidate's active resume URL and filename by email.
 */
export async function resolveCandidateResumeByEmail(candidateEmail) {
  const email = String(candidateEmail || '').trim();
  if (!email) return null;

  const resume = await Resume.findOne({
    where: {
      isActive: { [Op.ne]: false },
      email: { [Op.iLike]: email },
    },
    order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']],
  });
  if (resume?.fileUrl && !isPlaceholderResumeUrl(resume.fileUrl)) {
    return {
      fileUrl: toSafeS3Url(resume.fileUrl),
      fileName: resume.fileName || '',
      candidateName: '',
    };
  }

  const user = await User.findOne({
    where: { email: { [Op.iLike]: email } },
    attributes: ['id', 'name', 'resumeUrl'],
  });
  if (user?.resumeUrl && !isPlaceholderResumeUrl(user.resumeUrl)) {
    return {
      fileUrl: toSafeS3Url(user.resumeUrl),
      fileName: '',
      candidateName: user.name || '',
    };
  }

  const profile = await Profile.findOne({
    where: { email: { [Op.iLike]: email } },
    attributes: ['resumeUrl', 'resume', 'name'],
  });
  if (profile?.resumeUrl && !isPlaceholderResumeUrl(profile.resumeUrl)) {
    return {
      fileUrl: toSafeS3Url(profile.resumeUrl),
      fileName: profile.resume?.fileName || '',
      candidateName: profile.name || '',
    };
  }

  return null;
}

function resolveLocalUploadPath(fileUrl) {
  let cleanPath = String(fileUrl || '').split('?')[0];
  try {
    if (/^https?:\/\//i.test(cleanPath)) {
      cleanPath = new URL(cleanPath).pathname;
    }
  } catch {
    return null;
  }

  const normalized = cleanPath.replace(/\\/g, '/');
  const uploadsIdx = normalized.indexOf('/uploads/');
  const relative = uploadsIdx >= 0
    ? normalized.slice(uploadsIdx + '/uploads/'.length)
    : normalized.startsWith('uploads/')
      ? normalized.slice('uploads/'.length)
      : normalized.replace(/^\/+/, '');

  if (!relative) return null;
  const candidate = path.resolve(UPLOADS_ROOT, relative);
  if (candidate !== UPLOADS_ROOT && !candidate.startsWith(UPLOADS_ROOT + path.sep)) {
    return null;
  }
  return candidate;
}

async function readStreamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function buildSafeDownloadFileName({ fileName, candidateName, fileUrl, mimeType }) {
  const urlPath = String(fileUrl || '').split('?')[0];
  const baseFromFile = fileName || (urlPath ? path.basename(urlPath) : '');
  const extFromDetected = extensionForMimeType(mimeType, path.extname(baseFromFile) || '.pdf');

  let base = candidateName
    ? `${String(candidateName).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/\s+/g, '_')}_resume`
    : String(baseFromFile || 'resume').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_\-. ]/g, '').trim().replace(/\s+/g, '_');

  if (!base) base = 'candidate_resume';
  return `${base}${extFromDetected}`;
}

/**
 * Fetches a resume from S3 or local disk and streams it cleanly with verified Content-Type,
 * Content-Disposition, and permissive framing headers so cross-origin previews never fail.
 */
export async function sendResolvedResumeResponse(req, res, resolved, options = {}) {
  const { disposition = 'inline' } = options;
  if (!resolved?.fileUrl) {
    return res.status(404).json({ error: 'No resume found for this candidate.' });
  }

  const { fileUrl, fileName, candidateName } = resolved;
  const isS3 = fileUrl.includes('amazonaws.com');

  let buffer;
  let sourceMime = '';

  if (isS3) {
    try {
      const { stream, contentType } = await getResumeStreamFromS3(fileUrl);
      sourceMime = contentType || '';
      buffer = await readStreamToBuffer(stream);
    } catch (err) {
      const status = err?.$metadata?.httpStatusCode;
      if (status === 404 || err?.name === 'NoSuchKey' || err?.name === 'NotFound') {
        return res.status(404).json({ error: 'Resume file could not be found in storage.' });
      }
      throw err;
    }
  } else {
    const localPath = resolveLocalUploadPath(fileUrl);
    if (!localPath || !fs.existsSync(localPath)) {
      return res.status(404).json({ error: 'Resume file could not be found on server.' });
    }
    buffer = await fs.promises.readFile(localPath);
  }

  if (!buffer || buffer.length === 0) {
    return res.status(404).json({ error: 'Resume file is empty or unavailable.' });
  }

  const detectedMime = detectBufferMimeType(buffer, fileName || fileUrl);
  const contentType =
    detectedMime !== 'application/octet-stream'
      ? detectedMime
      : sourceMime && sourceMime !== 'application/octet-stream'
        ? sourceMime
        : 'application/octet-stream';

  const safeFilename = buildSafeDownloadFileName({
    fileName,
    candidateName,
    fileUrl,
    mimeType: contentType,
  });

  // Never keep SAMEORIGIN X-Frame-Options when serving inline PDFs for cross-origin preview modal
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', 'frame-ancestors *');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', buffer.length);
  res.setHeader('X-Resume-Filename', safeFilename);
  res.setHeader('Content-Disposition', `${disposition}; filename="${safeFilename}"`);

  if (req.method === 'HEAD') {
    return res.status(200).end();
  }
  return res.status(200).send(buffer);
}
