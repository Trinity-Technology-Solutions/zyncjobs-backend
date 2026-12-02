import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  detectBufferMimeType,
  validatePdfBuffer,
  parseBase64PdfInput,
} from '../utils/pdfValidation.js';

const require = createRequire(new URL('../package.json', import.meta.url));
const express = require('express');
const realMulter = require('multer');

function createValidPdfBuffer(text = 'John Doe Senior Engineer JavaScript React NodeJS') {
  const safeText = text.replace(/[()\\]/g, ' ');
  const streamContent = `BT /F1 12 Tf 72 720 Td (${safeText}) Tj ET`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const VALID_PDF = createValidPdfBuffer();
const DOCX_BUFFER = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml fake docx')]);
const DOC_BUFFER = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(128, 0)]);
const PNG_BUFFER = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(80, 1)]);
const JPG_BUFFER = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(80, 2)]);
const WEBP_BUFFER = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WEBP'), Buffer.alloc(80, 3)]);
const CORRUPTED_PDF = Buffer.from('%PDF-1.4\nthis is corrupted garbage without valid xref or objects\n' + 'x'.repeat(100));

function createMultipartBody(fieldName, filename, mimeType, fileBuffer) {
  const boundary = '----ZyncJobsBoundary' + Math.random().toString(16).slice(2);
  const header = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    boundary,
    body: Buffer.concat([header, fileBuffer, footer]),
  };
}

function httpRequest(server, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('pdfValidation validates genuine PDFs and rejects DOC/DOCX/images/renamed/corrupted/empty files', async () => {
  const validResult = await validatePdfBuffer(VALID_PDF, { originalName: 'resume.pdf', mimetype: 'application/pdf' });
  assert.equal(validResult.valid, true);

  // Even if client sends application/octet-stream on a real .pdf, genuine PDF content succeeds
  const octetPdf = await validatePdfBuffer(VALID_PDF, { originalName: 'resume.pdf', mimetype: 'application/octet-stream' });
  assert.equal(octetPdf.valid, true);

  // Reject DOC/DOCX/JPG/PNG/WEBP
  for (const [name, mime, buf] of [
    ['resume.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', DOCX_BUFFER],
    ['resume.doc', 'application/msword', DOC_BUFFER],
    ['photo.png', 'image/png', PNG_BUFFER],
    ['photo.jpg', 'image/jpeg', JPG_BUFFER],
    ['photo.webp', 'image/webp', WEBP_BUFFER],
  ]) {
    const res = await validatePdfBuffer(buf, { originalName: name, mimetype: mime });
    assert.equal(res.valid, false, `${name} should be rejected`);
  }

  // Reject non-PDFs renamed to .pdf even if client claims application/pdf
  for (const [label, buf] of [
    ['docx-renamed', DOCX_BUFFER],
    ['doc-renamed', DOC_BUFFER],
    ['png-renamed', PNG_BUFFER],
    ['jpg-renamed', JPG_BUFFER],
    ['webp-renamed', WEBP_BUFFER],
    ['plaintext-renamed', Buffer.from('Just plain text pretending to be a PDF resume for testing purposes.')],
  ]) {
    const res = await validatePdfBuffer(buf, { originalName: `${label}.pdf`, mimetype: 'application/pdf' });
    assert.equal(res.valid, false, `${label}.pdf must fail content check`);
  }

  // Reject corrupted & empty PDFs
  const corruptedRes = await validatePdfBuffer(CORRUPTED_PDF, { originalName: 'broken.pdf', mimetype: 'application/pdf' });
  assert.equal(corruptedRes.valid, false);

  const emptyRes = await validatePdfBuffer(Buffer.alloc(0), { originalName: 'empty.pdf', mimetype: 'application/pdf' });
  assert.equal(emptyRes.valid, false);

  // parseBase64PdfInput rejects non-PDF data URIs & renamed content
  const badDataUri = await parseBase64PdfInput(`data:image/png;base64,${PNG_BUFFER.toString('base64')}`);
  assert.equal(badDataUri.valid, false);
  const renamedBase64 = await parseBase64PdfInput(DOCX_BUFFER.toString('base64'));
  assert.equal(renamedBase64.valid, false);
  const validBase64 = await parseBase64PdfInput(VALID_PDF.toString('base64'));
  assert.equal(validBase64.valid, true);

  // Magic-byte detector identifies DOCX accurately even if filename/extension says .pdf
  assert.equal(
    detectBufferMimeType(DOCX_BUFFER, 'legacy_resume.docx'),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(detectBufferMimeType(VALID_PDF, 'no_extension_key'), 'application/pdf');
});

async function loadModuleWithMocks(filePath, dependencies) {
  const source = await readFile(filePath, 'utf8');
  const transformed = [];
  const imports = new Map();
  let body = source;

  // Replace static import statements cleanly for isolated VM route testing
  body = body.replace(/^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (_full, clause, spec) => {
    const varName = `__dep_${imports.size}`;
    imports.set(varName, { clause: clause.trim(), spec });
    if (clause.includes('* as ')) {
      const alias = clause.replace('* as ', '').trim();
      return `const ${alias} = __deps[${JSON.stringify(spec)}];`;
    }
    const parts = [];
    const defaultMatch = clause.match(/^([A-Za-z_$][\w$]*)(?:\s*,)?/);
    const braceMatch = clause.match(/\{([\s\S]*?)\}/);
    if (defaultMatch && !clause.startsWith('{')) {
      parts.push(`const ${defaultMatch[1]} = __deps[${JSON.stringify(spec)}].default ?? __deps[${JSON.stringify(spec)}];`);
    }
    if (braceMatch) {
      const mapped = braceMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((item) => item.replace(/\s+as\s+/g, ': '))
        .join(', ');
      parts.push(`const { ${mapped} } = __deps[${JSON.stringify(spec)}];`);
    }
    return parts.join('\n');
  });

  body = body.replace(/import\.meta\.url/g, JSON.stringify(pathToFileURL(filePath).href));
  body = body.replace(/\bimport\(([^)]+)\)/g, 'Promise.resolve(__deps[$1])');
  body = body.replace(/export\s+default\s+/g, 'module.exports.default = ');
  body = body.replace(/export\s+async\s+function\s+([A-Za-z_$][\w$]*)/g, 'const $1 = module.exports.$1 = async function $1');
  body = body.replace(/export\s+function\s+([A-Za-z_$][\w$]*)/g, 'const $1 = module.exports.$1 = function $1');
  body = body.replace(/export\s+const\s+([A-Za-z_$][\w$]*)\s*=/g, 'const $1 = module.exports.$1 =');

  const module = { exports: {} };
  const fnCode = `(async function(__deps, module, exports, require, process, Buffer, console, setTimeout, URL) {\n${body}\nreturn module.exports;\n})`;
  const wrapper = vm.runInThisContext(fnCode, { filename: filePath });
  const depsObj = { ...dependencies };
  const exported = await wrapper(depsObj, module, module.exports, require, process, Buffer, console, setTimeout, URL);
  return exported.default || exported;
}

test('HTTP routes: candidate PDF-only upload/parse rejection & valid flow + employer PDF streaming & authorization', async () => {
  // Mock stores
  const state = {
    s3UploadCalls: 0,
    extractorCalls: 0,
    parserCalls: 0,
    resumeCreateCalls: 0,
    userUpdateCalls: 0,
    profileUpdateCalls: 0,
    resumes: [
      {
        id: 'res-inactive-docx',
        userId: 'cand-1',
        email: 'Alice@Example.com',
        fileName: 'old_resume.docx',
        fileUrl: 'https://s3.amazonaws.com/zyncjobs.com/resumes/old.docx',
        isActive: false,
        createdAt: new Date('2026-10-01'),
        updatedAt: new Date('2026-10-01'),
        toJSON() { return { ...this }; },
      },
      {
        id: 'res-active-pdf',
        userId: 'cand-1',
        email: 'Alice@Example.com',
        fileName: 'alice_cv.pdf',
        fileUrl: 'https://s3.amazonaws.com/zyncjobs.com/resumes/alice_cv.pdf',
        isActive: true,
        createdAt: new Date('2026-11-01'),
        updatedAt: new Date('2026-11-01'),
        toJSON() { return { ...this }; },
      },
      {
        id: 'res-legacy-docx',
        userId: 'cand-legacy',
        email: 'legacy@example.com',
        fileName: 'legacy_cv.docx',
        fileUrl: 'https://s3.amazonaws.com/zyncjobs.com/resumes/legacy_cv.docx',
        isActive: true,
        createdAt: new Date('2026-09-01'),
        updatedAt: new Date('2026-09-01'),
        toJSON() { return { ...this }; },
      },
      {
        id: 'res-private-pdf',
        userId: 'cand-private',
        email: 'private@example.com',
        fileName: 'private_cv.pdf',
        fileUrl: 'https://s3.amazonaws.com/zyncjobs.com/resumes/private_cv.pdf',
        isActive: true,
        createdAt: new Date('2026-11-05'),
        updatedAt: new Date('2026-11-05'),
        toJSON() { return { ...this }; },
      },
    ],
    users: [
      { id: 'cand-1', email: 'alice@example.com', role: 'candidate', name: 'Alice', isActive: true, skills: [] },
      { id: 'cand-2', email: 'bob@example.com', role: 'candidate', name: 'Bob', isActive: true, skills: [] },
      { id: 'emp-1', email: 'hiring@acme.com', role: 'employer', name: 'Acme Hiring', isActive: true },
      { id: 'emp-other', email: 'other@othercorp.com', role: 'employer', name: 'Other Corp', isActive: true },
      { id: 'tm-1', email: 'recruiter@acme.com', role: 'recruiter', name: 'Acme Recruiter', isActive: true },
      { id: 'viewer-1', email: 'viewer@acme.com', role: 'recruiter', name: 'Acme Viewer', isActive: true },
    ],
    profiles: [
      { email: 'alice@example.com', profileVisibility: 'public' },
      { email: 'private@example.com', profileVisibility: 'private' },
    ],
    jobs: [
      { id: 'job-1', positionId: 'POS-1', employerId: 'emp-1', employerEmail: 'hiring@acme.com', postedByEmail: 'recruiter@acme.com', jobTitle: 'Backend Eng', company: 'Acme' },
    ],
    applications: [
      {
        id: 'app-alice',
        jobId: 'job-1',
        candidateId: 'cand-1',
        candidateEmail: 'alice@example.com',
        candidateName: 'Alice Candidate',
        employerEmail: 'hiring@acme.com',
        resumeUrl: 'resume_from_profile',
      },
      {
        id: 'app-legacy',
        jobId: 'job-1',
        candidateId: 'cand-legacy',
        candidateEmail: 'legacy@example.com',
        candidateName: 'Legacy Candidate',
        employerEmail: 'hiring@acme.com',
        resumeUrl: 'https://s3.amazonaws.com/zyncjobs.com/resumes/legacy_cv.docx',
      },
    ],
    teamMembers: [
      { memberEmail: 'hiring@acme.com', employerId: 'hiring@acme.com', role: 'Owner', status: 'active' },
      { memberEmail: 'recruiter@acme.com', employerId: 'hiring@acme.com', role: 'Recruiter', status: 'active' },
      { memberEmail: 'viewer@acme.com', employerId: 'hiring@acme.com', role: 'Viewer', status: 'active' },
    ],
  };

  const Op = {
    or: Symbol('or'),
    and: Symbol('and'),
    in: Symbol('in'),
    ne: Symbol('ne'),
    iLike: Symbol('iLike'),
  };

  function matchWhere(item, where = {}) {
    if (!where || typeof where !== 'object') return true;
    for (const key of Object.keys(where)) {
      const cond = where[key];
      const val = item[key];
      if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
        if (Op.iLike in cond) {
          if (String(val || '').toLowerCase() !== String(cond[Op.iLike] || '').toLowerCase()) return false;
          continue;
        }
        if (Op.ne in cond) {
          if (val === cond[Op.ne]) return false;
          continue;
        }
        if (Op.in in cond) {
          const list = cond[Op.in].map((v) => String(v).toLowerCase());
          if (!list.includes(String(val || '').toLowerCase())) return false;
          continue;
        }
      }
      if (String(val) !== String(cond)) return false;
    }
    if (Op.or in where) {
      const matched = where[Op.or].some((sub) => matchWhere(item, sub));
      if (!matched) return false;
    }
    if (Op.and in where) {
      const matched = where[Op.and].every((sub) => matchWhere(item, sub));
      if (!matched) return false;
    }
    return true;
  }

  const ResumeModel = {
    async findOne({ where, order } = {}) {
      let list = state.resumes.filter((r) => matchWhere(r, where));
      if (order?.length) list = list.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
      return list[0] || null;
    },
    async update() { return [0]; },
    async create(data) { state.resumeCreateCalls += 1; return data; },
  };
  const UserModel = {
    async findByPk(id) { return state.users.find((u) => u.id === id) || null; },
    async findOne({ where }) { return state.users.find((u) => matchWhere(u, where)) || null; },
    async update() { state.userUpdateCalls += 1; return [1]; },
  };
  const ProfileModel = {
    async findOne({ where }) {
      const found = state.profiles.find((p) => matchWhere(p, where));
      return found ? { ...found, async update(v) { state.profileUpdateCalls += 1; Object.assign(found, v); } } : null;
    },
    async create(v) { state.profileUpdateCalls += 1; return v; },
  };
  const ApplicationModel = {
    async findByPk(id) { return state.applications.find((a) => a.id === id) || null; },
    async findOne({ where }) { return state.applications.find((a) => matchWhere(a, where)) || null; },
    async findAll({ where }) { return state.applications.filter((a) => matchWhere(a, where)); },
  };
  const JobModel = {
    async findByPk(id) { return state.jobs.find((j) => j.id === id) || null; },
    async findOne({ where }) { return state.jobs.find((j) => matchWhere(j, where)) || null; },
  };
  const TeamMemberModel = {
    async findOne({ where }) { return state.teamMembers.find((t) => matchWhere(t, where)) || null; },
    async findAll({ where }) { return state.teamMembers.filter((t) => matchWhere(t, where)); },
  };

  const authenticateToken = (req, res, next) => {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'Access token required' });
    const user = state.users.find((u) => u.id === token);
    if (!user) return res.status(401).json({ error: 'Invalid user' });
    req.user = user;
    return next();
  };

  const s3ServiceMock = {
    toSafeS3Url: (u) => u,
    async uploadResumeToS3(_buf, name) {
      state.s3UploadCalls += 1;
      return `https://s3.amazonaws.com/zyncjobs.com/resumes/${name}`;
    },
    async uploadTalentResumeToS3() { return { fileUrl: 'https://s3.amazonaws.com/zyncjobs.com/talent/x.pdf', alreadyExists: false }; },
    async getResumeStreamFromS3(fileUrl) {
      // Simulate S3 storing application/octet-stream metadata (the real-world bug!)
      if (fileUrl.includes('alice_cv.pdf')) {
        return { stream: Readable.from([VALID_PDF]), contentType: 'application/octet-stream', contentLength: VALID_PDF.length };
      }
      if (fileUrl.includes('legacy_cv.docx')) {
        return { stream: Readable.from([DOCX_BUFFER]), contentType: 'application/octet-stream', contentLength: DOCX_BUFFER.length };
      }
      if (fileUrl.includes('private_cv.pdf')) {
        return { stream: Readable.from([VALID_PDF]), contentType: 'application/pdf', contentLength: VALID_PDF.length };
      }
      const err = new Error('NoSuchKey');
      err.name = 'NoSuchKey';
      err.$metadata = { httpStatusCode: 404 };
      throw err;
    },
  };

  const pdfTextExtractorMock = {
    default: {
      async extractTextFromBuffer(buf) {
        state.extractorCalls += 1;
        assert.ok(buf.subarray(0, 5).toString('latin1') === '%PDF-', 'Extractor must only receive verified PDFs');
        return 'Alice Candidate\nSenior Software Engineer\nJavaScript React Node.js SQL';
      },
    },
  };

  const resumeParserAIMock = {
    resumeParser: {
      async parseResumeToProfile() {
        state.parserCalls += 1;
        return { name: 'Alice Candidate', email: 'alice@example.com', skills: ['React', 'Node.js'] };
      },
    },
  };

  const pdfValidationMod = await import('../utils/pdfValidation.js');
  const resumeAccessMod = await loadModuleWithMocks(
    new URL('../utils/resumeAccess.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    {
      fs: { default: await import('fs') },
      path: { default: await import('path') },
      url: await import('url'),
      sequelize: { Op },
      '../models/Resume.js': { default: ResumeModel },
      '../models/User.js': { default: UserModel },
      '../models/Profile.js': { default: ProfileModel },
      '../models/Job.js': { default: JobModel },
      '../models/Application.js': { default: ApplicationModel },
      '../models/TeamMember.js': { default: TeamMemberModel },
      '../middleware/teamAuth.js': {
        async isViewOnlyUser(email) {
          return email === 'viewer@acme.com';
        },
      },
      '../services/s3Service.js': s3ServiceMock,
      './pdfValidation.js': pdfValidationMod,
    }
  );

  // Also test resumeAccess exports directly by importing helper via wrapper since loadModuleWithMocks returns named/default
  const uploadRouter = await loadModuleWithMocks(
    new URL('../routes/upload.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    {
      express: { default: express },
      multer: { default: realMulter },
      path: { default: await import('path') },
      url: await import('url'),
      fs: { default: await import('fs') },
      '../models/Resume.js': { default: ResumeModel },
      '../models/User.js': { default: UserModel },
      '../models/Profile.js': { default: ProfileModel },
      '../utils/jwt.js': { verifyToken: (t) => ({ userId: t }) },
      '../services/gdprRetentionScheduler.js': { updateLastActive: async () => {} },
      '../services/s3Service.js': s3ServiceMock,
      '../services/pdfTextExtractor.js': pdfTextExtractorMock,
      '../services/skillExtractor.js': { extractSkillsFromText: () => ['React'] },
      '../utils/pdfValidation.js': pdfValidationMod,
    }
  );

  const resumeBasicRouter = await loadModuleWithMocks(
    new URL('../routes/resumeBasic.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    {
      express: { default: express },
      multer: { default: realMulter },
      '../utils/mistralResumeAI.js': { analyzeMistralResume: async () => ({ recommendation: 'approve' }) },
      '../services/pdfTextExtractor.js': pdfTextExtractorMock,
      '../utils/pdfValidation.js': pdfValidationMod,
      '../utils/resumeParserAI.js': resumeParserAIMock,
    }
  );

  const resumeViewerRouter = await loadModuleWithMocks(
    new URL('../routes/resumeViewer.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    {
      express: { default: express },
      sequelize: { Op },
      '../models/Application.js': { default: ApplicationModel },
      '../models/Resume.js': { default: ResumeModel },
      '../models/User.js': { default: UserModel },
      '../middleware/auth.js': { authenticateToken },
      '../utils/resumeAccess.js': resumeAccessMod,
    }
  );

  const resumeRouter = await loadModuleWithMocks(
    new URL('../routes/resume.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    {
      express: { default: express },
      path: { default: await import('path') },
      'express-validator': require('express-validator'),
      multer: { default: realMulter },
      sequelize: { Op },
      '../middleware/auth.js': { authenticateToken },
      '../services/pdfService.js': { default: {} },
      '../services/aiService.js': { default: {} },
      '../services/resumeParserService.js': { default: { async parseResumeText() { state.parserCalls += 1; return { name: 'Alice' }; } } },
      '../services/pdfTextExtractor.js': pdfTextExtractorMock,
      '../utils/pdfValidation.js': pdfValidationMod,
      '../utils/resumeAccess.js': resumeAccessMod,
    }
  );

  const app = express();
  app.use(express.json());
  app.use('/api/upload', uploadRouter);
  app.use('/api/resume', resumeBasicRouter);
  app.use('/api/resume', resumeRouter);
  app.use('/api/resume-viewer', resumeViewerRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    // Scenarios 2, 3, 4, 5, 6: Invalid/renamed/corrupted files rejected at upload and parse routes WITHOUT hitting S3/extractor/parser/DB
    const invalidCases = [
      ['resume.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', DOCX_BUFFER],
      ['resume.doc', 'application/msword', DOC_BUFFER],
      ['photo.png', 'image/png', PNG_BUFFER],
      ['photo.jpg', 'image/jpeg', JPG_BUFFER],
      ['photo.webp', 'image/webp', WEBP_BUFFER],
      ['renamed-docx.pdf', 'application/pdf', DOCX_BUFFER],
      ['renamed-png.pdf', 'application/pdf', PNG_BUFFER],
      ['corrupted.pdf', 'application/pdf', CORRUPTED_PDF],
      ['empty.pdf', 'application/pdf', Buffer.alloc(0)],
    ];

    for (const [filename, mime, buf] of invalidCases) {
      for (const endpoint of ['/api/upload/resume', '/api/resume/upload-and-parse', '/api/resume/extract-text']) {
        const mp = createMultipartBody('resume', filename, mime, buf);
        const res = await httpRequest(server, 'POST', endpoint, {
          headers: {
            Authorization: 'Bearer cand-1',
            'Content-Type': `multipart/form-data; boundary=${mp.boundary}`,
            'Content-Length': String(mp.body.length),
          },
          body: mp.body,
        });
        assert.equal(res.status, 400, `${endpoint} should reject ${filename} with 400 (got ${res.status}: ${res.text})`);
      }
    }

    assert.equal(state.s3UploadCalls, 0, 'Invalid files must never trigger S3 storage');
    assert.equal(state.extractorCalls, 0, 'Invalid files must never reach text extractor');
    assert.equal(state.parserCalls, 0, 'Invalid files must never reach AI resume parser');
    assert.equal(state.resumeCreateCalls, 0, 'Invalid files must never create Resume DB rows');
    assert.equal(state.userUpdateCalls, 0, 'Invalid files must never update User profile');

    // Scenario 1 & 7: Valid PDF upload succeeds & parsing succeeds
    {
      const mp = createMultipartBody('resume', 'alice_resume.pdf', 'application/pdf', VALID_PDF);
      const upRes = await httpRequest(server, 'POST', '/api/upload/resume', {
        headers: {
          Authorization: 'Bearer cand-1',
          'Content-Type': `multipart/form-data; boundary=${mp.boundary}`,
          'Content-Length': String(mp.body.length),
        },
        body: mp.body,
      });
      assert.equal(upRes.status, 200, upRes.text);
      const upJson = JSON.parse(upRes.text);
      assert.equal(upJson.success, true);
      assert.equal(state.s3UploadCalls, 1);
      assert.equal(state.resumeCreateCalls, 1);
    }

    {
      const mp = createMultipartBody('resume', 'alice_resume.pdf', 'application/pdf', VALID_PDF);
      const parseRes = await httpRequest(server, 'POST', '/api/resume/upload-and-parse', {
        headers: {
          'Content-Type': `multipart/form-data; boundary=${mp.boundary}`,
          'Content-Length': String(mp.body.length),
        },
        body: mp.body,
      });
      assert.equal(parseRes.status, 200, parseRes.text);
      const parsed = JSON.parse(parseRes.text);
      assert.equal(parsed.success, true);
      assert.equal(parsed.profileData.name, 'Alice Candidate');
    }

    // Scenario 8: Authorized employer & team member retrieve active PDF with application/pdf & inline headers (not inactive docx!)
    for (const token of ['emp-1', 'tm-1', 'cand-1']) {
      const viewRes = await httpRequest(server, 'GET', '/api/resume-viewer/view/app-alice', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(viewRes.status, 200, `User ${token} should access Alice resume: ${viewRes.text}`);
      assert.ok(String(viewRes.headers['content-type']).includes('application/pdf'));
      assert.ok(String(viewRes.headers['content-disposition']).startsWith('inline;'));
      assert.equal(viewRes.headers['x-frame-options'], undefined);
      assert.equal(viewRes.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
    }

    // Also verify /api/resume/presigned?email= with case-insensitive email
    const presignedRes = await httpRequest(server, 'GET', '/api/resume/presigned?email=ALICE@EXAMPLE.COM', {
      headers: { Authorization: 'Bearer emp-1' },
    });
    assert.equal(presignedRes.status, 200);
    assert.ok(String(presignedRes.headers['content-type']).includes('application/pdf'));
    assert.equal(presignedRes.buffer.subarray(0, 5).toString('latin1'), '%PDF-');

    // Scenario 9: Unauthorized users cannot access candidate's private resume
    assert.equal((await httpRequest(server, 'GET', '/api/resume-viewer/view/app-alice')).status, 401);
    assert.equal(
      (await httpRequest(server, 'GET', '/api/resume-viewer/view/app-alice', { headers: { Authorization: 'Bearer cand-2' } })).status,
      403
    );
    assert.equal(
      (await httpRequest(server, 'GET', '/api/resume-viewer/view/app-alice', { headers: { Authorization: 'Bearer emp-other' } })).status,
      403
    );
    assert.equal(
      (await httpRequest(server, 'GET', '/api/resume-viewer/view/app-alice', { headers: { Authorization: 'Bearer viewer-1' } })).status,
      403
    );
    assert.equal(
      (await httpRequest(server, 'GET', '/api/resume/presigned?email=private@example.com', { headers: { Authorization: 'Bearer emp-other' } })).status,
      403
    );

    // Scenario 10: Legacy non-PDF (.docx) resume preserves real DOCX MIME and .docx extension without mislabeling as .pdf
    const legacyDl = await httpRequest(server, 'GET', '/api/resume-viewer/download/app-legacy', {
      headers: { Authorization: 'Bearer emp-1' },
    });
    assert.equal(legacyDl.status, 200);
    assert.equal(
      legacyDl.headers['content-type'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    assert.ok(String(legacyDl.headers['content-disposition']).includes('.docx'));
    assert.equal(legacyDl.buffer.equals(DOCX_BUFFER), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
