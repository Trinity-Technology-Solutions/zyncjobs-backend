import express from 'express';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const archiver = require('archiver');
import { body, validationResult } from 'express-validator';
import { collectScreeningAnswers } from '../utils/screeningQuestions.js';
import { Op } from 'sequelize';
import Application from '../models/Application.js';
import Interview from '../models/Interview.js';
import Job from '../models/Job.js';
import User from '../models/User.js';
import Resume from '../models/Resume.js';
import { sendJobApplicationEmail, sendApplicationRejectionEmail, sendApplicationStatusEmail, sendEmployerApplicationEmail } from '../services/emailService.js';
import { updateLastActive } from '../services/gdprRetentionScheduler.js';
import NotificationService from '../services/notificationService.js';
import { authenticateToken } from '../middleware/auth.js';
import { isViewOnlyUser } from '../middleware/teamAuth.js';
import { runAutoRejection } from './aiRejectionSettings.js';
import { getSignedResumeUrl, getResumeStreamFromS3, toSafeS3Url } from '../services/s3Service.js';
import TeamMember from '../models/TeamMember.js';
import { formatJobCode } from '../utils/idGenerator.js';
import {
  authorizeApplicationResumeAccess,
  isAdminRole,
  isEmployerSideRole,
  resolveApplicationResume,
  resolveTeamEmailsForUser,
  sendResolvedResumeResponse,
} from '../utils/resumeAccess.js';
import { detectBufferMimeType, extensionForMimeType } from '../utils/pdfValidation.js';

// Block Viewer role from write operations
const blockViewer = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return next(); // no token = let other auth handle it
    const { verifyToken } = await import('../utils/jwt.js');
    const decoded = verifyToken(authHeader.replace('Bearer ', ''));
    const user = await User.findOne({ where: { id: decoded.userId }, attributes: ['id', 'email'] });
    if (!user) return next();
    const tm = await TeamMember.findOne({ where: { memberEmail: user.email.toLowerCase(), status: 'active' } });
    if (tm?.role === 'Viewer') {
      return res.status(403).json({ error: 'Access denied', message: 'Viewer role cannot perform this action' });
    }
    next();
  } catch {
    next();
  }
};

const router = express.Router();
const PLACEHOLDERS = ['resume_from_quick_apply', 'resume_from_profile', 'resume_uploaded'];

// Resolves the company (team) owner email that a given email belongs to.
// For an owner/standalone employer this returns their own email.
async function resolveTeamOwnerEmail(email) {
  let ownerEmail = email.toLowerCase();
  const teamRecord = await TeamMember.findOne({ where: { memberEmail: ownerEmail } });
  if (teamRecord?.employerId) {
    if (teamRecord.employerId.includes('@')) {
      ownerEmail = teamRecord.employerId.toLowerCase();
    } else {
      const ownerRecord = await TeamMember.findOne({
        where: { employerId: teamRecord.employerId, role: 'Owner' },
        attributes: ['memberEmail']
      });
      if (ownerRecord?.memberEmail) ownerEmail = ownerRecord.memberEmail.toLowerCase();
    }
  }
  return ownerEmail;
}

// Collects the owner email plus all active team member emails.
async function collectTeamEmails(ownerEmail) {
  const normalizedOwnerEmail = ownerEmail.toLowerCase();
  const ownerRecord = await TeamMember.findOne({
    where: { memberEmail: { [Op.iLike]: normalizedOwnerEmail }, role: 'Owner' },
    attributes: ['employerId', 'memberEmail']
  });
  const teamIds = [...new Set([normalizedOwnerEmail, ownerRecord?.employerId].filter(Boolean))];
  const allEmails = [normalizedOwnerEmail];
  const teamMembers = await TeamMember.findAll({
    where: { employerId: { [Op.in]: teamIds }, status: 'active' },
    attributes: ['memberEmail']
  });
  teamMembers.forEach(m => allEmails.push(m.memberEmail.toLowerCase()));
  return [...new Set(allEmails)];
}

async function resolveResumeFileUrl(application) {
  const resolved = await resolveApplicationResume(application);
  return resolved?.fileUrl || null;
}

// POST /api/applications - Submit job application (login required)
router.post('/', authenticateToken, [
  body('jobId').notEmpty().withMessage('Job ID is required'),
  body('candidateName').notEmpty().withMessage('Full name is required'),
  body('candidateEmail').isEmail().withMessage('Valid email is required'),
  body('candidatePhone').optional(),
  body('resumeUrl').notEmpty().withMessage('Resume is required')
], async (req, res) => {
  try {
    console.log('📝 Application submission received:', { jobId: req.body.jobId });

    // Only candidates can apply
    if (req.user.role !== 'candidate') {
      return res.status(403).json({ error: 'Only candidates can apply for jobs' });
    }

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      console.log('❌ Validation errors:', errors.array());
      return res.status(400).json({ errors: errors.array() });
    }

    const { jobId, candidateName, candidateEmail, candidatePhone, coverLetter, candidateId, resumeUrl, resumeData, isQuickApply = false, skills = [], resumeSkills = [] } = req.body;

    // Check for duplicate application
    const existingApplication = await Application.findOne({
      where: {
        jobId,
        candidateEmail: { [Op.iLike]: candidateEmail }
      }
    });

    if (existingApplication) {
      console.log('⚠️ Duplicate application found');
      return res.status(400).json({ error: 'You have already applied for this job' });
    }

    // Get job details
    const job = await Job.findByPk(jobId);
    if (!job) {
      console.log('❌ Job not found:', jobId);
      return res.status(404).json({ error: 'Job not found' });
    }

    // Closed jobs no longer accept new applications
    if (job.status === 'closed') {
      console.log('⛔ Job is closed, rejecting application:', jobId);
      return res.status(400).json({ error: 'This job is no longer accepting applications.' });
    }

    console.log('✅ Job found:', { id: job.id, title: job.jobTitle, company: job.company });

    const questions = job.postingDetails?.screeningQuestions || [];
    const screeningAnswers = questions.length ? collectScreeningAnswers(questions, req.body.screeningAnswers) : [];
    if (!screeningAnswers) {
      return res.status(409).json({
        code: 'SCREENING_REQUIRED',
        error: 'Please answer the screening questions.',
        questions: questions.map(({ preferred, ...question }) => question)
      });
    }

    // Sanitize employerId - must be a valid UUID or null
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeEmployerId = job.employerId && uuidRegex.test(job.employerId) ? job.employerId : null;

    // Resolve candidateId from token user or lookup by email
    let resolvedCandidateId = candidateId || req.user?.id || null;
    if (!resolvedCandidateId) {
      const candidateUser = await User.findOne({ where: { email: { [Op.iLike]: candidateEmail } } });
      resolvedCandidateId = candidateUser?.id || null;
    }

    // Merge profile skills from DB with submitted skills
    const Profile = (await import('../models/Profile.js')).default;
    const candidateProfile = await Profile.findOne({ where: { email: { [Op.iLike]: candidateEmail } } });
    const profileSkills = Array.isArray(candidateProfile?.skills) ? candidateProfile.skills : [];
    const mergedSkills = [...new Set([...profileSkills, ...skills, ...resumeSkills])];

    // Create application
    const application = await Application.create({
      jobId,
      candidateId: resolvedCandidateId,
      candidateName,
      candidateEmail,
      candidatePhone: candidatePhone || '',
      employerId: safeEmployerId,
      employerEmail: job.employerEmail || job.postedBy || '',
      coverLetter: coverLetter || '',
      screeningAnswers,
      resumeUrl: resumeUrl || '',
      isQuickApply,
      status: 'pending',
      employerConfirmedRejection: false,
      skills: mergedSkills,
      resumeSkills
    });

    console.log('✅ Application created:', { id: application.id, jobId, candidateEmail });

    // Persist resumeUrl to Resume table + User.resumeUrl so it survives logout
    const PLACEHOLDERS = ['resume_from_quick_apply', 'resume_from_profile', 'resume_uploaded'];
    const realResumeUrl = resumeUrl && !PLACEHOLDERS.includes(resumeUrl) && resumeUrl.includes('/') ? resumeUrl : null;
    if (realResumeUrl) {
      const candidateUserId = candidateId || (await User.findOne({ where: { email: { [Op.iLike]: candidateEmail } } }))?.id;
      if (candidateUserId) {
        const existing = await Resume.findOne({ where: { userId: candidateUserId, fileUrl: realResumeUrl } });
        if (!existing) {
          await Resume.update({ isActive: false }, { where: { userId: candidateUserId } });
          await Resume.create({
            userId: candidateUserId,
            email: candidateEmail,
            fileName: realResumeUrl.split('/').pop() || 'resume.pdf',
            fileUrl: realResumeUrl,
            isActive: true,
            status: 'approved'
          });
          await User.update({ resumeUrl: realResumeUrl }, { where: { id: candidateUserId } });
          console.log(`✅ Resume linked to user ${candidateUserId} from application`);
        }
      }
    }

    // Run auto-rejection check (non-blocking)
    runAutoRejection(application, job).catch(e => console.error('Auto-rejection check failed:', e.message));

    // Create notification for employer
    try {
      await NotificationService.createApplicationNotification(application);
      console.log('🔔 Notification created for employer');
    } catch (notificationError) {
      console.error('⚠️ Notification creation failed:', notificationError.message);
    }

    // Send confirmation email to candidate
    try {
      await sendJobApplicationEmail(
        candidateEmail,
        candidateName,
        job.jobTitle || job.title,
        job.company
      );
      console.log('📧 Confirmation email sent to candidate:', candidateEmail);
    } catch (emailError) {
      console.error('⚠️ Candidate email sending failed:', emailError.message);
    }

    // Send notification email to employer with candidate resume
    const employerEmail = job.employerEmail || job.postedBy;
    if (employerEmail) {
      try {
        // Get employer details
        const employer = safeEmployerId ? await User.findByPk(safeEmployerId) : null;
        const employerName = employer?.companyName || employer?.name || job.company;

        await sendEmployerApplicationEmail(
          employerEmail,
          job.jobTitle || job.title,
          job.company,
          { name: candidateName, email: candidateEmail, phone: candidatePhone, resumeUrl, coverLetter },
          employerName
        );
        console.log('📧 Employer notification email sent to:', employerEmail);
      } catch (emailError) {
        console.error('⚠️ Employer email sending failed:', emailError.message);
      }
    }

    res.status(201).json({
      message: 'Application submitted successfully!',
      application
    });
    // GDPR: track activity on job apply
    updateLastActive(req.user.id).catch(() => { });
  } catch (error) {
    console.error('❌ Application error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/employer/:employerEmail - Get applications by employer email (company-wide)
router.get('/employer/:employerEmail', async (req, res) => {
  try {
    const requestEmail = decodeURIComponent(req.params.employerEmail).toLowerCase();
    console.log('📋 Fetching company-wide applications for:', requestEmail);
    
    // Collect all team member emails
    const TeamMember = (await import('../models/TeamMember.js')).default;
    let ownerEmail = requestEmail;
    const teamRecord = await TeamMember.findOne({ where: { memberEmail: requestEmail } });
    if (teamRecord?.employerId) {
      if (teamRecord.employerId.includes('@')) {
        ownerEmail = teamRecord.employerId.toLowerCase();
      } else {
        const ownerRecord = await TeamMember.findOne({
          where: { employerId: teamRecord.employerId, role: 'Owner' },
          attributes: ['memberEmail']
        });
        if (ownerRecord?.memberEmail) ownerEmail = ownerRecord.memberEmail.toLowerCase();
      }
    }
    const uniqueEmails = await collectTeamEmails(ownerEmail);
    
    const applications = await Application.findAll({ 
      where: {
        [Op.or]: uniqueEmails.map(email => ({ employerEmail: { [Op.iLike]: email } }))
      },
      order: [['createdAt', 'DESC']]
    });

    // Fetch full job details for each application
    const applicationsWithJobs = await Promise.all(
      applications.map(async (app) => {
        const job = await Job.findOne({
          where: {
            [Op.or]: [
              { id: app.jobId },
              { positionId: app.jobId }
            ]
          }
        });
        return {
          ...app.toJSON(),
          jobTitle: job ? (job.jobTitle || job.title) : 'Unknown Position',
          jobCode: job ? formatJobCode(job.positionId, job.company) : '',
          jobId: job ? {
            _id: job.id,
            id: job.id,
            jobTitle: job.jobTitle || job.title,
            jobCode: formatJobCode(job.positionId, job.company),
            company: job.company,
            location: job.location,
            jobDescription: job.jobDescription || job.description,
            salary: job.salary,
            skills: job.skills || []
          } : null
        };
      })
    );

    console.log('✅ Found company-wide applications:', applications.length);
    res.json(applicationsWithJobs);
  } catch (error) {
    console.error('Error fetching company applications:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/candidate/:email - Get applications by candidate email
router.get('/candidate/:email', async (req, res) => {
  try {
    const email = decodeURIComponent(req.params.email);
    console.log('Fetching applications for email:', email);

    const applications = await Application.findAll({
      where: {
        candidateEmail: { [Op.iLike]: email }
      },
      order: [['createdAt', 'DESC']]
    });

    // Fetch full job details for each application
    const applicationsWithJobs = await Promise.all(
      applications.map(async (app) => {
        const job = await Job.findOne({
          where: {
            [Op.or]: [
              { id: app.jobId },
              { positionId: app.jobId }
            ]
          }
        });
        return {
          ...app.toJSON(),
          jobTitle: job ? (job.jobTitle || job.title) : 'Unknown Position',
          jobCode: job ? formatJobCode(job.positionId, job.company) : '',
          jobId: job ? {
            _id: job.id,
            id: job.id,
            jobTitle: job.jobTitle || job.title,
            jobCode: formatJobCode(job.positionId, job.company),
            company: job.company,
            location: job.location,
            jobDescription: job.jobDescription || job.description,
            salary: job.salary,
            skills: job.skills || []
          } : null
        };
      })
    );

    console.log('Found applications:', applications.length);
    res.json(applicationsWithJobs);
  } catch (error) {
    console.error('Error fetching applications:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/job/:jobId - Get applications for a job
router.get('/job/:jobId', authenticateToken, async (req, res) => {
  try {
    const { jobId } = req.params;

    console.log('📋 Fetching applications for jobId:', jobId);

    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      console.log('❌ Invalid jobId');
      return res.status(400).json({ error: 'Valid job ID is required' });
    }

    // View Only users see no applications
    if (await isViewOnlyUser(req.user.email.toLowerCase())) {
      return res.json([]);
    }

    const job = await Job.findOne({
      where: {
        [Op.or]: [
          { id: jobId },
          { positionId: jobId }
        ]
      }
    });

    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    // Verify the authenticated employer owns this job
    const userEmail = req.user.email.toLowerCase();
    const teamMember = await TeamMember.findOne({
      where: { memberEmail: { [Op.iLike]: userEmail }, status: 'active' }
    });

    let allowedEmails;
    if (teamMember && teamMember.employerId) {
      const ownerEmail = teamMember.employerId.includes('@')
        ? teamMember.employerId.toLowerCase()
        : teamMember.employerId;
      allowedEmails = [ownerEmail];
      const teamMembers = await TeamMember.findAll({
        where: { employerId: ownerEmail, status: 'active' },
        attributes: ['memberEmail']
      });
      allowedEmails = [...allowedEmails, ...teamMembers.map(m => m.memberEmail.toLowerCase())];
      allowedEmails = [...new Set(allowedEmails)];
    } else {
      allowedEmails = [userEmail];
    }

    if (!allowedEmails.includes(job.employerEmail?.toLowerCase())) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const applications = await Application.findAll({
      where: { jobId: job.id },
      order: [['createdAt', 'DESC']]
    });

    // Repair legacy application rows that were left pending/applied even though an
    // interview already exists. Also reconcile duplicate resume rows for the same
    // candidate and job, while preserving terminal application decisions.
    const candidateEmails = [...new Set(applications.map(app => app.candidateEmail?.toLowerCase()).filter(Boolean))];
    if (candidateEmails.length) {
      const interviewEmailFilters = candidateEmails.map(email => ({ candidateEmail: { [Op.iLike]: email } }));
      const existingInterviews = await Interview.findAll({
        where: {
          jobId: job.id,
          status: { [Op.in]: ['scheduled', 'confirmed', 'accepted', 'rescheduled', 'completed'] },
          [Op.or]: interviewEmailFilters
        },
        order: [['scheduledDate', 'DESC']]
      });
      const latestInterviewByEmail = new Map();
      for (const interview of existingInterviews) {
        const email = interview.candidateEmail?.toLowerCase();
        if (email && !latestInterviewByEmail.has(email)) latestInterviewByEmail.set(email, interview);
      }

      for (const application of applications) {
        const email = application.candidateEmail?.toLowerCase();
        const matchingInterview = email ? latestInterviewByEmail.get(email) : null;
        if (!matchingInterview || ['rejected', 'withdrawn', 'hired'].includes(application.status)) continue;
        const timeline = Array.isArray(application.timeline) ? application.timeline : [];
        const alreadyRecorded = timeline.some(item => item?.interviewId === matchingInterview.id);
        if (application.status !== 'interviewed' || !alreadyRecorded) {
          await application.update({
            status: 'interviewed',
            timeline: alreadyRecorded ? timeline : [...timeline, {
              status: 'interviewed',
              date: matchingInterview.createdAt?.toISOString?.() || new Date().toISOString(),
              note: `${matchingInterview.round || 'Interview'} round scheduled.`,
              updatedBy: 'Interview scheduling',
              interviewId: matchingInterview.id
            }]
          });
        }
      }
    }
    const jobTitle = job ? (job.jobTitle || job.title) : 'Unknown Position';
    const jobCode = job ? formatJobCode(job.positionId, job.company) : '';

    // Enrich with candidate skills from Profile and calculate AI scores
    const Profile = (await import('../models/Profile.js')).default;
    const emails = applications.map(a => a.candidateEmail).filter(Boolean);
    const profiles = emails.length > 0
      ? await Profile.findAll({ where: { email: { [Op.in]: emails } }, attributes: ['email', 'skills', 'yearsExperience', 'education', 'location', 'jobTitle'] })
      : [];
    const profilesMap = {};
    profiles.forEach(p => {
      profilesMap[p.email.toLowerCase()] = {
        skills: p.skills || [],
        yearsExperience: p.yearsExperience || '0',
        education: p.education || '',
        location: p.location || '',
        jobTitle: p.jobTitle || ''
      };
    });

    const enriched = applications.map(a => {
      const profile = profilesMap[a.candidateEmail?.toLowerCase()] || {};

      // Calculate AI scores if not already present or if job requirements changed
      let aiAnalysis = a.aiAnalysis;
      if (!aiAnalysis && job) {
        // Import scoring functions
        const candidateSkills = profile.skills || [];
        const candidateYearsExp = parseFloat(profile.yearsExperience) || 0;

        // Simple scoring calculation (same as in aiRejectionSettings.js)
        const jobSkills = job.skills || [];
        let skillsScore = 50;
        if (jobSkills.length > 0 && candidateSkills.length > 0) {
          const matched = candidateSkills.filter(candidateSkill =>
            jobSkills.some(jobSkill =>
              candidateSkill.toLowerCase().includes(jobSkill.toLowerCase()) ||
              jobSkill.toLowerCase().includes(candidateSkill.toLowerCase()) ||
              candidateSkill.toLowerCase() === jobSkill.toLowerCase()
            )
          );
          skillsScore = Math.round((matched.length / jobSkills.length) * 100);
        } else if (jobSkills.length === 0) {
          skillsScore = 50;
        } else {
          // Job lists skills but the candidate profile has none — unknown, not zero.
          // Prevents candidates with sparse profiles being unfairly scored 0.
          skillsScore = 40;
        }

        // Experience scoring
        const EXP_MAP = { Entry: 0, Mid: 2, Senior: 5, Lead: 8 };
        let requiredYears = EXP_MAP[job.experienceLevel] ?? 2;
        if (job.experienceRange) {
          const rangeMatch = job.experienceRange.match(/(\d+)[-+]?\s*(?:to\s*)?(\d+)?\s*years?/i);
          if (rangeMatch) {
            requiredYears = parseInt(rangeMatch[1]);
          }
        }

        let experienceScore = 50;
        if (requiredYears === 0) {
          experienceScore = candidateYearsExp >= 0 ? 100 : 50;
        } else if (candidateYearsExp >= requiredYears) {
          experienceScore = Math.min(100, 85 + Math.min(15, (candidateYearsExp - requiredYears) * 3));
        } else {
          const ratio = candidateYearsExp / requiredYears;
          if (ratio >= 0.8) experienceScore = Math.round(ratio * 80);
          else if (ratio >= 0.5) experienceScore = Math.round(ratio * 60);
          else experienceScore = Math.round(ratio * 40);
        }

        const overallScore = Math.round((skillsScore * 0.6) + (experienceScore * 0.4));

        aiAnalysis = {
          skillsScore,
          experienceScore,
          overallScore,
          reasons: [],
          feedback: ''
        };
      }

      return {
        ...a.toJSON(),
        jobTitle,
        jobCode,
        skills: profile.skills || [],
        candidateProfile: profile,
        aiAnalysis: aiAnalysis || {
          skillsScore: 50,
          experienceScore: 50,
          overallScore: 50,
          reasons: [],
          feedback: ''
        }
      };
    });

    console.log('✅ Found applications:', applications.length);

    res.json(enriched);
  } catch (error) {
    console.error('Get job applications error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/job/:jobId/ai-scores - Get applications with AI analysis for a job
router.get('/job/:jobId/ai-scores', async (req, res) => {
  try {
    const { jobId } = req.params;

    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      return res.status(400).json({ error: 'Valid job ID is required' });
    }

    const job = await Job.findByPk(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const applications = await Application.findAll({
      where: { jobId },
      order: [['createdAt', 'DESC']]
    });

    // Import the scoring functions from aiRejectionSettings
    const { runAutoRejection } = await import('./aiRejectionSettings.js');

    // Calculate or retrieve AI scores for each application
    const applicationsWithScores = await Promise.all(
      applications.map(async (app) => {
        try {
          // If AI analysis already exists, use it; otherwise calculate it
          if (app.aiAnalysis && app.aiAnalysis.skillsScore !== undefined) {
            return {
              ...app.toJSON(),
              aiAnalysis: app.aiAnalysis
            };
          }

          // Calculate new AI analysis
          const result = await runAutoRejection(app, job, true); // dry run
          const aiAnalysis = result.scores || {
            skillsScore: 50,
            experienceScore: 50,
            overallScore: 50,
            reasons: [],
            feedback: ''
          };

          return {
            ...app.toJSON(),
            aiAnalysis
          };
        } catch (error) {
          console.error(`Error calculating AI score for application ${app.id}:`, error);
          return {
            ...app.toJSON(),
            aiAnalysis: {
              skillsScore: 0,
              experienceScore: 0,
              overallScore: 0,
              reasons: ['Error calculating score'],
              feedback: 'Unable to calculate AI score'
            }
          };
        }
      })
    );

    res.json(applicationsWithScores);
  } catch (error) {
    console.error('Get AI scores error:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/applications/job/:jobId/recalculate-scores - Recalculate AI scores for all applications
router.post('/job/:jobId/recalculate-scores', blockViewer, async (req, res) => {
  try {
    const { jobId } = req.params;

    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      return res.status(400).json({ error: 'Valid job ID is required' });
    }

    const job = await Job.findByPk(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const applications = await Application.findAll({
      where: { jobId },
      order: [['createdAt', 'DESC']]
    });

    // Import the scoring functions from aiRejectionSettings
    const { runAutoRejection } = await import('./aiRejectionSettings.js');

    let updatedCount = 0;

    // Recalculate AI scores for each application
    for (const app of applications) {
      try {
        const result = await runAutoRejection(app, job, true); // dry run to get scores
        if (result.scores) {
          await app.update({
            aiAnalysis: result.scores,
            aiScore: result.scores.overallScore
          });
          updatedCount++;
        }
      } catch (error) {
        console.error(`Error recalculating score for application ${app.id}:`, error);
      }
    }

    res.json({
      message: `Recalculated AI scores for ${updatedCount} applications`,
      totalApplications: applications.length,
      updatedCount
    });
  } catch (error) {
    console.error('Recalculate scores error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/job/:jobId/export-csv - Export all applications as CSV
router.get('/job/:jobId/export-csv', async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      return res.status(400).json({ error: 'Valid job ID is required' });
    }

    const applications = await Application.findAll({ where: { jobId }, order: [['createdAt', 'DESC']] });
    if (!applications.length) return res.status(404).json({ error: 'No applications found' });

    const job = await Job.findByPk(jobId);
    const jobTitle = (job?.jobTitle || job?.title || 'job').replace(/[^a-zA-Z0-9_\- ]/g, '').replace(/\s+/g, '_');

    const headers = [
      'Candidate Name',
      'Email',
      'Phone',
      'Status',
      'Applied Date',
      'Job Title',
      'Experience',
      'Education',
      'Skills',
      'Cover Letter',
      'AI Score',
      'AI Suggestion',
      'Resume URL',
      'Quick Apply',
      'Application ID'
    ];

    const csvRows = [headers.map(h => `"${h}"`).join(',')];

    for (const app of applications) {
      const row = [
        app.candidateName || '',
        app.candidateEmail || '',
        app.candidatePhone || '',
        app.status || '',
        // Prefix with apostrophe to prevent Excel from auto-detecting the date as a Date type,
        // which causes ######## display in narrow columns. The ' is a text prefix marker in Excel
        // and is not displayed; other spreadsheet apps (Google Sheets, LibreOffice, Numbers) also
        // treat ' as a text indicator, keeping the value readable.
        app.createdAt ? `'${new Date(app.createdAt).toISOString().split('T')[0]}` : '',
        job?.jobTitle || job?.title || '',
        app.candidateExperience || '',
        app.candidateEducation || '',
        Array.isArray(app.skills) ? app.skills.join('; ') : '',
        (app.coverLetter || '').replace(/"/g, '""'),
        app.aiScore != null ? String(app.aiScore) : '',
        app.aiSuggestion || '',
        app.resumeUrl || '',
        app.isQuickApply ? 'Yes' : 'No',
        app.id || app._id || ''
      ];
      csvRows.push(row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','));
    }

    const csvContent = csvRows.join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${jobTitle}_applications.csv"`);
    res.send(csvContent);
  } catch (error) {
    console.error('CSV export error:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/job/:jobId/bulk-download-resumes - ZIP all resumes for a job
router.get('/job/:jobId/bulk-download-resumes', authenticateToken, async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      return res.status(400).json({ error: 'Valid job ID is required' });
    }

    const job = await Job.findOne({
      where: {
        [Op.or]: [{ id: jobId }, { positionId: jobId }]
      }
    });
    if (!job) return res.status(404).json({ error: 'Job not found' });

    if (!isAdminRole(req.user)) {
      const userEmail = String(req.user?.email || '').trim().toLowerCase();
      if (userEmail && (await isViewOnlyUser(userEmail))) {
        return res.status(403).json({ error: 'Viewer role cannot download candidate resumes' });
      }
      if (!isEmployerSideRole(req.user)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      const teamEmails = await resolveTeamEmailsForUser(userEmail);
      const jobOwnerEmails = [job.employerEmail, job.postedByEmail, job.assignedTo]
        .filter(Boolean)
        .map(e => String(e).trim().toLowerCase());
      const authorized =
        jobOwnerEmails.some(e => teamEmails.includes(e)) ||
        (req.user?.id && String(job.employerId) === String(req.user.id));
      if (!authorized) {
        return res.status(403).json({ error: 'You do not have permission to download resumes for this job' });
      }
    }

    const applications = await Application.findAll({ where: { jobId: job.id }, order: [['createdAt', 'DESC']] });
    if (!applications.length) return res.status(404).json({ error: 'No applications found' });

    const resolved = [];
    for (const app of applications) {
      const resolvedResume = await resolveApplicationResume(app);
      if (resolvedResume?.fileUrl) resolved.push({ app, resolvedResume });
    }
    if (!resolved.length) return res.status(404).json({ error: 'No resumes available to download' });

    const jobTitle = (job?.jobTitle || job?.title || 'job').replace(/[^a-zA-Z0-9_\- ]/g, '').replace(/\s+/g, '_');

    const { default: pathModule } = await import('path');
    const { existsSync, promises: fsPromises } = await import('fs');

    const archive = archiver('zip', { zlib: { level: 6 } });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${jobTitle}_resumes.zip"`);
    archive.pipe(res);

    for (const { app, resolvedResume } of resolved) {
      const { fileUrl, fileName } = resolvedResume;
      const safeName = (app.candidateName || 'candidate').replace(/[^a-zA-Z0-9 ]/g, '').replace(/\s+/g, '_');
      try {
        let buffer = null;
        if (fileUrl.includes('amazonaws.com')) {
          const { stream } = await getResumeStreamFromS3(fileUrl);
          const chunks = [];
          for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          buffer = Buffer.concat(chunks);
        } else {
          const cleanPath = fileUrl.split('?')[0].replace(/^https?:\/\/[^/]+/i, '');
          const rel = cleanPath.replace(/^\/api/, '').replace(/^\/+/, '');
          const localPath = pathModule.join(process.cwd(), rel);
          if (existsSync(localPath)) {
            buffer = await fsPromises.readFile(localPath);
          }
        }
        if (buffer && buffer.length > 0) {
          const mime = detectBufferMimeType(buffer, fileName || fileUrl);
          const ext = extensionForMimeType(mime, '.pdf');
          const entryName = `${safeName}_${String(app.id).slice(0, 8)}${ext}`;
          archive.append(buffer, { name: entryName });
        }
      } catch (e) {
        console.error(`[bulk-download] Skipping ${app.id}:`, e.message);
      }
    }

    await archive.finalize();
  } catch (error) {
    console.error('Bulk download error:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/job/:jobId/count - Get application count for a job (supports ?status=)
router.get('/job/:jobId/count', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { status } = req.query;

    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      return res.json({ count: 0 });
    }

    const where = { jobId };
    if (status) where.status = status;

    const count = await Application.count({ where });
    res.json({ count });
  } catch (error) {
    console.error('Count applications error:', error);
    res.json({ count: 0 });
  }
});

// GET /api/applications/job/:jobId/hired-count - Get hired count for a job
router.get('/job/:jobId/hired-count', async (req, res) => {
  try {
    const { jobId } = req.params;

    if (!jobId || jobId === 'undefined' || jobId === 'null') {
      return res.json({ count: 0 });
    }

    const count = await Application.count({ where: { jobId, status: 'hired' } });
    res.json({ count });
  } catch (error) {
    console.error('Hired count error:', error);
    res.json({ count: 0 });
  }
});

// PUT /api/applications/:id/status - Update application status
router.put('/:id/status', blockViewer, [
  body('status').isIn(['pending', 'applied', 'reviewed', 'shortlisted', 'interviewed', 'rejected', 'hired']).withMessage('Invalid status')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { status, employerConfirmedRejection, note, updatedBy } = req.body;
    const application = await Application.findByPk(req.params.id);

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const oldStatus = application.status;

    // Build update payload
    const updatePayload = { status };

    // If employer explicitly confirms rejection, set the flag
    if (status === 'rejected' && employerConfirmedRejection === true) {
      updatePayload.employerConfirmedRejection = true;
    }

    // If AI sets rejection (no employerConfirmedRejection flag), keep flag false
    if (status === 'rejected' && !employerConfirmedRejection) {
      updatePayload.employerConfirmedRejection = false;
    }

    // Append to timeline
    const existingTimeline = application.timeline || [];
    updatePayload.timeline = [
      ...existingTimeline,
      {
        status,
        date: new Date().toISOString(),
        note: note || '',
        updatedBy: updatedBy || 'system'
      }
    ];

    await application.update(updatePayload);

    console.log(`🔄 Application status changed | Application ID: ${application.id} | Candidate ID: ${application.candidateId || application.candidateEmail || 'unknown'} | Old Status: ${oldStatus} | New Status: ${status}`);

    const job = await Job.findByPk(application.jobId);

    // Create notification for status change
    try {
      await NotificationService.createApplicationStatusNotification(application, status);
    } catch (notificationError) {
      console.error('⚠️ Status notification creation failed:', notificationError.message);
    }

    // Send rejection email whenever the application transitions INTO 'rejected'.
    // The oldStatus !== 'rejected' guard prevents duplicate emails if an already-rejected
    // application is re-submitted with status 'rejected'.
    try {
      if (status === 'rejected' && oldStatus !== 'rejected') {
        if (!job) {
          console.warn(`⚠️ Rejection email skipped | Application ID: ${application.id} | Reason: job not found (${application.jobId})`);
        } else if (!application.candidateEmail) {
          console.warn(`⚠️ Rejection email skipped | Application ID: ${application.id} | Reason: candidate email missing`);
        } else {
          // Get employer details
          const employer = application.employerId ? await User.findByPk(application.employerId) : null;
          const employerEmail = application.employerEmail || job.employerEmail || job.postedBy;
          const employerName = employer?.companyName || employer?.name || job.company;

          const emailResult = await sendApplicationRejectionEmail(
            application.candidateEmail,
            application.candidateName,
            job.jobTitle || job.title,
            job.company,
            null,
            [],
            employerEmail,
            employerName
          );
          if (emailResult?.success) {
            console.log(`📧 Rejection email sent to candidate | Application ID: ${application.id} | Candidate: ${application.candidateEmail} | Old Status: ${oldStatus} | New Status: ${status}`);
          } else {
            console.error(`❌ Rejection email FAILED | Application ID: ${application.id} | Candidate: ${application.candidateEmail} | Error: ${emailResult?.error || 'unknown'}`);
          }
        }
      } else if (['reviewed', 'shortlisted', 'hired'].includes(status) && job) {
        // Get employer details
        const employer = application.employerId ? await User.findByPk(application.employerId) : null;
        const employerEmail = application.employerEmail || job.employerEmail || job.postedBy;
        const employerName = employer?.companyName || employer?.name || job.company;

        await sendApplicationStatusEmail(
          application.candidateEmail,
          application.candidateName,
          job.jobTitle || job.title,
          job.company,
          status,
          employerEmail,
          employerName
        );
      }
    } catch (emailError) {
      console.error(`❌ Email sending failed | Application ID: ${application.id} | Status transition: ${oldStatus} -> ${status} | Error: ${emailError.message}`);
    }

    res.json({
      message: `Application status updated to ${status}`,
      application,
      oldStatus,
      newStatus: status
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/applications/:id - Update application
router.put('/:id', [
  body('coverLetter').optional().isLength({ max: 1000 }).withMessage('Cover letter must be less than 1000 characters')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { coverLetter } = req.body;
    const application = await Application.findByPk(req.params.id);

    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    if (application.status !== 'pending') {
      return res.status(400).json({ error: 'Cannot edit application after it has been reviewed' });
    }

    await application.update({ coverLetter });
    res.json({ message: 'Application updated successfully', application });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/:id/resume - Return proxy view URL for authorized employer/candidate
router.get('/:id/resume', authenticateToken, async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const access = await authorizeApplicationResumeAccess(req.user, application);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resolved = await resolveApplicationResume(application);
    if (!resolved) return res.status(404).json({ error: 'No resume found for this candidate.' });

    res.json({
      presignedUrl: `/api/resume-viewer/view/${application.id}`,
      downloadUrl: `/api/resume-viewer/download/${application.id}`,
      fileName: resolved.fileName || 'resume.pdf',
      candidateName: application.candidateName
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/applications/:id/resume/download - Stream resume file to authorized employer/candidate
router.get('/:id/resume/download', authenticateToken, async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const access = await authorizeApplicationResumeAccess(req.user, application);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resolved = await resolveApplicationResume(application);
    if (!resolved) return res.status(404).json({ error: 'No resume found for this candidate.' });

    return await sendResolvedResumeResponse(req, res, resolved, { disposition: 'attachment' });
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// GET /api/applications - Get all applications
router.get('/', authenticateToken, async (req, res) => {
  try {
    const { status, jobId, employerId, employerEmail, page, limit } = req.query;

    // View Only users see no applications
    if (await isViewOnlyUser(req.user.email.toLowerCase())) {
      return res.json({ applications: [], total: 0 });
    }

    // Resolve the authenticated user's company (team) owner
    const callerOwnerEmail = await resolveTeamOwnerEmail(req.user.email);

    // If a company email filter is requested, make sure it belongs to the
    // caller's own company — prevents cross-company data exposure.
    if (employerEmail) {
      const requestedOwnerEmail = await resolveTeamOwnerEmail(employerEmail);
      if (requestedOwnerEmail !== callerOwnerEmail) {
        return res.status(403).json({ error: 'Access denied' });
      }
    }

    // Company-wide scope: include applications linked to the team's jobs as well
    // as rows carrying a team email. Older application rows can have a stale or
    // missing employerEmail even though their jobId still identifies ownership.
    const companyEmails = await collectTeamEmails(callerOwnerEmail);
    const companyJobConditions = companyEmails.flatMap(email => ([
      { employerEmail: { [Op.iLike]: email } },
      { postedBy: { [Op.iLike]: email } },
      { postedByEmail: { [Op.iLike]: email } }
    ]));
    const companyJobs = await Job.findAll({
      where: { [Op.or]: companyJobConditions },
      attributes: ['id', 'positionId'],
      raw: true
    });
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const companyJobIds = [...new Set(companyJobs.map(job => job.id).filter(id => uuidPattern.test(id || '')))];
    const applicationScope = companyEmails.map(email => ({ employerEmail: { [Op.iLike]: email } }));
    if (companyJobIds.length) applicationScope.push({ jobId: { [Op.in]: companyJobIds } });
    const where = { [Op.or]: applicationScope };

    if (status) where.status = status;
    if (jobId) where.jobId = jobId;
    if (employerId) where.employerId = employerId;

    // If no pagination params, return all
    if (!page && !limit) {
      const rows = await Application.findAll({
        where,
        order: [['createdAt', 'DESC']]
      });

      // Enrich with candidateProfile (skills, experience, etc.)
      const Profile = (await import('../models/Profile.js')).default;
      const emails = rows.map(a => a.candidateEmail).filter(Boolean);
      const profiles = emails.length > 0
        ? await Profile.findAll({ where: { email: { [Op.in]: emails } }, attributes: ['email', 'skills', 'yearsExperience', 'education', 'location', 'jobTitle', 'profilePhoto'] })
        : [];
      const profileMap = {};
      profiles.forEach(p => { profileMap[p.email.toLowerCase()] = p; });

      const enrichedRows = await Promise.all(rows.map(async (app) => {
        const job = await Job.findOne({
          where: {
            [Op.or]: [
              { id: app.jobId },
              { positionId: app.jobId }
            ]
          }
        });
        const profile = profileMap[app.candidateEmail?.toLowerCase()] || {};
        const profileSkills = Array.isArray(profile.skills) ? profile.skills : [];
        const appSkills = Array.isArray(app.skills) ? app.skills : [];
        const mergedSkills = [...new Set([...profileSkills, ...appSkills])];

        // Calculate aiAnalysis scores (same logic as /job/:jobId route)
        // Recompute when missing OR stale (all-zero breakdown written by older buggy versions)
        let aiAnalysis = app.aiAnalysis;
        const isStaleAnalysis = aiAnalysis &&
          aiAnalysis.overallScore === 0 && aiAnalysis.skillsScore === 0 && aiAnalysis.experienceScore === 0;
        if ((!aiAnalysis || isStaleAnalysis) && job) {
          const jobSkills = Array.isArray(job.skills) ? job.skills : [];
          const candidateYearsExp = parseFloat(profile.yearsExperience) || 0;
          let skillsScore = 50;
          if (jobSkills.length > 0 && mergedSkills.length > 0) {
            // Count matched JOB skills (deduped, capped 0-100) — mirrors aiRejectionSettings scoring
            const csLower = mergedSkills.map(s => String(s).toLowerCase().trim()).filter(Boolean);
            const jsLower = jobSkills.map(s => String(s).toLowerCase().trim()).filter(Boolean);
            const matched = jsLower.filter(js =>
              csLower.some(cs => cs.includes(js) || js.includes(cs))
            );
            skillsScore = Math.max(0, Math.min(100, Math.round((matched.length / jsLower.length) * 100)));
          } else if (jobSkills.length === 0) {
            skillsScore = 50;
          } else {
            skillsScore = 0;
          }
          const EXP_MAP = { Entry: 0, Mid: 2, Senior: 5, Lead: 8 };
          let requiredYears = EXP_MAP[job.experienceLevel] ?? 2;
          if (job.experienceRange) {
            const m = job.experienceRange.match(/(\d+)[-+]?\s*(?:to\s*)?(\d+)?\s*years?/i);
            if (m) requiredYears = parseInt(m[1]);
          }
          let experienceScore = 50;
          if (requiredYears === 0) {
            experienceScore = 100;
          } else if (candidateYearsExp >= requiredYears) {
            experienceScore = Math.min(100, 85 + Math.min(15, (candidateYearsExp - requiredYears) * 3));
          } else {
            const ratio = candidateYearsExp / requiredYears;
            experienceScore = ratio >= 0.8 ? Math.round(ratio * 80) : ratio >= 0.5 ? Math.round(ratio * 60) : Math.round(ratio * 40);
          }
          aiAnalysis = {
            skillsScore,
            experienceScore,
            overallScore: Math.round(skillsScore * 0.6 + experienceScore * 0.4),
            reasons: [],
            feedback: ''
          };
        }

        return {
          ...app.toJSON(),
          skills: mergedSkills,
          candidateProfile: {
            skills: profileSkills,
            yearsExperience: profile.yearsExperience || '',
            education: profile.education || '',
            location: profile.location || '',
            jobTitle: profile.jobTitle || '',
            profilePhoto: profile.profilePhoto || ''
          },
          jobTitle: job ? (job.jobTitle || job.title) : 'Unknown Position',
          jobCode: job ? formatJobCode(job.positionId, job.company) : '',
          jobId: job ? {
            _id: job.id,
            id: job.id,
            jobTitle: job.jobTitle || job.title,
            jobCode: formatJobCode(job.positionId, job.company),
            positionId: job.positionId,
            company: job.company,
            location: job.location,
            skills: job.skills || []
          } : app.jobId,
          aiAnalysis: aiAnalysis || { skillsScore: 50, experienceScore: 50, overallScore: 50, reasons: [], feedback: '' },
          aiScore: aiAnalysis?.overallScore ?? app.aiScore ?? null
        };
      }));
      return res.json({ applications: enrichedRows, total: enrichedRows.length });
    }

    const pageNum = parseInt(page) || 1;
    const limitNum = parseInt(limit) || 50;
    const { count, rows } = await Application.findAndCountAll({
      where,
      order: [['createdAt', 'DESC']],
      limit: limitNum,
      offset: (pageNum - 1) * limitNum
    });

    const enrichedRows = await Promise.all(rows.map(async (app) => {
      const job = await Job.findOne({
        where: {
          [Op.or]: [
            { id: app.jobId },
            { positionId: app.jobId }
          ]
        }
      });
      const jobCode = job ? formatJobCode(job.positionId, job.company) : '';
      return {
        ...app.toJSON(),
        jobTitle: job ? (job.jobTitle || job.title) : 'Unknown Position',
        jobCode,
        jobId: job ? {
          _id: job.id,
          id: job.id,
          jobTitle: job.jobTitle || job.title,
          jobCode,
          positionId: job.positionId,
          company: job.company,
          location: job.location,
          skills: job.skills || []
        } : null
      };
    }));

    res.json({
      applications: enrichedRows,
      totalPages: Math.ceil(count / limitNum),
      currentPage: pageNum,
      total: count
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Candidate-owned application history; do not invent dates for unrecorded status changes.
router.get('/:id/timeline', authenticateToken, async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    const viewer = req.user.email ? req.user : await User.findByPk(req.user.id);
    const isAdmin = ['admin', 'super_admin'].includes(req.user.role);
    if (!isAdmin && String(viewer?.email || '').toLowerCase() !== String(application.candidateEmail || '').toLowerCase()) return res.status(403).json({ error: 'Access denied' });
    let events = Array.isArray(application.timeline) ? application.timeline : [];
    if (!isAdmin) events = events.filter(event => event.status !== 'ai_rejected');
    if (!events.some(event => ['applied', 'pending'].includes(event.status)) && application.createdAt) {
      events = [{ status: 'applied', date: new Date(application.createdAt).toISOString(), note: 'Application submitted', updatedBy: application.candidateName || '' }, ...events];
    }
    res.json(events.map(event => ({ ...event, status: event.status === 'pending' ? 'applied' : event.status })).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()));
  } catch { res.status(500).json({ error: 'Unable to load application history' }); }
});

// PUT /api/applications/:id/withdraw - Withdraw application
router.put('/:id/withdraw', blockViewer, async (req, res) => {
  try {
    const { reason } = req.body;
    const application = await Application.findByPk(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    await application.update({
      status: 'withdrawn',
      withdrawnAt: new Date(),
      withdrawalReason: reason || '',
      timeline: [...(Array.isArray(application.timeline) ? application.timeline : []), { status: 'withdrawn', date: new Date().toISOString(), note: reason || '', updatedBy: application.candidateName || 'Candidate' }]
    });

    res.json({ message: 'Application withdrawn successfully', application });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/applications/:id - Delete application
router.delete('/:id', blockViewer, async (req, res) => {
  try {
    console.log('Attempting to delete application:', req.params.id);
    const application = await Application.findByPk(req.params.id);

    if (!application) {
      console.log('Application not found:', req.params.id);
      const allApps = await Application.findAll({ attributes: ['id'] });
      console.log('Available applications:', allApps.map(a => a.id));
      return res.status(404).json({ error: 'Application not found' });
    }

    await application.destroy();
    console.log('Application deleted:', req.params.id);
    res.json({ message: 'Application deleted successfully' });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
