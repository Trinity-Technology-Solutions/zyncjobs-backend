import express from 'express';
import { getPublicRelatedJobs } from '../services/publicRelatedJobs.js';
import { hasJobListingResultsSlot, injectJobListingResults, injectCategorySeo } from '../utils/jobListingHtml.js';
import { advancedJobSearch } from '../services/advancedSearchService.js';
import { buildPublicJobAddress, buildPublicJobBaseSalary, buildPublicJobDescriptionParts, buildPublicJobSeo, publicProfileText, toPublicJob } from '../utils/publicJob.js';
import { Op } from 'sequelize';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Job from '../models/Job.js';
import Company from '../models/Company.js';
import { generateBrandThumbnail, generateJobDetailsOgImage, generateJobOgImage } from '../services/ogImageGenerator.js';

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

function getPublicSiteOrigin() {
  const url = new URL(getPrimaryFrontendUrl());
  return /^(www\.)?zyncjobs\.com$/i.test(url.hostname) ? 'https://www.zyncjobs.com' : url.origin;
}

function buildJobPosting(job, url, description) {
  const title = job.jobTitle || job.title;
  const date = new Date(job.createdAt || NaN);
  const deadline = job.applicationDeadline ? new Date(job.applicationDeadline) : null;
  const country = String(job.country || '').trim();
  const location = String(job.location || '').trim();
  const remote = /^remote$/i.test(String(job.workSetting || '').trim());
  if (!title || !job.company || !description || !Number.isFinite(date.getTime()) || !country || (!remote && !location)) return null;

  const employmentType = {
    'Full-time': 'FULL_TIME', 'Part-time': 'PART_TIME', Contract: 'CONTRACTOR',
    Freelance: 'CONTRACTOR', Internship: 'INTERN', Temporary: 'TEMPORARY',
  }[job.jobType];
  const jobLocation = buildPublicJobAddress(job);
  const baseSalary = buildPublicJobBaseSalary(job);
  return {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title,
    description,
    datePosted: date.toISOString(),
    url,
    identifier: { '@type': 'PropertyValue', name: job.company, value: job.positionId || job.id },
    hiringOrganization: { '@type': 'Organization', name: job.company },
    ...(employmentType ? { employmentType } : {}),
    ...(deadline ? { validThrough: deadline.toISOString() } : {}),
    ...(remote ? {
      jobLocationType: 'TELECOMMUTE',
      applicantLocationRequirements: { '@type': 'Country', name: country },
    } : {
      jobLocation,
    }),
    ...(baseSalary ? { baseSalary } : {}),
  };
}

function setPublicAppPolicy(res) {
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
}

async function servePublicApp(res, metadata = '', initialContent = '') {
  // The SPA uses the public API and its existing external script dependencies.
  setPublicAppPolicy(res);
  const frontendRoot = process.env.FRONTEND_DIST_DIR || '/var/www/zyncjobs-frontend/dist';
  const indexPath = path.join(frontendRoot, 'index.html');
  let shell;
  if (fs.existsSync(indexPath)) {
    shell = await fs.promises.readFile(indexPath, 'utf8');
  } else {
    const indexUrl = new URL('/index.html', getPublicSiteOrigin());
    const index = await fetch(indexUrl, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!index.ok || !index.headers.get('content-type')?.includes('text/html')) {
      return res.status(503).send('Page temporarily unavailable');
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
  if (initialContent && shell.includes('<!-- seo-content-start -->')) {
    shell = shell
      .replace(/<!-- seo-content-start -->[\s\S]*?<!-- seo-content-end -->/, () => initialContent)
      .replace(/<noscript>[\s\S]*?<\/noscript>/i, '');
  }
  return res.type('html').send(shell);
}

router.get('/seo/company-details/:company', async (req, res) => {
  try {
    const encoded = req.params.company;
    if (!/^(?:[0-9a-f]{2}){1,1020}$/.test(encoded)) return res.sendStatus(404);
    const name = Buffer.from(encoded, 'hex').toString('utf8');
    const company = await Company.findOne({
      attributes: ['name', 'description', 'industry', 'headquarters', 'location'],
      where: Company.sequelize.where(Company.sequelize.fn('lower', Company.sequelize.col('name')), name.toLowerCase()),
    });
    if (!company) {
      return res.status(404).set('X-Robots-Tag', 'noindex').type('html')
        .send('<!doctype html><title>Company not found | ZyncJobs</title><h1>Company not found</h1><a href="/companies">Browse companies</a>');
    }

    const origin = getPublicSiteOrigin();
    const canonical = new URL('/company-details?company=' + encodeURIComponent(company.name), origin).href;
    if (name !== company.name) return res.redirect(301, canonical);
    const title = company.name + ' | Company Profile & Jobs | ZyncJobs';
    const description = 'Explore ' + company.name + ' on ZyncJobs. View the company profile, open jobs, and employee reviews.';
    const schema = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Companies', item: new URL('/companies', origin).href },
        { '@type': 'ListItem', position: 2, name: company.name, item: canonical },
      ],
    };
    const metadata = [
      '<title>' + escapeHtml(title) + '</title>',
      '<meta name="description" content="' + escapeHtml(description) + '">',
      '<link rel="canonical" href="' + escapeHtml(canonical) + '">',
      '<meta property="og:type" content="website">',
      '<meta property="og:site_name" content="ZyncJobs">',
      '<meta name="twitter:card" content="summary_large_image">',
      ...['og', 'twitter'].flatMap(namespace => [
        ['title', title],
        ['description', description],
        ['url', canonical],
        ['image', new URL('/images/zyncjobs-og-image.png', origin).href],
      ].map(([key, value]) => '<meta ' + (namespace === 'og' ? 'property' : 'name') +
        '="' + namespace + ':' + key + '" content="' + escapeHtml(value) + '">')),
      '<script type="application/ld+json">' + JSON.stringify(schema).replace(/</g, '\\u003c') + '</script>',
    ].join('\n');
    const openJobs = await Job.findAll({
      attributes: ['slug', 'jobTitle', 'title'],
      where: {
        company: company.name, isActive: true, status: 'approved', slug: { [Op.ne]: null },
        [Op.or]: [{ applicationDeadline: null }, { applicationDeadline: { [Op.gte]: new Date() } }],
      },
      order: [['updatedAt', 'DESC']],
      limit: 8,
    });
    const facts = [company.industry, company.headquarters || company.location].map(publicProfileText).filter(Boolean);
    const about = publicProfileText(company.description);
    const jobLinks = openJobs.flatMap(job => {
      const jobTitle = publicProfileText(job.jobTitle || job.title);
      return job.slug && jobTitle ? [
        '<li><a href="/jobs/' + encodeURIComponent(job.slug) + '">' + escapeHtml(jobTitle) + '</a></li>',
      ] : [];
    }).join('');
    const content = [
      '<main class="mx-auto max-w-4xl px-6 py-16">',
      '<h1 class="text-3xl font-bold">' + escapeHtml(company.name) + '</h1>',
      facts.length ? '<p class="mt-2">' + escapeHtml(facts.join(' | ')) + '</p>' : '',
      about ? '<section class="mt-6"><h2>About the company</h2><p>' + escapeHtml(about) + '</p></section>' : '',
      '<section class="mt-6"><h2>Open jobs</h2>',
      jobLinks ? '<ul>' + jobLinks + '</ul>' : '<p>No open jobs are currently listed.</p>',
      '</section><nav class="mt-6"><a href="/companies">Browse companies</a> <a href="/job-listings">Browse jobs</a></nav></main>',
    ].join('');
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60');
    return await servePublicApp(res, metadata, content);
  } catch (error) {
    console.error('Company page rendering failed:', error.message);
    return res.status(503).set('Retry-After', '60').type('text').send('Company page temporarily unavailable.');
  }
});

async function readListingTemplate() {
  const frontendRoot = process.env.FRONTEND_DIST_DIR || '/var/www/zyncjobs-frontend/dist';
  try {
    const template = await fs.promises.readFile(path.join(frontendRoot, 'seo-pages', 'job-listings.html'), 'utf8');
    if (hasJobListingResultsSlot(template)) return template;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Direct requests for the template use the static frontend origin.
  const response = await fetch(new URL('/seo-pages/job-listings.html', getPublicSiteOrigin()), {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) {
    throw new Error('Job listing template unavailable');
  }
  return response.text();
}

router.get(['/job-listings', '/seo-pages/job-listings.html', '/seo/job-listings/:filters'], async (req, res) => {
  try {
    let filters = req.query;
    if (req.params.filters) {
      const encoded = req.params.filters;
      if (!/^(?:[0-9a-f]{2}){1,4096}$/.test(encoded)) {
        return res.sendStatus(400);
      }
      filters = Object.fromEntries(new URLSearchParams(Buffer.from(encoded, 'hex').toString('utf8')));
    }
    const readFilter = key => typeof filters[key] === 'string' ? filters[key].trim().slice(0, 120) : '';
    const query = readFilter('q');
    const category = query ? '' : readFilter('category');
    const location = readFilter('location');
    const [template, { jobs }] = await Promise.all([
      readListingTemplate(),
      advancedJobSearch({ query, location, category, limit: 20 }),
    ]);
    let html = injectJobListingResults(template, jobs, category);
    if (category && !location && jobs.length) {
      html = injectCategorySeo(html, category, getPublicSiteOrigin());
    }
    setPublicAppPolicy(res);
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60');
    return res.type('html').send(html);
  } catch (error) {
    console.error('Job listings rendering failed:', error.message);
    return res.status(503).set('Retry-After', '60').type('text').send('Job listings temporarily unavailable.');
  }
});

router.get('/sitemap-jobs.xml', async (_req, res) => {
  try {
    const jobs = await Job.findAll({
      attributes: ['slug', 'updatedAt'],
      where: {
        isActive: true, status: 'approved', slug: { [Op.ne]: null },
        [Op.or]: [{ applicationDeadline: null }, { applicationDeadline: { [Op.gte]: new Date() } }],
      },
      order: [['slug', 'ASC']],
    });
    const origin = getPublicSiteOrigin();
    const entries = jobs.filter(job => job.slug).map(job => {
      const url = new URL('/jobs/' + encodeURIComponent(job.slug), origin).href;
      const updated = job.updatedAt ? new Date(job.updatedAt) : null;
      const lastmod = updated && Number.isFinite(updated.getTime()) ? '<lastmod>' + updated.toISOString() + '</lastmod>' : '';
      return '<url><loc>' + escapeHtml(url) + '</loc>' + lastmod + '</url>';
    });
    res.set('Cache-Control', 'public, max-age=300');
    res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + entries.join('\n') + '\n</urlset>');
  } catch (error) {
    console.error('Job sitemap generation failed:', error.message);
    res.status(503).type('text').send('Job sitemap temporarily unavailable.');
  }
});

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

router.get('/og/zyncjobs-card-logo.png', async (_req, res) => {
  try {
    const image = await generateBrandThumbnail();
    res.set('Cache-Control', 'public, max-age=86400');
    return res.type('png').send(image);
  } catch (error) {
    console.error('Brand thumbnail generation failed:', error.message);
    return res.redirect(new URL('/images/zyncjobs-og-image.png', getPrimaryFrontendUrl()).href);
  }
});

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
    const frontendUrl = getPublicSiteOrigin();
    const isWhatsAppShare = req.query.preview === 'whatsapp';
    const userAgent = (req.headers['user-agent'] || '').toLowerCase();
    const isCrawler = /facebookexternalhit|facebot|linkedinbot|twitterbot|whatsapp|telegrambot|slackbot|discordbot|applebot|googlebot|bingbot|yandex|duckduckbot/.test(userAgent);

    // Regular users — serve the React SPA index.html directly
    // (nginx proxies /jobs/* to us, so we must serve the SPA ourselves)
    // Resolve the job for both browser and crawler requests. — look up job and return OG HTML
    let job = await Job.findOne({ where: { slug } });
    if (!job && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(slug)) {
      job = await Job.findByPk(slug);
    }
    if (!job) job = await Job.findOne({ where: { positionId: slug } });

    const deadline = job?.applicationDeadline ? new Date(job.applicationDeadline).getTime() : Infinity;
    if (!job?.isActive || job.status !== 'approved' || !(deadline >= Date.now())) {
      res.status(404).set('X-Robots-Tag', 'noindex');
      if (!isCrawler) return await servePublicApp(res);
      return res.type('html').send('<!doctype html><title>Job not found | ZyncJobs</title><h1>Job not found</h1><a href="/job-listings">Browse jobs</a>');
    }

    const canonicalSlug = job.slug || job.id;
    const jobUrl = new URL('/jobs/' + encodeURIComponent(canonicalSlug), frontendUrl).href;
    if (slug !== canonicalSlug) {
      return res.redirect(301, isWhatsAppShare ? jobUrl + '?preview=whatsapp' : jobUrl);
    }
    const jobTitle = job.jobTitle || job.title || 'Job Opportunity';
    const company = job.company || 'ZyncJobs';
    const location = job.location || '';
    const jobType = Array.isArray(job.jobType) ? job.jobType.join(', ') : (job.jobType || '');
    const publicJob = toPublicJob(job);
    const jobSections = buildPublicJobDescriptionParts(publicJob);
    const jobDescription = jobSections.map(part => '<p>' + escapeHtml(part) + '</p>').join('');
    const { title: pageTitle, description } = buildPublicJobSeo(publicJob);

    const imageOrigin = process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 5000}`;
    const ogImage = isWhatsAppShare
      ? new URL('/images/zyncjobs-og-image.png', frontendUrl).href
      : new URL('/og/zyncjobs-card-logo.png', imageOrigin).href;

    const previewTitle = isWhatsAppShare ? 'ZyncJobs' : pageTitle;
    const previewDescription = isWhatsAppShare ? '' : description;
    const previewUrl = isWhatsAppShare ? `${jobUrl}?preview=whatsapp` : jobUrl;

    const jobPosting = isWhatsAppShare ? null : buildJobPosting(job, jobUrl, jobDescription);
    const schema = jobPosting
      ? '<script type="application/ld+json">' + JSON.stringify(jobPosting).replace(/</g, '\\u003c') + '</script>'
      : '';
    const breadcrumb = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: new URL('/', frontendUrl).href },
        { '@type': 'ListItem', position: 2, name: 'Jobs', item: new URL('/job-listings', frontendUrl).href },
        { '@type': 'ListItem', position: 3, name: jobTitle, item: jobUrl },
      ],
    };
    const breadcrumbSchema = jobPosting
      ? '<script type="application/ld+json">' + JSON.stringify(breadcrumb).replace(/</g, '\\u003c') + '</script>'
      : '';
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
  <link rel="canonical" href="${escapeHtml(jobUrl)}">
  ${schema}${breadcrumbSchema}
`;

    const relatedJobs = await getPublicRelatedJobs(job).catch(() => []);
    const companyLink = job.company ? '<a href="/company-details?company=' +
      encodeURIComponent(job.company) + '">' + escapeHtml(job.company) + '</a>' : '';
    const relatedLinks = relatedJobs.map(related => '<li><a href="/jobs/' + encodeURIComponent(related.slug) + '">' +
        escapeHtml(related.jobTitle || related.title) + '</a></li>').join('');
    const relatedSection = relatedLinks ? '<section class="mt-4"><h2>More jobs at ' +
      escapeHtml(company) + '</h2><ul>' + relatedLinks + '</ul></section>' : '';
    const browseLink = '<a class="mt-6 inline-block text-blue-700 underline" href="/job-listings">Browse jobs</a>';

    const initialContent = [
      '<main class="mx-auto max-w-4xl px-6 py-16">',
      '<h1 class="text-3xl font-bold">' + escapeHtml(jobTitle) + '</h1>',
      '<p class="mt-2 text-slate-700">' + escapeHtml([company, location, jobType].filter(Boolean).join(' | ')) + '</p>',
      jobDescription ? '<section class="mt-4"><h2 class="font-semibold">Job description</h2>' + jobDescription + '</section>' : '',
      companyLink, relatedSection, browseLink, '</main>',
    ].join('');
    if (!isCrawler) return await servePublicApp(res, metadata, initialContent);

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  ${metadata}
</head>
<body>
  <h1>${escapeHtml(pageTitle)}</h1>
  <p>${escapeHtml(description)}</p>
${jobDescription ? '<section><h2>Job description</h2>' + jobDescription + '</section>' : ''}
  ${companyLink}${relatedSection}${browseLink}
  <a href="${escapeHtml(jobUrl)}">View Job on ZyncJobs</a>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error) {
    console.error('OG /jobs/:slug error:', error);
    res.status(503).type('text').send('Job page temporarily unavailable.');
  }
});

router.get('/job-detail', async (req, res) => {
  const { id } = req.query;
  if (typeof id !== 'string' || !id.trim()) {
    return res.redirect(302, new URL('/job-listings', getPublicSiteOrigin()).href);
  }

  try {
    const filters = [{ positionId: id }];
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) filters.unshift({ id });
    const job = await Job.findOne({
      attributes: ['id', 'slug'],
      where: {
        isActive: true,
        status: 'approved',
        [Op.and]: [
          { [Op.or]: filters },
          { [Op.or]: [{ applicationDeadline: null }, { applicationDeadline: { [Op.gte]: new Date() } }] },
        ],
      },
    });
    if (!job) return res.status(404).set('X-Robots-Tag', 'noindex').type('text').send('Job not found.');

    const url = new URL('/jobs/' + encodeURIComponent(job.slug || job.id), getPublicSiteOrigin());
    for (const [key, value] of new URL(req.originalUrl, url.origin).searchParams) {
      if (key !== 'id') url.searchParams.append(key, value);
    }
    return res.redirect(301, url.href);
  } catch (error) {
    console.error('Legacy job redirect failed:', error.message);
    return res.status(503).type('text').send('Job page temporarily unavailable.');
  }
});

router.get(['/api/job-share', '/api/linkedin-job-share', '/api/whatsapp-job-share'], async (req, res) => {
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

