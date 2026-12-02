import express from 'express';
import { Op } from 'sequelize';
import Application from '../models/Application.js';
import Resume from '../models/Resume.js';
import User from '../models/User.js';
import { authenticateToken } from '../middleware/auth.js';
import {
  authorizeApplicationResumeAccess,
  authorizeCandidateEmailResumeAccess,
  resolveApplicationResume,
  resolveCandidateResumeByEmail,
  sendResolvedResumeResponse,
} from '../utils/resumeAccess.js';

const router = express.Router();

// GET /api/resume-viewer/view/:applicationId
// Streams the candidate's active resume inline for authorized users
router.get('/view/:applicationId', authenticateToken, async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.applicationId);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const access = await authorizeApplicationResumeAccess(req.user, application);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resolved = await resolveApplicationResume(application);
    if (!resolved) return res.status(404).json({ error: 'No resume file found for this candidate.' });

    return await sendResolvedResumeResponse(req, res, resolved, { disposition: 'inline' });
  } catch (error) {
    console.error('Resume view proxy error:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// GET /api/resume-viewer/download/:applicationId
// Forces download with authentic MIME type and extension
router.get('/download/:applicationId', authenticateToken, async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.applicationId);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const access = await authorizeApplicationResumeAccess(req.user, application);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resolved = await resolveApplicationResume(application);
    if (!resolved) return res.status(404).json({ error: 'Resume file not found' });

    return await sendResolvedResumeResponse(req, res, resolved, { disposition: 'attachment' });
  } catch (error) {
    console.error('Resume download error:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// GET /api/resume-viewer/candidate/:candidateEmail/stream - Stream resume by email
router.get('/candidate/:candidateEmail/stream', authenticateToken, async (req, res) => {
  try {
    const decodedEmail = decodeURIComponent(req.params.candidateEmail);
    const forceDownload = req.query.download === '1';

    const access = await authorizeCandidateEmailResumeAccess(req.user, decodedEmail);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resolved = await resolveCandidateResumeByEmail(decodedEmail);
    if (!resolved) return res.status(404).json({ error: 'No resume found for this candidate.' });

    return await sendResolvedResumeResponse(req, res, resolved, {
      disposition: forceDownload ? 'attachment' : 'inline',
    });
  } catch (error) {
    console.error('Resume stream by email error:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// GET /api/resume-viewer/candidate/:candidateEmail
router.get('/candidate/:candidateEmail', authenticateToken, async (req, res) => {
  try {
    const decodedEmail = decodeURIComponent(req.params.candidateEmail);

    const access = await authorizeCandidateEmailResumeAccess(req.user, decodedEmail);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resume = await Resume.findOne({
      where: {
        isActive: { [Op.ne]: false },
        email: { [Op.iLike]: decodedEmail },
      },
      order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']],
    });

    if (!resume) {
      const user = await User.findOne({ where: { email: { [Op.iLike]: decodedEmail } } });
      if (!user?.resumeUrl) return res.status(404).json({ error: 'Resume not found' });
      return res.json({
        id: user.id,
        fileUrl: `/api/resume-viewer/candidate/${encodeURIComponent(decodedEmail)}/stream`,
        fileName: 'Resume.pdf',
        parsedData: {
          name: user.name,
          email: user.email,
          phone: user.phone,
          location: user.location,
          title: user.title,
          skills: user.skills || [],
        },
      });
    }

    res.json({
      ...resume.toJSON(),
      fileUrl: `/api/resume-viewer/candidate/${encodeURIComponent(decodedEmail)}/stream`,
    });
  } catch (error) {
    console.error('Resume viewer error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/resume-viewer/:applicationId - Get resume metadata for modal
router.get('/:applicationId', authenticateToken, async (req, res) => {
  try {
    const application = await Application.findByPk(req.params.applicationId);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const access = await authorizeApplicationResumeAccess(req.user, application);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ error: access.error });
    }

    const resolved = await resolveApplicationResume(application);
    if (!resolved) {
      return res.status(404).json({
        error: 'No resume file found for this candidate. They may not have uploaded a resume yet.',
      });
    }

    res.json({
      applicationId: application.id,
      candidateName: application.candidateName,
      candidateEmail: application.candidateEmail,
      resume: {
        viewUrl: `/api/resume-viewer/view/${application.id}`,
        downloadUrl: `/api/resume-viewer/download/${application.id}`,
        fileName: resolved.fileName || 'resume.pdf',
      },
    });
  } catch (error) {
    console.error('Resume viewer error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
