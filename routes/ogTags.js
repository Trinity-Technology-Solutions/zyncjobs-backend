import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Job from '../models/Job.js';
import Company from '../models/Company.js';
import { generateJobDetailsOgImage, generateJobOgImage } from '../services/ogImageGenerator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();

// FRONTEND_URL may be comma-separated (e.g. "https://qa.zyncjobs.com,http://localhost:5173")
// Always use the first (primary) URL for OG tags
function getPrimaryFrontendUrl() {
  const raw = process.env.FRONTEND_URL || 'http://localhost:5173';
  return raw.split(',')[0].trim();
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

async function getOgImage(job) {
  const backendUrl = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`;
  const company = await Company.findOne({
    where: { name: job.company || '' }, attributes: ['logo'], logging: false,
  }).catch(() => null);

  for (const logo of [company?.logo, job.companyLogo]) {
    if (typeof logo !== 'string' || !logo.trim()) continue;
    try {
      const logoUrl = logo.trim();
      const url = new URL(logoUrl, backendUrl);
      const frontendAsset = url.origin === new URL(backendUrl).origin &&
        url.pathname.startsWith('/images/company-logos/');
      if (frontendAsset) return new URL(url.pathname + url.search, getPrimaryFrontendUrl()).href;
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
      if (url.hostname === 'img.logo.dev' && !url.searchParams.get('token')) continue;
      return url.href;
    } catch {
      // Fall back to the generated job image when the stored logo URL is invalid.
    }
  }
  if (/^trinity technology solutions$/i.test((job.company || '').trim())) {
    return new URL('/images/company-logos/trinity-logo.png', getPrimaryFrontendUrl()).href;
  }
  return new URL(`/og/job-image?id=${encodeURIComponent(job.id)}`, backendUrl).href;
}

// GET /og/job-image?id=xxx - Serves 1200x630 PNG preview image for social sharing
router.get('/og/job-image', async (req, res) => {
  try {
    const { id } = req.query;
    if (!id) {
      return res.status(400).send('Job ID is required');
    }

    let job = await Job.findByPk(id);
    if (!job) {
      job = await Job.findOne({ where: { positionId: id } });
    }

    if (!job) {
      return res.status(404).send('Job not found');
    }

    const imageBuffer = req.query.variant === 'details'
      ? await generateJobDetailsOgImage(job)
      : await generateJobOgImage(job);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    res.send(imageBuffer);
  } catch (error) {
    console.error('OG Image endpoint error:', error);
    res.status(500).send('Error generating OG image');
  }
});

// GET /jobs/:slug - Serve OG meta tags for social crawlers, serve React SPA for regular users
router.get('/jobs/:slug', async (req, res) => {
  try {
    res.vary('User-Agent');
    res.set('Cache-Control', 'private, no-store');
    const { slug } = req.params;
    const frontendUrl = getPrimaryFrontendUrl();
    const isWhatsAppShare = req.query.preview === 'whatsapp';
    const userAgent = (req.headers['user-agent'] || '').toLowerCase();
    const isCrawler = /facebookexternalhit|facebot|linkedinbot|twitterbot|whatsapp|telegrambot|slackbot|discordbot|applebot|googlebot|bingbot|yandex|duckduckbot/.test(userAgent);

    // Regular users — serve the React SPA index.html directly
    // (nginx proxies /jobs/* to us, so we must serve the SPA ourselves)
    const serveJobApp = async (metadata = '') => {
      // The SPA uses the public API and its existing external script dependencies.
      const apiOrigin = new URL(process.env.BACKEND_URL || 'http://localhost:5000').origin;
      const socketOrigin = apiOrigin.replace(/^http/, 'ws');
      const policy = String(res.getHeader('Content-Security-Policy') || '');
      if (policy) {
        const scriptSources = "script-src 'self' https://cdn.tailwindcss.com https://www.googletagmanager.com https://unpkg.com";
        const connectSources = `connect-src 'self' ${apiOrigin} ${socketOrigin} https://www.google-analytics.com`;
        res.set('Content-Security-Policy', [
          ...policy.split(';').filter(directive => !/^(script-src|connect-src)\s/.test(directive.trim())),
          scriptSources,
          connectSources,
        ].join(';'));
      }
      const frontendRoot = req.headers['x-frontend-root'] || '/var/www/zyncjobs-frontend/dist';
      const indexPath = path.join(frontendRoot, 'index.html');
      let shell;
      if (fs.existsSync(indexPath)) {
        shell = await fs.promises.readFile(indexPath, 'utf8');
      } else {
        const indexUrl = new URL('/index.html', frontendUrl);
        const index = await fetch(indexUrl, { redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!index.ok || !index.headers.get('content-type')?.includes('text/html')) {
          return res.status(503).send('Job page temporarily unavailable');
        }
        shell = await index.text();
      }

      if (metadata) {
        shell = shell
          .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
          .replace(/<meta\b(?=[^>]*\b(?:property|name)=["'](?:og:[^"']+|twitter:[^"']+|description)["'])[^>]*>/gi, '')
          .replace(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/gi, '')
          .replace(/<\/head>/i, () => `${metadata}</head>`);
      }
      return res.type('html').send(shell);
    };

    // Resolve the job for both browser and crawler requests. — look up job and return OG HTML
    let job = await Job.findOne({ where: { slug } });
    if (!job && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(slug)) {
      job = await Job.findByPk(slug);
    }
    if (!job) job = await Job.findOne({ where: { positionId: slug } });

    if (!job) {
      if (!isCrawler) return await serveJobApp();
      // Job not found — serve SPA so user sees the 404 page
      const frontendRoot = req.headers['x-frontend-root'] || '/var/www/zyncjobs-frontend/dist';
      const indexPath = path.join(frontendRoot, 'index.html');
      if (fs.existsSync(indexPath)) return res.sendFile(indexPath);
      return res.redirect(`${frontendUrl}/job-listings`);
    }

    const jobUrl = `${frontendUrl}/jobs/${job.slug || job.id}`;
    const jobTitle = job.jobTitle || job.title || 'Job Opportunity';
    const company = job.company || 'ZyncJobs';
    const location = job.location || '';
    const jobType = Array.isArray(job.jobType) ? job.jobType.join(', ') : (job.jobType || '');
    const experience = job.experienceRange || job.experienceLevel || '';
    const skills = Array.isArray(job.skills) && job.skills.length > 0 ? job.skills.slice(0, 4).join(', ') : '';

    const descParts = [
      location ? `📍 ${location}` : null,
      jobType ? `⏰ ${jobType}` : null,
      experience ? `🎯 ${experience}` : null,
      skills ? `🔧 ${skills}` : null,
    ].filter(Boolean);
    const description = descParts.length
      ? descParts.join(' • ')
      : (job.description || `Job opportunity at ${company}`).replace(/<[^>]*>/g, '').substring(0, 160);

    const imageOrigin = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`;
    const ogImage = isWhatsAppShare
      ? new URL('/images/zyncjobs-og-image.png', frontendUrl).href
      : new URL(`/og/job-image?id=${encodeURIComponent(job.id)}&variant=details`, imageOrigin).href;
    const pageTitle = [`${jobTitle} at ${company}`, location, experience].filter(Boolean).join(' - ');

    const previewTitle = isWhatsAppShare ? 'ZyncJobs' : pageTitle;
    const previewDescription = isWhatsAppShare ? '' : description;
    const previewUrl = isWhatsAppShare ? `${jobUrl}?preview=whatsapp` : jobUrl;

    const metadata = `
  <title>${escapeHtml(previewTitle)}</title>
  <meta name="description" content="${escapeHtml(previewDescription)}">
  <!-- Open Graph / Facebook -->
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="ZyncJobs">
  <meta property="og:url" content="${escapeHtml(previewUrl)}">
  <meta property="og:title" content="${escapeHtml(previewTitle)}">
  <meta property="og:description" content="${escapeHtml(previewDescription)}">
  <meta property="og:image" content="${escapeHtml(ogImage)}">
  <meta property="og:image:secure_url" content="${escapeHtml(ogImage)}">
  <meta property="og:image:alt" content="${escapeHtml(previewTitle)}">
  <!-- Twitter Card -->
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:url" content="${escapeHtml(previewUrl)}">
  <meta name="twitter:title" content="${escapeHtml(previewTitle)}">
  <meta name="twitter:description" content="${escapeHtml(previewDescription)}">
  <meta name="twitter:image" content="${escapeHtml(ogImage)}">
  <link rel="canonical" href="${escapeHtml(previewUrl)}">
`;

    if (!isCrawler) return await serveJobApp(metadata);

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  ${metadata}
</head>
<body>
  <h1>${escapeHtml(pageTitle)}</h1>
  <p>${escapeHtml(description)}</p>
  <a href="${escapeHtml(jobUrl)}">View Job on ZyncJobs</a>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error) {
    console.error('OG /jobs/:slug error:', error);
    res.redirect(`${getPrimaryFrontendUrl()}/job-listings`);
  }
});

// GET /job-detail?id=xxx - Dynamic OG tags for job details
router.get(['/job-detail', '/api/job-share', '/api/linkedin-job-share', '/api/whatsapp-job-share'], async (req, res) => {
  try {
    const { id } = req.query;
    
    if (!id) {
      return res.status(400).send('Job ID is required');
    }

    // Find job by ID or positionId
    let job = await Job.findByPk(id);
    if (!job) {
      job = await Job.findOne({ where: { positionId: id } });
    }

    if (!job) {
      return res.status(404).send('Job not found');
    }

    const frontendUrl = getPrimaryFrontendUrl();
    const siteIconUrl = `${frontendUrl}/favicon_io/android-chrome-512x512.png`;
    const jobTitle = `${job.jobTitle} at ${job.company}`;
    const jobType = Array.isArray(job.jobType) ? job.jobType.join(', ') : (job.jobType || '');
    const skills = Array.isArray(job.skills) && job.skills.length > 0 ? job.skills.slice(0, 4).join(', ') : '';
    const descriptionParts = [
      `📍 ${job.location || 'Location not specified'}`,
      jobType ? `⏰ ${jobType}` : null,
      job.experienceRange || job.experienceLevel ? `🎯 ${job.experienceRange || job.experienceLevel}` : null,
      skills ? `🔧 ${skills}` : null
    ].filter(Boolean);
    const description = descriptionParts.length > 0
      ? descriptionParts.join(' • ')
      : (job.description || `Job opportunity at ${job.company}`).substring(0, 160);

    const isLinkedInPreview = req.path === '/api/linkedin-job-share';
    const isWhatsAppPreview = req.path === '/api/whatsapp-job-share';
    const ogImage = isLinkedInPreview || isWhatsAppPreview
      ? new URL('/images/zyncjobs-og-image.png', frontendUrl).href
      : await getOgImage(job);
    const jobUrl = job.slug
      ? `${getPrimaryFrontendUrl()}/jobs/${job.slug}`
      : `${getPrimaryFrontendUrl()}/job-detail?id=${job.id}`;
    const redirectUrl = jobUrl;
    const isShareRequest = isLinkedInPreview || isWhatsAppPreview || req.path === '/api/job-share';
    const backendUrl = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`;
    const previewUrl = isShareRequest
      ? new URL(`${req.path}?id=${encodeURIComponent(job.id)}`, backendUrl).href
      : jobUrl;
    const canonicalPreviewUrl = isLinkedInPreview
      ? new URL(`/api/linkedin-job-share?id=${encodeURIComponent(job.id)}`, frontendUrl).href
      : previewUrl;
    const redirectScriptUrl = JSON.stringify(redirectUrl).replace(/</g, '\\u003c');
    const pageTitle = isWhatsAppPreview
      ? 'ZyncJobs'
      : isShareRequest
      ? [jobTitle, job.location, job.experienceRange || job.experienceLevel].filter(Boolean).join(' - ')
      : `${jobTitle} | ZyncJobs`;

    const previewDescription = isWhatsAppPreview ? '' : description;
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(pageTitle)}</title>
    
    <!-- Site Favicon & Icons -->
    <link rel="icon" type="image/x-icon" href="${frontendUrl}/favicon_io/favicon.ico">
    <link rel="apple-touch-icon" href="${escapeHtml(siteIconUrl)}">
    
    <!-- Open Graph / Facebook / LinkedIn -->
    <meta property="og:type" content="website">
    <meta property="og:site_name" content="ZyncJobs">
    <meta property="og:url" content="${escapeHtml(canonicalPreviewUrl)}">
    <meta property="og:title" content="${escapeHtml(pageTitle)}">
    <meta property="og:description" content="${escapeHtml(previewDescription)}">
    <meta property="og:image" content="${escapeHtml(ogImage)}">
    <meta property="og:image:secure_url" content="${escapeHtml(ogImage)}">
    <meta property="og:image:alt" content="${escapeHtml(pageTitle)}">
    
    <!-- Twitter Card -->
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:url" content="${escapeHtml(canonicalPreviewUrl)}">
    <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
    <meta name="twitter:description" content="${escapeHtml(previewDescription)}">
    <meta name="twitter:image" content="${escapeHtml(ogImage)}">
    
    <!-- Additional meta tags -->
    <meta name="description" content="${escapeHtml(previewDescription)}">
    <link rel="canonical" href="${escapeHtml(canonicalPreviewUrl)}">
    
    <!-- Redirect to frontend -->
    <script>window.location.replace(${redirectScriptUrl});</script>
</head>
<body>
    <h1>${escapeHtml(pageTitle)}</h1>
    <p>${escapeHtml(previewDescription)}</p>
    <a href="${escapeHtml(jobUrl)}">View Job on ZyncJobs</a>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html');
    res.send(html);
    
  } catch (error) {
    console.error('OG Tags error:', error);
    res.status(500).send('Internal server error');
  }
});

export default router;

