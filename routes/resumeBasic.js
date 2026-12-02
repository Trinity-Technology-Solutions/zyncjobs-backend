import express from 'express';
import multer from 'multer';
import { analyzeMistralResume } from '../utils/mistralResumeAI.js';
import pdfTextExtractor from '../services/pdfTextExtractor.js';
import { pdfOnlyMulterFilter, receivePdfUpload } from '../utils/pdfValidation.js';

const router = express.Router();
const MAX_PARSE_RESUME_BYTES = 5 * 1024 * 1024;

// Configure multer for PDF-only resume uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PARSE_RESUME_BYTES // 5MB limit
  },
  fileFilter: pdfOnlyMulterFilter
});

// POST /api/resume/analyze - Mistral AI resume analysis
router.post('/analyze', async (req, res) => {
  try {
    const { resumeText, userProfile } = req.body;
    
    if (!resumeText || resumeText.length < 50) {
      return res.status(400).json({ error: 'Resume content too short or missing' });
    }
    
    // Analyze with Mistral AI
    const analysis = await analyzeMistralResume(resumeText, userProfile || {});
    
    res.json({
      message: 'Resume analyzed successfully',
      analysis,
      status: analysis.recommendation === 'approve' ? 'approved' : 
              analysis.recommendation === 'reject' ? 'rejected' : 'pending'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/resume/parse-profile - Parse resume to profile data
router.post('/parse-profile', async (req, res) => {
  try {
    const { resumeText } = req.body;
    
    if (!resumeText || resumeText.length < 50) {
      return res.status(400).json({ 
        success: false,
        error: 'Resume content too short for parsing' 
      });
    }
    
    console.log('[RESUME_PARSE] Received resume text for parsing');
    
    const { resumeParser } = await import('../utils/resumeParserAI.js');
    const profileData = await resumeParser.parseResumeToProfile(resumeText);
    
    res.json({
      success: true,
      message: 'Resume parsed successfully',
      profileData,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[RESUME_PARSE] Error:', error);
    res.status(500).json({ 
      success: false,
      error: 'Failed to parse resume. Please try again.' 
    });
  }
});

// POST /api/resume/upload - Simple upload endpoint
router.post('/upload', async (req, res) => {
  try {
    const { fileName, fileSize } = req.body;
    if (fileName && !String(fileName).toLowerCase().endsWith('.pdf')) {
      return res.status(400).json({ error: 'Only PDF files are allowed' });
    }
    
    res.json({
      message: 'Resume uploaded successfully',
      resume: {
        id: Date.now().toString(),
        filename: fileName || 'resume.pdf',
        originalName: fileName || 'Resume.pdf',
        fileSize: fileSize || 0,
        status: 'pending',
        uploadedAt: new Date().toISOString()
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/resume/upload-and-parse - Upload PDF resume file and parse it
router.post('/upload-and-parse', receivePdfUpload(upload.single('resume'), { maxBytes: MAX_PARSE_RESUME_BYTES }), async (req, res) => {
  try {
    console.log('[RESUME_UPLOAD] Verified PDF received:', req.file.originalname, req.file.mimetype);
    
    let resumeText = '';
    
    try {
      resumeText = await pdfTextExtractor.extractTextFromBuffer(
        req.file.buffer,
        req.file.originalname
      );
    } catch (extractErr) {
      return res.status(400).json({ success: false, error: 'Could not extract text from PDF file.' });
    }
    
    if (!resumeText.trim()) {
      return res.status(400).json({ success: false, error: 'Could not extract text from PDF file.' });
    }
    
    console.log('[RESUME_UPLOAD] Extracted text length:', resumeText.length);
    
    const { resumeParser } = await import('../utils/resumeParserAI.js');
    const profileData = await resumeParser.parseResumeToProfile(resumeText);
    
    res.json({ success: true, profileData, extractedText: resumeText.substring(0, 500) + '...' });
  } catch (error) {
    console.error('[RESUME_UPLOAD] Error:', error);
    res.status(500).json({ success: false, error: error.message || 'Failed to process resume file' });
  }
});

// POST /api/resume/extract-text — Extract raw text from uploaded PDF resume file
router.post('/extract-text', receivePdfUpload(upload.single('resume'), { maxBytes: MAX_PARSE_RESUME_BYTES }), async (req, res) => {
  try {
    const text = await pdfTextExtractor.extractTextFromBuffer(req.file.buffer, req.file.originalname);
    if (!text?.trim()) return res.status(400).json({ success: false, error: 'Could not extract text from PDF file' });
    res.json({ success: true, text });
  } catch (error) {
    console.error('[EXTRACT_TEXT] Error:', error);
    res.status(500).json({ success: false, error: error.message || 'Text extraction failed' });
  }
});

// GET /api/resume/moderation - Mock moderation data
router.get('/moderation', async (req, res) => {
  try {
    res.json({
      resumes: [],
      pagination: {
        current: 1,
        total: 1,
        count: 0
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
