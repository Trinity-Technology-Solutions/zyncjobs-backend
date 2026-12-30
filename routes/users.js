import express from 'express';
import { body, validationResult } from 'express-validator';
import { enhanceValidationErrors } from '../utils/errorSuggestions.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import User from '../models/User.js';
import Profile from '../models/Profile.js';
import RefreshSession from '../models/RefreshSession.js';
import { Op } from 'sequelize';
import { generateAccessToken, generateRefreshToken, verifyToken, verifyRefreshToken } from '../utils/jwt.js';
import { ensureRefreshSession, revokeRefreshSession, revokeAllSessionsForUser, rotateRefreshSession, createRefreshSession } from '../utils/refreshSessions.js';
import { authenticateToken } from '../middleware/auth.js';
import { sendWelcomeEmail } from '../services/emailService.js';
import { updateLastActive } from '../services/gdprRetentionScheduler.js';
import { logAdminAction } from './adminAudit.js';
import { registrationGuard, emailVerificationGuard } from '../middleware/settingsMiddleware.js';
import TeamMember from '../models/TeamMember.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

// Helper function to get team member permissions
function getTeamMemberPermissions(role) {
  const permissions = {
    'Owner': {
      canPostJobs: true,
      canManageApplications: true,
      canInviteMembers: true,
      canRemoveMembers: true,
      canChangeRoles: true,
      canViewAnalytics: true,
      canAccessTeam: true,
      canAccessDashboard: true,
      canAccessJobPosting: true,
      canAccessJobManagement: true,
      canAccessApplications: true,
      canAccessCandidateRanking: true,
      canAccessInterviews: true,
      canAccessPostedJobs: true
    },
    'Recruiter': {
      canPostJobs: true,
      canManageApplications: true,
      canInviteMembers: false,
      canRemoveMembers: false,
      canChangeRoles: false,
      canViewAnalytics: false,
      canAccessTeam: false,
      canAccessDashboard: true,
      canAccessJobPosting: true,
      canAccessJobManagement: true,
      canAccessApplications: true,
      canAccessCandidateRanking: false,
      canAccessInterviews: true,
      canAccessPostedJobs: true
    },
    'Viewer': {
      canPostJobs: false,
      canManageApplications: false,
      canInviteMembers: false,
      canRemoveMembers: false,
      canChangeRoles: false,
      canViewAnalytics: true,
      canAccessTeam: false,
      canAccessDashboard: true,
      canAccessJobPosting: false,
      canAccessJobManagement: false,
      canAccessApplications: true,
      canAccessCandidateRanking: false,
      canAccessInterviews: true,
      canAccessPostedJobs: true
    }
  };
  
  return permissions[role] || permissions['Viewer'];
}

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load companies list once
let companiesList = [];
try {
  companiesList = JSON.parse(readFileSync(join(__dirname, '../data/companies.json'), 'utf8'));
} catch (e) {
  console.warn('Could not load companies.json:', e.message);
}

// Check if email domain matches a known company
const checkDomainVerification = (email) => {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return { status: 'pending', matched: null };
  const match = companiesList.find(c => c.domain && c.domain.toLowerCase() === domain);
  return match
    ? { status: 'verified', matched: match }
    : { status: 'pending', matched: null };
};

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    error: 'Too many login attempts from this IP. Please try again in 15 minutes.'
  })
});

// POST /api/users/register - Register new user
router.post('/register', registrationGuard, [
  body('email').isEmail().withMessage('Valid email is required'),
  body('password').isLength({ min: 6 }).withMessage('Password must be at least 6 characters')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: enhanceValidationErrors(errors) });
    }

    const { 
      name, 
      fullName, 
      email, 
      password, 
      userType, 
      phone, 
      company, 
      companyName, 
      companyLogo, 
      companyWebsite, 
      location,
      employerId,
      // New company verification fields
      domainVerification,
      companyProfile,
      // GST verification
      gstNumber,
      gstVerification,
      verificationStatus: requestedStatus
    } = req.body;

    const userName = name || fullName || '';
    const companyField = company || companyName || '';

    console.log('🔍 Registration attempt for:', email);
    console.log('🔍 UserType received:', userType);
    console.log('🔍 Domain verification data:', domainVerification);

    const existingUser = await User.findOne({ 
      where: { email: { [Op.iLike]: email } }
    });
    
    if (existingUser) {
      // Block re-registration if this is a pending admin/recruiter invite
      if (!existingUser.isActive && existingUser.inviteToken) {
        return res.status(400).json({ error: 'This email has a pending admin invitation. Please check your email and use the invitation link to activate your account.' });
      }
      // If account was previously deleted (isActive=false or status='deleted'), allow re-registration
      if (!existingUser.isActive || existingUser.status === 'deleted') {
        // Remove FK-referenced rows first so User.destroy() doesn't violate foreign key constraints
        const userId = existingUser.id;
        const userEmail = existingUser.email;
        const safeDestroy = async (modelPath, condition, label) => {
          try {
            const Model = (await import(modelPath)).default;
            const count = await Model.destroy({ where: condition });
            if (count > 0) console.log(`🗑️ Deleted ${count} from ${label} before re-registration`);
          } catch (e) {
            console.warn(`⚠️ Could not delete from ${label}:`, e.message);
          }
        };
        await safeDestroy('../models/UserPreferences.js', { userId }, 'UserPreferences');
        await safeDestroy('../models/GdprConsent.js', { userId }, 'GdprConsent');
        await safeDestroy('../models/Profile.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'Profiles');
        await safeDestroy('../models/Resume.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'Resumes');
        await safeDestroy('../models/ResumeVersion.js', { userId }, 'ResumeVersions');
        await safeDestroy('../models/Notification.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'Notifications');
        await safeDestroy('../models/JobAlert.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'JobAlerts');
        await safeDestroy('../models/Analytics.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'Analytics');
        await safeDestroy('../models/HeadlineAnalytics.js', { userId }, 'HeadlineAnalytics');
        await safeDestroy('../models/SearchAnalytics.js', { userId }, 'SearchAnalytics');
        await safeDestroy('../models/SkillAssessment.js', { userId }, 'SkillAssessments');
        await safeDestroy('../models/Application.js', { [Op.or]: [{ candidateEmail: userEmail }, { userId }] }, 'Applications');
        await safeDestroy('../models/Interview.js', { [Op.or]: [{ candidateEmail: userEmail }, { employerEmail: userEmail }, { userId }] }, 'Interviews');
        await safeDestroy('../models/Message.js', { [Op.or]: [{ senderId: userId }, { receiverId: userId }] }, 'Messages');
        await safeDestroy('../models/SavedCandidate.js', { [Op.or]: [{ employerId: userId }, { employerEmail: userEmail }, { candidateId: userId }] }, 'SavedCandidates');
        await safeDestroy('../models/SavedRecommendedJob.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'SavedRecommendedJobs');
        await safeDestroy('../models/CareerRoadmap.js', { userId }, 'CareerRoadmaps');
        await safeDestroy('../models/PasswordReset.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'PasswordResets');
        await safeDestroy('../models/Review.js', { [Op.or]: [{ userId }, { reviewerEmail: userEmail }] }, 'Reviews');
        await safeDestroy('../models/TeamMember.js', { [Op.or]: [{ employerId: userEmail }, { memberEmail: userEmail }] }, 'TeamMembers');

        // ── Employer-owned business data ────────────────────────────────
        // Find all jobs posted by this user's company so we can clean child
        // rows first (applications, saved alerts, interviews) before deleting jobs.
        let ownedJobIds = [];
        try {
          const Job = (await import('../models/Job.js')).default;
          const jobs = await Job.findAll({
            where: {
              [Op.or]: [
                { employerEmail: userEmail },
                { postedBy: userEmail },
                { postedByEmail: userEmail }
              ]
            },
            attributes: ['id']
          });
          ownedJobIds = jobs.map(j => j.id);
          if (ownedJobIds.length > 0) console.log(`🗑️ Re-registration found ${ownedJobIds.length} owned jobs`);
        } catch (e) {
          console.warn('⚠️ Could not look up owned jobs:', e.message);
        }

        if (ownedJobIds.length > 0) {
          // Child rows that reference jobs — delete BEFORE jobs
          await safeDestroy('../models/Application.js', { jobId: { [Op.in]: ownedJobIds } }, 'Applications (for owned jobs)');
          await safeDestroy('../models/Interview.js', { jobId: { [Op.in]: ownedJobIds } }, 'Interviews (for owned jobs)');
          await safeDestroy('../models/JobAlertNotification.js', { jobId: { [Op.in]: ownedJobIds } }, 'JobAlertNotifications');
          await safeDestroy('../models/SavedRecommendedJob.js', { jobId: { [Op.in]: ownedJobIds } }, 'SavedRecommendedJobs');
          await safeDestroy('../models/Job.js', { id: { [Op.in]: ownedJobIds } }, 'Jobs');
        }

        // Company record created by this user (e.g. "Trinity Technology Solutions")
        const companyName = existingUser.companyName || existingUser.company || null;
        if (companyName) {
          await safeDestroy('../models/Company.js', { [Op.or]: [{ createdBy: userEmail }, { name: companyName }] }, 'Company');
        }

        await User.destroy({ where: { id: userId } });
        console.log('✅ Deleted previous account for re-registration:', email);
      } else {
        console.log('❌ User already exists:', email);
        return res.status(400).json({ error: 'User already exists with this email' });
      }
    }

    const hashedPassword = await bcrypt.hash(password, 8);

    // ── Invite-only check for employers ──────────────────────────────
    if ((userType || 'candidate') === 'employer') {
      const emailDomain = email.split('@')[1]?.toLowerCase();
      const genericDomains = ['gmail.com','yahoo.com','outlook.com','hotmail.com','icloud.com','live.com'];

      if (emailDomain && !genericDomains.includes(emailDomain)) {
        // Check if invited first — invited members bypass this check
        const hasInvite = await TeamMember.findOne({
          where: { memberEmail: email.toLowerCase() }
        });

        if (!hasInvite) {
          // Check if any active employer already registered with this exact domain
          const allEmployers = await User.findAll({
            where: { role: 'employer', isActive: true },
            attributes: ['email', 'companyName', 'company']
          });
          const existingCompany = allEmployers.find(u => 
            u.email.split('@')[1]?.toLowerCase() === emailDomain
          );

          if (existingCompany) {
            const cName = existingCompany.companyName || existingCompany.company || emailDomain;
            return res.status(409).json({
              error: 'COMPANY_ALREADY_EXISTS',
              companyName: cName,
              message: `${cName} already has an account on ZyncJobs. Ask your company admin to invite you from their Team Management page.`
            });
          }
        }
      }
    }
    // ─────────────────────────────────────────────────────────────────

    // Enhanced domain verification for employers
    let verificationStatus = 'verified'; // candidates are auto-verified
    let verificationNote = '';
    let domainVerificationMethod = null;
    let companyDomain = null;
    let finalCompanyProfile = null;
    
    if ((userType || 'candidate') === 'employer') {
      companyDomain = email.split('@')[1]?.toLowerCase();
      
      // Check if this is the first employer from this domain
      const existingEmployerFromDomain = await User.findOne({
        where: {
          role: 'employer',
          email: { [Op.iLike]: `%@${companyDomain}` },
          isActive: true
        }
      });
      
      // ALL employers require admin verification (no auto-approval)
      verificationStatus = 'pending';
      
      if (!existingEmployerFromDomain) {
        verificationNote = 'First employer from domain - requires admin verification';
        domainVerificationMethod = 'admin_review_required';
        console.log(`🔒 First employer from ${companyDomain} - admin verification required`);
      } else {
        verificationNote = 'Additional employer from domain - requires admin verification';
        domainVerificationMethod = 'admin_review_required';
        console.log(`🔒 Additional employer from ${companyDomain} - admin verification required`);
      }
      
      if (domainVerification) {
        // Use frontend verification results if provided
        finalCompanyProfile = domainVerification.companyProfile || companyProfile;
      }
      
      console.log(`🔍 Employer verification for ${email}: ${verificationStatus} via ${domainVerificationMethod}`);
      console.log(`🔍 Verification note: ${verificationNote}`);
      
      // If frontend sent pending_admin (GST verified), honour it
      if (requestedStatus === 'pending_admin' && gstVerification?.verified) {
        verificationStatus = 'pending_admin';
        verificationNote = 'GST verified — awaiting admin approval';
      }
    }
    
    // Check if this email was invited as a team member
    const teamInvite = await TeamMember.findOne({
      where: { memberEmail: email.toLowerCase(), status: 'pending' }
    });

    // If invited, fetch the owner's account to inherit company data
    let ownerUser = null;
    if (teamInvite) {
      ownerUser = await User.findOne({
        where: { email: { [Op.iLike]: teamInvite.employerId } }
      });
    }

    const finalRole = teamInvite ? 'employer' : (userType || 'candidate');
    const finalCompany = ownerUser?.company || ownerUser?.companyName || companyField;
    const finalCompanyName = ownerUser?.companyName || ownerUser?.company || companyName || companyField;
    const finalCompanyLogo = ownerUser?.companyLogo || companyLogo || '';
    const finalCompanyWebsite = ownerUser?.companyWebsite || companyWebsite || '';
    const finalEmployerId = ownerUser?.employerId || employerId || null;
    const finalVerificationStatus = teamInvite ? 'verified' : verificationStatus;

    const user = await User.create({
      name: userName,
      email: email.toLowerCase(),
      password: hashedPassword,
      role: finalRole,
      employerId: finalEmployerId,
      phone: phone || '',
      company: finalCompany,
      companyName: finalCompanyName,
      companyLogo: finalCompanyLogo,
      companyWebsite: finalCompanyWebsite,
      location: location || '',
      verificationStatus: finalVerificationStatus,
      verificationNote: teamInvite ? 'Team member - auto verified' : verificationNote,
      ...(finalCompanyProfile && { companyProfile: finalCompanyProfile }),
      ...(domainVerificationMethod && { domainVerificationMethod }),
      ...(gstNumber && { gstNumber }),
      ...(gstVerification && { gstVerification }),
      verificationRequestedAt: new Date(),
      lastPasswordChange: new Date(),
      passwordExpiryDays: ['admin', 'super_admin'].includes(finalRole) ? 90 : 0,
      mustChangePassword: false,
      passwordHistory: []
    });

    // Activate the team invite
    if (teamInvite) {
      await teamInvite.update({ status: 'active' });
      console.log(`✅ Team member activated: ${email} under ${teamInvite.employerId}`);
    }
    
    // 🔥 FIX: Auto-create Company record for employers
    if (finalRole === 'employer' && finalCompanyName) {
      try {
        const Company = (await import('../models/Company.js')).default;
        
        // Check if company already exists
        const existingCompany = await Company.findOne({
          where: { name: { [Op.iLike]: finalCompanyName } }
        });
        
        if (!existingCompany) {
          // Create new company record
          const companyData = {
            name: finalCompanyName,
            domain: email.split('@')[1],
            createdBy: email.toLowerCase(),
            verified: finalVerificationStatus === 'verified',
            verificationStatus: finalVerificationStatus || 'pending',
            followers: [],
            logo: finalCompanyLogo || '',
            website: finalCompanyWebsite || '',
            companyWebsite: finalCompanyWebsite || '',
            companyType: 'Private'
          };
          
          // Add enhanced company data if available
          if (finalCompanyProfile) {
            Object.assign(companyData, {
              industry: finalCompanyProfile.industry,
              description: finalCompanyProfile.description,
              size: finalCompanyProfile.companySize,
              companySize: finalCompanyProfile.companySize,
              location: finalCompanyProfile.headquarters,
              headquarters: finalCompanyProfile.headquarters,
              tagline: finalCompanyProfile.tagline,
              foundedYear: finalCompanyProfile.foundedYear,
              benefits: finalCompanyProfile.benefits || [],
              socialLinks: finalCompanyProfile.socialLinks || {},
              additionalLocations: finalCompanyProfile.locations || [],
              gstNumber: finalCompanyProfile.gstNumber,
              cinNumber: finalCompanyProfile.cinNumber,
              companyEmail: finalCompanyProfile.companyEmail,
              phoneNumber: finalCompanyProfile.phoneNumber,
              companyPhotos: finalCompanyProfile.companyPhotos || []
            });
          }
          
          const newCompany = await Company.create(companyData);
          console.log(`✅ Company record created: ${finalCompanyName} (ID: ${newCompany.id})`);
        } else {
          console.log(`ℹ️ Company already exists: ${finalCompanyName}`);
        }
      } catch (companyError) {
        console.error('❌ Failed to create company record:', companyError.message);
        // Don't fail user registration if company creation fails
      }
    }
    
    console.log('✅ User created successfully:', email, 'Status:', verificationStatus);

    // Send welcome email asynchronously (don't wait for it)
    setImmediate(async () => {
      try {
        console.log('🚀 Sending welcome email in background...');
        await sendWelcomeEmail(
          email, 
          userName, 
          userType || 'candidate',
          {
            verificationStatus,
            verificationMethod: domainVerificationMethod,
            companyName: companyField,
            companyDomain
          }
        );
        console.log('📧 Welcome email sent successfully');
      } catch (emailError) {
        console.error('❌ Welcome email failed:', emailError.message);
      }
    });

    // Generate tokens
    const accessToken = generateAccessToken(user.id);
    const refreshToken = generateRefreshToken(user.id);
    await createRefreshSession(user.id, refreshToken, req);

    const userResponse = {
      id: user.id,
      name: user.name,
      email: user.email,
      userType: user.role,
      employerId: user.employerId,
      phone: user.phone,
      company: user.companyName || user.company,
      companyName: user.companyName || user.company,
      companyLogo: user.companyLogo,
      companyWebsite: user.companyWebsite,
      location: user.location,
      verificationStatus: user.verificationStatus,
      companyProfile: user.companyProfile,
      teamRole: teamInvite?.role || null,
      plan: user.plan || 'free'
    };

    const message = finalVerificationStatus === 'verified'
      ? 'Account created and verified! You can now sign in.'
      : 'Account created! Your account is pending verification. You will be notified once approved.';

    res.status(201).json({ 
      message,
      user: userResponse,
      verificationStatus: user.verificationStatus,
      accessToken,
      refreshToken
    });
  } catch (error) {
    console.error('❌ Registration error:', error);
    if (error.code === 11000) {
      // Duplicate key error
      return res.status(400).json({ error: 'User already exists with this email' });
    }
    res.status(400).json({ error: error.message });
  }
});

// POST /api/users/login - Login user
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    
    console.log('🔐 Login attempt for:', email);
    console.log('🔐 Password provided:', password ? 'Yes' : 'No');
    console.log('🔐 Request body:', { email, password: password ? '***' : 'MISSING' });

    // Basic validation
    if (!email || !password) {
      console.log('❌ Missing email or password');
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await User.findOne({ 
      where: { email: { [Op.iLike]: email.trim() } }
    });
    
    const isAdminPortal = req.body.portal === 'admin';
    const adminRoles = ['admin', 'super_admin', 'manager', 'recruiter'];
    const canUseAdminPortal = account => account && (
      adminRoles.includes(account.role)
      || account.extraRoles?.includes('recruiter')
      || account.permissions?.includes('recruiter_portal_access')
    );
    const adminAccountNotFound = { error: 'Admin or recruiter account not found.' };
    if (isAdminPortal && !canUseAdminPortal(user)) {
      return res.status(404).json(adminAccountNotFound);
    }

    // Check if user exists
    if (!user) {
      console.log('❌ User not found:', email);
      return res.status(404).json({ 
        error: 'Account not found. Please register first.',
        needsRegistration: true 
      });
    }
    
    console.log('✅ User found:', user.email);
    console.log('🔐 Stored password hash exists:', user.password ? 'Yes' : 'No');
    console.log('🔐 User active:', user.isActive);
    console.log('🔐 User status:', user.status);
    
    // Block admin/recruiter users from logging in via candidate portal
    if (['admin', 'super_admin', 'recruiter', 'manager'].includes(user.role)) {
      const requestedPortal = req.body.portal;
      if (!requestedPortal || requestedPortal === 'candidate') {
        return res.status(403).json({
          error: 'This account is an admin/recruiter account. Please login at the Admin Portal.',
          redirectTo: '/admin/login',
          isAdminAccount: true
        });
      }
    }

    // Check if account is active
    if (!user.isActive) {
      return res.status(403).json({ error: 'This account has been deleted. Please register again.' });
    }

    // Check if account status is deleted or suspended
    if (user.status === 'deleted') {
      return res.status(403).json({ error: 'This account has been permanently deleted. You cannot log in.' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({ error: 'This account has been suspended. Please contact support.' });
    }

    // Block rejected employers
    if (user.role === 'employer' && user.verificationStatus === 'rejected') {
      return res.status(403).json({ error: 'Your employer account has been rejected. Please contact support.' });
    }

    // Block pending employers - ALL employers need admin verification or OTP
    if (user.role === 'employer' && user.verificationStatus === 'pending') {
      const userDomain = user.email.split('@')[1]?.toLowerCase();
      
      // Check if user is a team member — team members are auto-verified on login
      const teamMember = await TeamMember.findOne({
        where: { memberEmail: { [Op.iLike]: user.email }, status: 'active' }
      });
      
      if (teamMember) {
        // Auto-verify team member and continue login
        await user.update({ verificationStatus: 'verified' });
        console.log(`✅ Auto-verified team member on login: ${user.email}`);
        // Fall through to normal login
      } else {
        // Regular employer - requires admin verification (no auto-approval)
        return res.status(403).json({ 
          error: 'Your account is pending admin verification. As an employer, admin approval is required for security. You will be notified once approved.',
          verificationStatus: 'pending',
          requiresAdminApproval: true,
          domain: userDomain
        });
      }
    }

    // Email verification check
    if (emailVerificationGuard(user, res)) return;
    
    const attemptLimit = parseInt(process.env.LOGIN_ATTEMPT_LIMIT, 10) || 5;
    const lockoutMinutes = parseInt(process.env.LOCKOUT_DURATION_MINUTES, 10) || 15;
    const passwordCheck = await User.sequelize.transaction(async transaction => {
      await user.reload({ transaction, lock: transaction.LOCK.UPDATE });
      if (isAdminPortal && !canUseAdminPortal(user)) {
        return { status: 404, body: adminAccountNotFound };
      }
      if (!user.password) {
        return { status: 400, body: { error: 'Account has no password. Please reset your password.' } };
      }

      const lockoutResponse = (lockedUntil, newlyLocked = false) => ({
        status: 423,
        newlyLocked,
        body: {
          error: 'Too many failed sign-in attempts. Wait for the lockout to end or reset your password.',
          locked: true,
          lockedUntil,
          lockoutMinutes,
          remainingSeconds: Math.max(0, Math.ceil((lockedUntil.getTime() - Date.now()) / 1000)),
          remainingAttempts: 0,
        },
      });
      const lockedUntil = user.accountLockedUntil ? new Date(user.accountLockedUntil) : null;
      if (lockedUntil && lockedUntil.getTime() > Date.now()) return lockoutResponse(lockedUntil);

      const isPasswordValid = await bcrypt.compare(password.trim(), user.password)
        || (password !== password.trim() && await bcrypt.compare(password, user.password));
      if (isPasswordValid) {
        await user.update({
          failedLoginAttempts: 0,
          accountLockedUntil: null,
          lastSuccessfulLogin: new Date(),
        }, { transaction });
        return null;
      }

      const attempts = (lockedUntil ? 0 : user.failedLoginAttempts || 0) + 1;
      const now = new Date();
      const nextLockout = attempts >= attemptLimit
        ? new Date(now.getTime() + lockoutMinutes * 60_000)
        : null;
      await user.update({
        failedLoginAttempts: attempts,
        lastFailedLogin: now,
        accountLockedUntil: nextLockout,
      }, { transaction });
      if (nextLockout) return lockoutResponse(nextLockout, true);

      const attemptsRemaining = attemptLimit - attempts;
      return {
        status: 401,
        body: {
          error: `Invalid password. ${attemptsRemaining} attempt(s) remaining before account lockout.`,
          suggestReset: attempts >= 3,
          attemptsRemaining,
        },
      };
    });
    if (passwordCheck) {
      if (passwordCheck.newlyLocked) {
        logAdminAction(req, 'account_locked', user.email, `Locked after ${attemptLimit} failed attempts`).catch(() => {});
      }
      return res.status(passwordCheck.status).json(passwordCheck.body);
    }

    // ── Password expiry check ─────────────────────────────────────────────────
    const isAdmin = ['admin', 'super_admin'].includes(user.role);
    const expiryDays = user.passwordExpiryDays || 0;
    const daysSinceChange = user.lastPasswordChange
      ? Math.floor((Date.now() - new Date(user.lastPasswordChange)) / 86400000)
      : 0;
    const passwordExpired = (expiryDays > 0 && daysSinceChange >= expiryDays) || user.mustChangePassword;

    if (passwordExpired) {
      const tempToken = jwt.sign(
        { userId: user.id, tempAccess: true },
        process.env.JWT_SECRET,
        { expiresIn: '10m' }
      );
      return res.json({
        passwordExpired: true,
        daysSinceChange,
        tempToken,
        user: { id: user.id, email: user.email, name: user.name, userType: user.role }
      });
    }

    // Warning: expires within 7 days
    const passwordExpiresIn = (expiryDays > 0 && daysSinceChange >= expiryDays - 7)
      ? expiryDays - daysSinceChange : null;
    // ─────────────────────────────────────────────────────────────────────────

    // Candidate profile data belongs to the candidate portal.
    let profileData = {};
    try {
      const usesCandidateProfile = user.role === 'candidate' &&
        req.body.portal !== 'employer' && req.body.portal !== 'admin';
      if (usesCandidateProfile) {
        const Profile = (await import('../models/Profile.js')).default;
        const { Op } = await import('sequelize');
        const profile = await Profile.findOne({ 
          where: {
            [Op.or]: [
              { userId: user.id },
              { email: user.email }
            ]
          }
        });
        if (profile) {
          const p = profile.toJSON();
          // Parse TEXT fields that store JSON
          const jsonTextFields = [
            'employment','projects','internships','languages','awards',
            'clubsCommittees','competitiveExams','academicAchievements',
            'careerPreferences','educationCollege','educationClass12','educationClass10'
          ];
          jsonTextFields.forEach(f => {
            if (p[f] && typeof p[f] === 'string') {
              try { p[f] = JSON.parse(p[f]); } catch { /* leave as-is */ }
            }
          });
          profileData = {
            profilePhoto: p.profilePhoto,
            profileFrame: p.profileFrame,
            coverPhoto: p.coverPhoto,
            skills: p.skills,
            title: p.title,
            jobTitle: p.jobTitle,
            location: p.location,
            phone: p.phone,
            name: p.name,
            profileSummary: p.profileSummary,
            employment: p.employment,
            projects: p.projects,
            internships: p.internships,
            languages: p.languages,
            awards: p.awards,
            clubsCommittees: p.clubsCommittees,
            competitiveExams: p.competitiveExams,
            academicAchievements: p.academicAchievements,
            careerPreferences: p.careerPreferences,
            educationCollege: p.educationCollege,
            educationClass12: p.educationClass12,
            educationClass10: p.educationClass10,
            resume: p.resume,
            resumeUrl: p.resumeUrl,
            gender: p.gender,
            birthday: p.birthday,
            openToWork: p.openToWork,
            visibilityStatus: p.visibilityStatus,
            profileVisibility: p.profileVisibility,
            certifications: p.certifications,
          };
          // Remove undefined/null keys so they don't overwrite good user data
          Object.keys(profileData).forEach(k => {
            if (profileData[k] === null || profileData[k] === undefined) delete profileData[k];
          });
        }
      }
    } catch (err) {
      console.log('Profile load error:', err.message);
    }

    const accessToken = generateAccessToken(user.id);
    const refreshToken = generateRefreshToken(user.id);
    await createRefreshSession(user.id, refreshToken, req);

    // Check if this user is a team member — get their role + owner's company
    // Check both active AND pending status (user may have been invited but logged in directly)
    let teamMemberData = null;
    try {
      const tm = await TeamMember.findOne({
        where: { memberEmail: { [Op.iLike]: user.email } }
      });
      if (tm) {
        // Auto-activate if they're logging in directly
        if (tm.status === 'pending') {
          await tm.update({ status: 'active', inviteToken: null });
        }
        const owner = await User.findOne({
          where: { email: { [Op.iLike]: tm.employerId } },
          attributes: ['id', 'employerId', 'company', 'companyName', 'companyLogo', 'companyWebsite']
        });
        teamMemberData = {
          teamRole: tm.role,
          ownerEmail: tm.employerId,           // owner's email — used to query team/jobs/apps
          employerId: owner?.employerId || tm.employerId,
          employerOwnerId: tm.employerId,
          company: owner?.companyName || owner?.company || user.company,
          companyName: owner?.companyName || owner?.company || user.companyName,
          companyLogo: owner?.companyLogo || user.companyLogo,
          companyWebsite: owner?.companyWebsite || user.companyWebsite,
          permissions: getTeamMemberPermissions(tm.role)
        };
        
        // Update user verification status if they're a team member
        if (user.verificationStatus === 'pending') {
          await user.update({ verificationStatus: 'verified' });
          console.log(`✅ Auto-verified team member: ${user.email}`);
        }
      }
    } catch (e) {
      console.warn('Team member check failed:', e.message);
    }

    // If portal field is sent (employer portal vs admin portal), respect it
    // This prevents a super_admin who also registered as employer from being
    // forced into admin dashboard when logging in via employer portal
    const requestedPortal = req.body.portal; // 'employer' | 'admin' | undefined
    let effectiveRole = user.role;
    if (requestedPortal === 'employer' && ['employer', 'super_admin', 'admin', 'manager'].includes(user.role)) {
      // Check user actually has employer data (company etc.)
      if (user.companyName || user.company || user.employerId) {
        effectiveRole = 'employer';
      }
    }

    const resolvedCompany = teamMemberData?.companyName || user.companyName || user.company || '';
    const resolvedName = effectiveRole === 'candidate' ? (profileData.name || user.name) : user.name;
    const userResponse = {
      id: user.id,
      email: user.email,
      userType: effectiveRole,
      phone: profileData.phone || user.phone,
      company: resolvedCompany,
      companyName: resolvedCompany,
      companyLogo: teamMemberData?.companyLogo || user.companyLogo,
      companyWebsite: teamMemberData?.companyWebsite || user.companyWebsite,
      employerId: teamMemberData?.employerId || user.employerId,
      employerOwnerId: teamMemberData?.employerOwnerId || user.employerOwnerId || null,
      location: profileData.location || user.location,
      verificationStatus: user.verificationStatus || 'verified',
      status: user.status || 'active',
      profilePhoto: profileData.profilePhoto || user.profilePicture,
      teamRole: teamMemberData?.teamRole || null,
      ownerEmail: teamMemberData?.ownerEmail || null,
      isFirstLogin: user.isFirstLogin || false,
      permissions: Array.isArray(user.permissions) ? user.permissions : [],
      teamPermissions: teamMemberData?.permissions || {},
      extraRoles: Array.isArray(user.extraRoles) ? user.extraRoles : [],
      plan: user.plan || 'free',
      ...(passwordExpiresIn !== null && { passwordExpiresIn, shouldChangePassword: true }),
      ...profileData,
      name: resolvedName
    };

    // Set refresh token as HTTP-only cookie
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    console.log('✅ Login successful for:', email);
    // GDPR: update activity timestamp
    updateLastActive(user.id).catch(() => {});
    // Audit log for admin logins
    if (['admin', 'super_admin'].includes(user.role)) {
      req.user = user;
      logAdminAction(req, 'login', user.email, 'Admin login').catch(() => {});
    }
    res.json({ 
      message: 'Login successful',
      passwordExpired: false,
      user: userResponse,
      accessToken,
      refreshToken
    });
  } catch (error) {
    console.error('❌ Login error:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/users/refresh - Refresh access token with rotation
router.post('/refresh', async (req, res) => {
  try {
    // Prefer the token explicitly supplied by this client session. The cookie
    // is shared across tabs, while the body token is tied to this tab's login;
    // choosing a stale cookie here can silently switch employer sessions to a
    // different account (for example, a candidate logged in in another tab).
    const oldRefreshToken = req.body.refreshToken || req.cookies.refreshToken;

    if (!oldRefreshToken) {
      return res.status(401).json({ error: 'Refresh token required' });
    }

    const decoded = verifyRefreshToken(oldRefreshToken);
    const user = await User.findByPk(decoded.userId);

    if (!user || !user.isActive) {
      return res.status(403).json({ error: 'Invalid refresh token' });
    }

    // Server-side session check — rejects revoked/expired sessions
    const session = await ensureRefreshSession(oldRefreshToken, decoded.userId, req);
    if (!session) {
      return res.status(401).json({ error: 'Refresh token revoked or expired. Please login again', code: 'REFRESH_TOKEN_REVOKED' });
    }

    // Generate new tokens
    const newAccessToken = generateAccessToken(user.id);
    const newRefreshToken = generateRefreshToken(user.id);

    // Rotate: invalidate the old token server-side (grace window), register the new one
    await rotateRefreshSession(oldRefreshToken, newRefreshToken, user.id, req);

    // Set new refresh token cookie
    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.json({ accessToken: newAccessToken, refreshToken: newRefreshToken });
  } catch (error) {
    res.status(403).json({ error: 'Invalid or expired refresh token' });
  }
});

// POST /api/users/logout - Logout user and invalidate all tokens
router.post('/logout', async (req, res) => {
  try {
    const refreshToken = req.cookies.refreshToken || req.body.refreshToken;
    const { logoutAll } = req.body; // Option to logout from all devices

    if (refreshToken) {
      try {
        const decoded = verifyRefreshToken(refreshToken);
        const user = await User.findByPk(decoded.userId);

        if (user) {
          if (logoutAll) {
            await revokeAllSessionsForUser(user.id);
          } else {
            await revokeRefreshSession(refreshToken);
          }
        }
      } catch (e) {
        // Ignore invalid/expired refresh tokens — still clear the cookie
      }
    }

    // Clear refresh token cookie
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict'
    });

    res.json({ message: 'Logout successful' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/stats/counts - Get user counts by role
router.get('/stats/counts', async (req, res) => {
  try {
    const candidates = await User.count({ where: { role: 'candidate', isActive: true } });
    const employers = await User.count({ where: { role: 'employer', isActive: true } });
    res.json({ candidates, employers, total: candidates + employers });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/pending-employers - Admin: list pending employers
router.get('/pending-employers', authenticateToken, async (req, res) => {
  try {
    const users = await User.findAll({
      where: { role: 'employer', verificationStatus: 'pending' },
      attributes: { exclude: ['password'] }
    });
    res.json(users);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/sessions - Get active sessions (optional security feature)
router.get('/sessions', async (req, res) => {
  try {
    const refreshToken = req.cookies.refreshToken;

    if (!refreshToken) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const decoded = verifyRefreshToken(refreshToken);
    const user = await User.findByPk(decoded.userId);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const sessions = await RefreshSession.findAll({
      where: { userId: user.id, revokedAt: null },
      order: [['createdAt', 'DESC']],
      limit: 50
    });

    res.json({
      sessions: sessions.map(s => ({
        id: s.id,
        ip: s.ip,
        userAgent: s.userAgent,
        createdAt: s.createdAt,
        lastUsedAt: s.lastUsedAt,
        expiresAt: s.expiresAt
      }))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/users/sessions/:id - Revoke a specific session (logout from one device)
router.delete('/sessions/:id', async (req, res) => {
  try {
    const refreshToken = req.cookies.refreshToken;
    if (!refreshToken) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const decoded = verifyRefreshToken(refreshToken);
    const session = await RefreshSession.findByPk(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (String(session.userId) !== String(decoded.userId)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await session.update({ revokedAt: new Date() });
    res.json({ message: 'Session revoked' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/by-email/:email - Get user by email (for messaging UUID resolution)
router.get('/by-email/:email', async (req, res) => {
  try {
    const email = decodeURIComponent(req.params.email).trim();
    const user = await User.findOne({
      where: { email: { [Op.iLike]: email } },
      attributes: { exclude: ['password'] }
    });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/login - Redirect to proper endpoint
router.get('/login', (req, res) => {
  res.status(405).json({ error: 'Use POST method for login', endpoint: 'POST /api/users/login' });
});

// GET /api/users/register - Redirect to proper endpoint  
router.get('/register', (req, res) => {
  res.status(405).json({ error: 'Use POST method for registration', endpoint: 'POST /api/users/register' });
});

// GET /api/users/check-domain?domain=tcs.com - Check if domain already has an employer
router.get('/check-domain', async (req, res) => {
  try {
    const { domain } = req.query;
    if (!domain) return res.status(400).json({ error: 'domain required' });

    const allEmployers = await User.findAll({
      where: { role: 'employer', isActive: true },
      attributes: ['email', 'companyName', 'company']
    });
    const existing = allEmployers.find(u =>
      u.email.split('@')[1]?.toLowerCase() === domain.toLowerCase()
    );
    if (existing) {
      return res.json({
        exists: true,
        email: existing.email,
        companyName: existing.companyName || existing.company || domain
      });
    }
    res.json({ exists: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/company-verified?domain=trinitetech.com - Check if domain has verified employer
router.get('/company-verified', async (req, res) => {
  try {
    const { domain } = req.query;
    if (!domain) return res.status(400).json({ error: 'domain required' });

    const verifiedEmployer = await User.findOne({
      where: {
        role: 'employer',
        verificationStatus: 'verified',
        isActive: true,
        email: { [Op.iLike]: `%@${domain.toLowerCase()}` }
      }
    });

    res.json({ verified: !!verifiedEmployer });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/users/:id/verify-company - Auto-approve user based on domain verification
// REQUIRES authenticateToken + admin role
router.put('/:id/verify-company', authenticateToken, async (req, res) => {
  try {
    // Only admins can approve accounts
    if (!['admin', 'super_admin'].includes(req.user?.role)) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const { verificationStatus, autoApproved } = req.body;

    if (verificationStatus !== 'verified') {
      return res.status(400).json({ error: 'Only verified status allowed' });
    }

    const user = await User.findByPk(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    await user.update({
      verificationStatus: 'verified',
      verificationNote: autoApproved ? 'Auto-approved - verified company domain' : 'Manually verified'
    });

    res.json({ 
      success: true, 
      message: 'Company verified successfully',
      verificationStatus: 'verified'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/users/:id/change-password - Change user password
router.put('/:id/change-password', async (req, res) => {
  try {
    const { newPassword } = req.body;
    
    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const user = await User.findByPk(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const hashedPassword = await bcrypt.hash(newPassword, 8);
    await user.update({ password: hashedPassword });

    res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/check/:email - Check if user exists
router.get('/check/:email', async (req, res) => {
  try {
    const { email } = req.params;
    const user = await User.findOne({ 
      where: { email: { [Op.iLike]: email } }
    });
    
    if (user) {
      res.json({ 
        exists: true, 
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          userType: user.role,
          createdAt: user.createdAt
        }
      });
    } else {
      res.json({ exists: false, message: 'User not found in database' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/:id - Get user by ID
router.get('/:id', async (req, res) => {
  try {
    const userId = req.params.id;
    
    // Log the request for debugging
    console.log('🔍 GET /api/users/:id called with:', userId);
    
    // Validate UUID format
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(userId)) {
      console.log('❌ Invalid UUID format:', userId);
      return res.status(400).json({ error: 'Invalid user ID format' });
    }
    
    const user = await User.findByPk(userId, {
      attributes: { exclude: ['password'] }
    });
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    res.json(user);
  } catch (error) {
    console.error('❌ Get user error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users - Get all users
router.get('/', async (req, res) => {
  try {
    const { status, role, skills, limit = 100, total_only } = req.query;
    const where = { isActive: true };
    if (status) where.status = status;
    if (role) where.role = role;
    // skills filter: return candidates who have ANY of the requested skills
    // Case-insensitive PARTIAL match — "React" matches "React JS", "React.js", etc.
    if (skills) {
      const skillList = skills.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (skillList.length > 0) {
        const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`).replace(/'/g, "''");
        const conds = skillList.map(s => {
          const safe = escapeLike(s);
          return `EXISTS (SELECT 1 FROM unnest("skills") sk WHERE sk ILIKE '%' || '${safe}' || '%')`;
        });
        where[Op.and] = [...(where[Op.and] || []), literal(`(${conds.join(' OR ')})`)];
      }
    }

    const total = await User.count({ where });

    // If caller only wants the count (e.g. Match Counts feature)
    if (total_only === 'true') {
      return res.json({ total });
    }

    const users = await User.findAll({
      where,
      limit: parseInt(limit),
      attributes: { exclude: ['password'] }
    });

    // Candidate search list: enrich with the uploaded photo from the Profile table.
    // This is the same source View Profile uses (Profile.profilePhoto) — the User's
    // profilePicture column may hold an OAuth avatar instead of the uploaded image.
    if (role === 'candidate' && users.length > 0) {
      try {
        const emails = users.map(u => u.email).filter(Boolean);
        const profiles = await Profile.findAll({
          where: { email: { [Op.in]: emails } },
          attributes: ['email', 'profilePhoto']
        });
        const photoMap = {};
        profiles.forEach(p => { if (p.profilePhoto) photoMap[p.email] = p.profilePhoto; });
        const enriched = users.map(u => {
          const uj = u.toJSON ? u.toJSON() : u;
          return { ...uj, profilePhoto: photoMap[uj.email] || uj.profilePhoto || uj.profilePicture || null };
        });
        return res.json({ total, users: enriched });
      } catch (err) {
        console.warn('Profile photo enrichment skipped:', err.message);
      }
    }

    res.json({ total, users });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/users/:id/verify - Admin: approve or reject employer
router.put('/:id/verify', authenticateToken, async (req, res) => {
  try {
    const { status, note } = req.body;
    if (!['verified', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Use verified, rejected, or pending.' });
    }
    const user = await User.findByPk(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    await user.update({ verificationStatus: status, verificationNote: note || '' });

    res.json({ message: `Employer ${status}`, verificationStatus: status });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/users/:id/password - Update user password (with expiry tracking)
router.put('/:id/password', async (req, res) => {
  try {
    const identifier = decodeURIComponent(req.params.id || '').trim();
    const { currentPassword, newPassword } = req.body;

    console.log('🔐 Password update request for:', identifier);

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    let user;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (identifier.includes('@')) {
      user = await User.findOne({ where: { email: { [Op.iLike]: identifier } } });
    } else if (uuidRegex.test(identifier)) {
      user = await User.findByPk(identifier);
    } else {
      return res.status(400).json({ error: 'Invalid user identifier' });
    }

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    // Check password history (last 3)
    const history = Array.isArray(user.passwordHistory) ? user.passwordHistory : [];
    for (const old of history.slice(-3)) {
      if (await bcrypt.compare(newPassword, old.hash)) {
        return res.status(400).json({ error: 'Cannot reuse any of your last 3 passwords' });
      }
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const newHistory = [...history, { hash: user.password, changedAt: new Date() }].slice(-5);

    await user.update({
      password: hashedPassword,
      lastPasswordChange: new Date(),
      mustChangePassword: false,
      passwordHistory: newHistory
    });

    console.log('✅ Password updated for:', user.email);
    res.json({ message: 'Password updated successfully', lastPasswordChange: new Date() });
  } catch (error) {
    console.error('❌ Update password error:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/users/:id/change-password - Password change for expired password (uses tempToken)
router.post('/:id/change-password', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: 'Token required' });

    const token = authHeader.replace('Bearer ', '');
    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    if (!decoded.tempAccess) return res.status(403).json({ error: 'Invalid token type' });
    if (decoded.userId !== req.params.id) return res.status(403).json({ error: 'Unauthorized' });

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'currentPassword and newPassword are required' });
    }

    const pwRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
    if (!pwRegex.test(newPassword)) {
      return res.status(400).json({ error: 'Password must be 8+ chars with uppercase, lowercase, number, and special character' });
    }

    const user = await User.findByPk(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return res.status(401).json({ error: 'Current password is incorrect' });

    // Check last 3 password history
    const history = Array.isArray(user.passwordHistory) ? user.passwordHistory : [];
    for (const old of history.slice(-3)) {
      if (await bcrypt.compare(newPassword, old.hash)) {
        return res.status(400).json({ error: 'Cannot reuse any of your last 3 passwords' });
      }
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const newHistory = [...history, { hash: user.password, changedAt: new Date() }].slice(-5);

    await user.update({
      password: hashedPassword,
      lastPasswordChange: new Date(),
      mustChangePassword: false,
      passwordHistory: newHistory
    });

    // Log the security event
    req.user = user;
    logAdminAction(req, 'password_changed', user.email, 'Password changed after expiry').catch(() => {});

    res.json({ message: 'Password changed successfully', lastPasswordChange: new Date() });
  } catch (error) {
    console.error('❌ Change password error:', error);
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/users/:id - Update user email and/or company profile
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const identifier = decodeURIComponent(req.params.id || '').trim();
    const { 
      email, 
      companyName, 
      company, 
      companyWebsite, 
      companyLogo, 
      industry, 
      companySize, 
      headquarters, 
      companyDescription,
      // Enhanced fields from EmployerCompleteProfilePage
      tagline,
      foundedYear,
      companyType,
      benefits,
      socialLinks,
      locations,
      gstNumber,
      cinNumber,
      companyEmail,
      phoneNumber,
      companyPhotos
    } = req.body;

    let user;
    if (identifier.includes('@')) {
      user = await User.findOne({ where: { email: { [Op.iLike]: identifier } } });
    } else {
      user = await User.findByPk(identifier);
    }

    if (!user) return res.status(404).json({ error: 'User not found' });
    if (req.user.id !== user.id) return res.status(403).json({ error: 'Unauthorized to update this account' });

    // Email cannot be changed directly through this endpoint:
    // candidates must use the OTP verification flow; employers' email is admin-managed
    if (email && email !== user.email && (user.role === 'candidate' || user.role === 'employer')) {
      const message = user.role === 'employer'
        ? 'Your email address cannot be changed from your account settings.'
        : 'Email changes require verification. Please use the verification code flow in your account settings.';
      return res.status(403).json({ error: message });
    }

    const updateData = {};

    // Email update
    if (email && email !== user.email) {
      const dup = await User.findOne({ where: { email: { [Op.iLike]: email }, id: { [Op.ne]: user.id } } });
      if (dup) return res.status(400).json({ error: 'Email already in use by another account' });
      updateData.email = email.toLowerCase();
    }

    // Company fields
    if (companyName !== undefined) { updateData.companyName = companyName; updateData.company = companyName; }
    if (company !== undefined)     { updateData.company = company; updateData.companyName = company; }
    if (companyWebsite !== undefined) updateData.companyWebsite = companyWebsite;
    if (companyLogo !== undefined)    updateData.companyLogo = companyLogo;

    // Store enhanced company profile data in companyProfile JSONB
    const hasEnhancedFields = [
      industry, companySize, headquarters, companyDescription,
      tagline, foundedYear, companyType, benefits, socialLinks,
      locations, gstNumber, cinNumber, companyEmail, phoneNumber, companyPhotos
    ].some(field => field !== undefined);

    if (hasEnhancedFields) {
      const prev = user.companyProfile || {};
      updateData.companyProfile = {
        ...prev,
        ...(industry !== undefined && { industry }),
        ...(companySize !== undefined && { companySize }),
        ...(headquarters !== undefined && { headquarters }),
        ...(companyDescription !== undefined && { description: companyDescription }),
        ...(tagline !== undefined && { tagline }),
        ...(foundedYear !== undefined && { foundedYear }),
        ...(companyType !== undefined && { companyType }),
        ...(benefits !== undefined && { benefits }),
        ...(socialLinks !== undefined && { socialLinks }),
        ...(locations !== undefined && { locations }),
        ...(gstNumber !== undefined && { gstNumber }),
        ...(cinNumber !== undefined && { cinNumber }),
        ...(companyEmail !== undefined && { companyEmail }),
        ...(phoneNumber !== undefined && { phoneNumber }),
        ...(companyPhotos !== undefined && { companyPhotos })
      };
    }

    if (Object.keys(updateData).length === 0) return res.json({ message: 'No changes', user: user.toJSON() });

    await user.update(updateData);
    
    // Also update/create company record if this is an employer
    if (user.role === 'employer' && (companyName || company)) {
      try {
        const Company = (await import('../models/Company.js')).default;
        const finalCompanyName = companyName || company || user.companyName || user.company;
        
        if (finalCompanyName) {
          // Find or create company record
          const [companyRecord] = await Company.findOrCreate({
            where: { name: { [Op.iLike]: finalCompanyName } },
            defaults: {
              name: finalCompanyName,
              domain: user.email.split('@')[1],
              createdBy: user.email,
              verified: false,
              verificationStatus: 'pending'
            }
          });
          
          // Update company record with enhanced data
          const companyUpdateData = {
            ...(industry && { industry }),
            ...(companySize && { size: companySize, companySize }),
            ...(headquarters && { location: headquarters, headquarters }),
            ...(companyWebsite && { website: companyWebsite, companyWebsite }),
            ...(companyDescription && { description: companyDescription }),
            ...(tagline && { tagline }),
            ...(foundedYear && { foundedYear }),
            ...(companyType && { companyType }),
            ...(benefits && { benefits }),
            ...(socialLinks && { socialLinks }),
            ...(locations && { additionalLocations: locations }),
            ...(gstNumber && { gstNumber }),
            ...(cinNumber && { cinNumber }),
            ...(companyEmail && { companyEmail }),
            ...(phoneNumber && { phoneNumber }),
            ...(companyPhotos && { companyPhotos })
          };
          
          if (Object.keys(companyUpdateData).length > 0) {
            await companyRecord.update(companyUpdateData);
          }
        }
      } catch (companyError) {
        console.warn('Company record update failed:', companyError.message);
        // Don't fail the user update if company update fails
      }
    }

    res.json({ message: 'Profile updated successfully', user: user.toJSON() });
  } catch (error) {
    console.error('❌ Update user error:', error);
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/users/cleanup/:email - Admin only
router.delete('/cleanup/:email', authenticateToken, async (req, res) => {
  try {
    const { email } = req.params;
    const deletedCount = await User.destroy({ 
      where: { email: { [Op.iLike]: email } }
    });
    
    if (deletedCount > 0) {
      res.json({ message: `User ${email} deleted successfully`, deletedCount });
    } else {
      res.json({ message: `No user found with email ${email}`, deletedCount: 0 });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/users/:id - Delete user account and ALL related data
router.delete('/:id', async (req, res) => {
  try {
    const identifier = decodeURIComponent(req.params.id || '').trim();
    
    if (!identifier) {
      return res.status(400).json({ error: 'User identifier is required' });
    }
    
    let user;
    if (identifier.includes('@')) {
      user = await User.findOne({ where: { email: { [Op.iLike]: identifier } } });
    } else {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(identifier)) {
        return res.status(400).json({ error: 'Invalid user identifier format' });
      }
      user = await User.findByPk(identifier);
    }
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userId = user.id;
    const userEmail = user.email;
    const deletedData = { userId, email: userEmail, tables: [] };

    // Helper: safely destroy from a model by condition
    const safeDestroy = async (modelPath, condition, label) => {
      try {
        const Model = (await import(modelPath)).default;
        const count = await Model.destroy({ where: condition });
        if (count > 0) deletedData.tables.push(`${label}(${count})`);
      } catch (e) {
        console.warn(`⚠️ Could not delete from ${label}:`, e.message);
      }
    };

    // Delete all related data
    await safeDestroy('../models/Application.js',  { [Op.or]: [{ candidateEmail: userEmail }, { userId }] }, 'Applications');
    await safeDestroy('../models/Job.js',           { [Op.or]: [{ postedBy: userEmail }, { employerEmail: userEmail }, { userId }] }, 'Jobs');
    await safeDestroy('../models/Profile.js',       { [Op.or]: [{ userId }, { email: userEmail }] }, 'Profile');
    await safeDestroy('../models/Resume.js',        { [Op.or]: [{ userId }, { email: userEmail }] }, 'Resume');
    await safeDestroy('../models/ResumeVersion.js', { userId }, 'ResumeVersions');
    await safeDestroy('../models/Interview.js',     { [Op.or]: [{ candidateEmail: userEmail }, { employerEmail: userEmail }, { userId }] }, 'Interviews');
    await safeDestroy('../models/Message.js',       { [Op.or]: [{ senderId: userId }, { receiverId: userId }] }, 'Messages');
    await safeDestroy('../models/Notification.js',  { [Op.or]: [{ userId }, { email: userEmail }] }, 'Notifications');
    await safeDestroy('../models/JobAlert.js',      { [Op.or]: [{ userId }, { email: userEmail }] }, 'JobAlerts');
    await safeDestroy('../models/SavedCandidate.js',{ [Op.or]: [{ employerId: userId }, { employerEmail: userEmail }, { candidateId: userId }] }, 'SavedCandidates');
    await safeDestroy('../models/Review.js',        { [Op.or]: [{ userId }, { reviewerEmail: userEmail }] }, 'Reviews');
    await safeDestroy('../models/Analytics.js',     { [Op.or]: [{ userId }, { email: userEmail }] }, 'Analytics');
    await safeDestroy('../models/TeamMember.js',    { [Op.or]: [{ employerId: userEmail }, { memberEmail: userEmail }] }, 'TeamMembers');
    await safeDestroy('../models/SkillAssessment.js', { userId }, 'SkillAssessments');
    await safeDestroy('../models/PasswordReset.js', { [Op.or]: [{ userId }, { email: userEmail }] }, 'PasswordResets');
    await safeDestroy('../models/UserPreferences.js', { userId }, 'UserPreferences');

    // Finally delete the user
    await User.destroy({ where: { id: userId } });
    
    console.log(`✅ Account fully deleted: ${userEmail}`, deletedData.tables);
    res.json({ 
      message: 'Account and all associated data deleted successfully',
      email: userEmail,
      deletedData: deletedData.tables
    });
  } catch (error) {
    console.error('❌ Delete account error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/users/team-permissions - Get current user's team permissions
router.get('/team-permissions', authenticateToken, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Check if user is a team member
    const teamMember = await TeamMember.findOne({
      where: { memberEmail: { [Op.iLike]: user.email }, status: 'active' }
    });

    if (teamMember) {
      const permissions = getTeamMemberPermissions(teamMember.role);
      res.json({
        isTeamMember: true,
        role: teamMember.role,
        permissions,
        employerId: teamMember.employerId
      });
    } else {
      // Regular employer - full permissions
      res.json({
        isTeamMember: false,
        role: 'Owner',
        permissions: getTeamMemberPermissions('Owner'),
        employerId: user.employerId
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/users/update-plan - Update user's plan
router.put('/update-plan', async (req, res) => {
  try {
    const { email, plan } = req.body;
    if (!email || !plan) {
      return res.status(400).json({ error: 'email and plan are required' });
    }
    const user = await User.findOne({ where: { email } });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    await user.update({ plan });
    res.json({ success: true, plan: user.plan });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;

