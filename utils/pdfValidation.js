import path from 'path';

export const MAX_DEFAULT_PDF_BYTES = 10 * 1024 * 1024;
export const MIN_PDF_BYTES = 50;

export const ALLOWED_CLIENT_PDF_MIMES = new Set([
  '',
  'application/pdf',
  'application/x-pdf',
  'application/acrobat',
  'applications/vnd.pdf',
  'text/pdf',
  'text/x-pdf',
  'application/octet-stream',
  'binary/octet-stream',
]);

let pdfjsLibPromise = null;

async function getPdfJsLib() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = (async () => {
      try {
        return (
          (await import('pdfjs-dist/legacy/build/pdf.mjs').catch(() => null)) ||
          (await import('pdfjs-dist/build/pdf.mjs').catch(() => null))
        );
      } catch {
        return null;
      }
    })();
  }
  return pdfjsLibPromise;
}

const MIME_TO_EXTENSION = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/msword': '.doc',
  'application/rtf': '.rtf',
  'text/html': '.html',
  'text/plain': '.txt',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/svg+xml': '.svg',
  'application/zip': '.zip',
};

const EXT_TO_MIME = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.rtf': 'application/rtf',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.txt': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
};

function stripLeadingBomAndWhitespace(buffer) {
  let offset = 0;
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
  ) {
    offset = 3;
  }
  while (offset < buffer.length && offset < 1024) {
    const byte = buffer[offset];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      offset += 1;
    } else {
      break;
    }
  }
  return buffer.subarray(offset);
}

/**
 * Checks whether a buffer begins (ignoring optional UTF-8 BOM / whitespace) with a PDF header `%PDF-X.Y`.
 */
export function isPdfSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return false;
  const trimmed = stripLeadingBomAndWhitespace(buffer.subarray(0, 1024));
  const head = trimmed.subarray(0, 12).toString('latin1');
  return /^%PDF-\d+\.\d+/.test(head);
}

/**
 * Inspects file magic bytes to determine the true MIME type, falling back to extension only when unknown.
 */
export function detectBufferMimeType(buffer, fileName = '') {
  if (Buffer.isBuffer(buffer) && buffer.length > 0) {
    if (isPdfSignature(buffer)) {
      return 'application/pdf';
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return 'image/png';
    }
    // JPEG: FF D8 FF
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return 'image/jpeg';
    }
    // WEBP: RIFF....WEBP
    if (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
    // GIF: GIF87a / GIF89a
    if (
      buffer.length >= 6 &&
      (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' ||
        buffer.subarray(0, 6).toString('ascii') === 'GIF89a')
    ) {
      return 'image/gif';
    }
    // BMP: BM
    if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
      return 'image/bmp';
    }
    // TIFF: II*\0 or MM\0*
    if (
      buffer.length >= 4 &&
      ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
        (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a))
    ) {
      return 'image/tiff';
    }
    // Legacy Word .doc (OLE2 Compound Document)
    if (
      buffer.length >= 8 &&
      buffer[0] === 0xd0 &&
      buffer[1] === 0xcf &&
      buffer[2] === 0x11 &&
      buffer[3] === 0xe0 &&
      buffer[4] === 0xa1 &&
      buffer[5] === 0xb1 &&
      buffer[6] === 0x1a &&
      buffer[7] === 0xe1
    ) {
      return 'application/msword';
    }
    // ZIP / OOXML (.docx, etc.)
    if (
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05) &&
      (buffer[3] === 0x04 || buffer[3] === 0x06)
    ) {
      const ext = path.extname(fileName || '').toLowerCase();
      if (ext === '.docx' || buffer.includes(Buffer.from('word/'))) {
        return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      }
      return 'application/zip';
    }
    const textHead = stripLeadingBomAndWhitespace(buffer.subarray(0, 512))
      .toString('utf8')
      .trimStart()
      .toLowerCase();
    if (textHead.startsWith('{\\rtf')) return 'application/rtf';
    if (textHead.startsWith('<!doctype html') || textHead.startsWith('<html')) return 'text/html';
    if (textHead.startsWith('<svg')) return 'image/svg+xml';
  }

  const ext = path.extname(fileName || '').toLowerCase();
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext];
  }
  return 'application/octet-stream';
}

export function extensionForMimeType(mimeType, fallbackExt = '.pdf') {
  const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXTENSION[clean] || fallbackExt;
}

/**
 * Validates that an uploaded buffer is a genuine, non-empty, structurally valid PDF within allowed size.
 */
export async function validatePdfBuffer(buffer, options = {}) {
  const {
    originalName = '',
    mimetype = '',
    maxBytes = MAX_DEFAULT_PDF_BYTES,
    minBytes = MIN_PDF_BYTES,
    verifyStructure = true,
  } = options;

  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length < minBytes) {
    return {
      valid: false,
      status: 400,
      code: 'EMPTY_OR_CORRUPTED_PDF',
      error: 'The uploaded resume file is empty or corrupted. Please upload a valid PDF file.',
    };
  }

  if (buffer.length > maxBytes) {
    const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    return {
      valid: false,
      status: 400,
      code: 'PDF_TOO_LARGE',
      error: `File size exceeds the maximum allowed limit of ${maxMb}MB.`,
    };
  }

  const ext = originalName ? path.extname(String(originalName).split('?')[0]).toLowerCase() : '';
  if (ext && ext !== '.pdf') {
    return {
      valid: false,
      status: 400,
      code: 'UNSUPPORTED_FILE_EXTENSION',
      error: 'Only PDF files are accepted. Please upload a valid .pdf resume.',
    };
  }

  const cleanMime = String(mimetype || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_CLIENT_PDF_MIMES.has(cleanMime)) {
    return {
      valid: false,
      status: 400,
      code: 'UNSUPPORTED_MIME_TYPE',
      error: 'Only PDF files are accepted. DOC, DOCX, images, and other file formats are not allowed.',
    };
  }

  const detectedMime = detectBufferMimeType(buffer, originalName);
  if (detectedMime !== 'application/pdf') {
    const isKnownNonPdf = detectedMime !== 'application/octet-stream';
    return {
      valid: false,
      status: 400,
      code: 'INVALID_PDF_CONTENT',
      error: isKnownNonPdf
        ? 'Invalid file content. Only genuine PDF files are allowed; DOC, DOCX, image, and other file formats are not accepted.'
        : 'The uploaded file is not a valid PDF document. Please upload a genuine PDF file.',
    };
  }

  if (verifyStructure) {
    const pdfjsLib = await getPdfJsLib();
    if (pdfjsLib) {
      let pdf = null;
      try {
        const loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(buffer),
          useWorkerFetch: false,
          isEvalSupported: false,
          verbosity: 0,
        });
        pdf = await loadingTask.promise;
        if (!pdf || !pdf.numPages || pdf.numPages < 1) {
          return {
            valid: false,
            status: 400,
            code: 'INVALID_PDF_STRUCTURE',
            error: 'The uploaded PDF has no readable pages. Please upload a valid PDF file.',
          };
        }
      } catch (err) {
        const msg = String(err?.message || '').toLowerCase();
        const name = String(err?.name || '').toLowerCase();
        if (name.includes('password') || msg.includes('password')) {
          return {
            valid: false,
            status: 400,
            code: 'ENCRYPTED_PDF',
            error: 'Password-protected PDFs cannot be uploaded. Please remove the password and upload an unlocked PDF.',
          };
        }
        return {
          valid: false,
          status: 400,
          code: 'CORRUPTED_PDF',
          error: 'Unable to read the uploaded file. It appears to be corrupted or not a valid PDF document.',
        };
      } finally {
        if (pdf && typeof pdf.destroy === 'function') {
          await pdf.destroy().catch(() => {});
        }
      }
    } else {
      const hasEof = buffer.includes(Buffer.from('%%EOF'));
      const hasObj = buffer.includes(Buffer.from('endobj'));
      if (!hasEof || !hasObj) {
        return {
          valid: false,
          status: 400,
          code: 'CORRUPTED_PDF',
          error: 'The uploaded file appears corrupted or incomplete. Please upload a valid PDF document.',
        };
      }
    }
  }

  return { valid: true, mimeType: 'application/pdf' };
}

/**
 * Decodes a base64 (or data-URI base64) PDF payload and validates its PDF content.
 */
export async function parseBase64PdfInput(base64Input, options = {}) {
  if (typeof base64Input !== 'string' || !base64Input.trim()) {
    return {
      valid: false,
      status: 400,
      code: 'NO_PDF_DATA',
      error: 'No PDF data provided.',
    };
  }

  let raw = base64Input.trim();
  let embeddedMime = '';
  const dataUriMatch = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$/is.exec(raw);
  if (dataUriMatch) {
    embeddedMime = (dataUriMatch[1] || '').trim().toLowerCase();
    raw = dataUriMatch[2] || '';
    if (embeddedMime && !ALLOWED_CLIENT_PDF_MIMES.has(embeddedMime)) {
      return {
        valid: false,
        status: 400,
        code: 'UNSUPPORTED_MIME_TYPE',
        error: 'Only PDF files are accepted. Non-PDF files cannot be parsed.',
      };
    }
  }

  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    return {
      valid: false,
      status: 400,
      code: 'INVALID_BASE64_PDF',
      error: 'Invalid PDF file encoding. Please upload a valid PDF file.',
    };
  }

  const buffer = Buffer.from(cleaned, 'base64');
  const check = await validatePdfBuffer(buffer, {
    ...options,
    mimetype: options.mimetype || embeddedMime,
  });
  if (!check.valid) return check;
  return { valid: true, buffer, mimeType: 'application/pdf' };
}

/**
 * Multer fileFilter permitting only PDF extensions and compatible MIME headers before buffer validation runs.
 */
export function pdfOnlyMulterFilter(_req, file, cb) {
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  const mime = String(file?.mimetype || '').split(';')[0].trim().toLowerCase();

  if (ext && ext !== '.pdf') {
    return cb(new Error('Only PDF files are allowed. Please upload a valid .pdf resume.'));
  }
  if (mime && !ALLOWED_CLIENT_PDF_MIMES.has(mime)) {
    return cb(new Error('Only PDF files are allowed. DOC, DOCX, image, and other formats are rejected.'));
  }
  return cb(null, true);
}

/**
 * Express middleware wrapper that catches Multer errors as 400 JSON and validates the uploaded file's PDF bytes.
 */
export function receivePdfUpload(multerSingleMiddleware, options = {}) {
  const { required = true, maxBytes = MAX_DEFAULT_PDF_BYTES, verifyStructure = true } = options;

  return (req, res, next) => {
    multerSingleMiddleware(req, res, async (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
          const msg = `File size exceeds the maximum allowed limit of ${maxMb}MB.`;
          return res.status(400).json({ success: false, error: msg, message: msg });
        }
        const msg = err.message || 'Invalid file upload. Only PDF files are allowed.';
        return res.status(400).json({ success: false, error: msg, message: msg });
      }

      if (!req.file) {
        if (!required) return next();
        const msg = 'No PDF resume file provided.';
        return res.status(400).json({ success: false, error: msg, message: msg });
      }

      const validation = await validatePdfBuffer(req.file.buffer, {
        originalName: req.file.originalname,
        mimetype: req.file.mimetype,
        maxBytes,
        verifyStructure,
      });

      if (!validation.valid) {
        return res.status(validation.status || 400).json({
          success: false,
          code: validation.code,
          error: validation.error,
          message: validation.error,
        });
      }

      // Normalize client-claimed MIME to verified content MIME before downstream handlers use it
      req.file.mimetype = 'application/pdf';
      return next();
    });
  };
}
