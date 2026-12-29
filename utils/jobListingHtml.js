export const JOB_LISTING_RESULTS_MARKER = '<!-- seo-job-listings-results -->';

const renderedJobListingSection = /<section\b[^>]*\baria-labelledby="seo-open-jobs-heading"[^>]*>[\s\S]*?<\/section>/i;

export function hasJobListingResultsSlot(template) {
  return template.includes(JOB_LISTING_RESULTS_MARKER) || renderedJobListingSection.test(template);
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

export function injectJobListingResults(template, jobs, category = '') {
  if (!hasJobListingResultsSlot(template)) throw new Error('Job listing template results section is missing');

  const results = jobs.flatMap(job => {
    const identifier = job.slug || job.id;
    const title = job.jobTitle || job.title;
    if (!identifier || !title) return [];

    const href = '/jobs/' + encodeURIComponent(identifier);
    const details = [job.company, job.location, job.jobType].filter(Boolean).join(' | ');
    return ['<li class="rounded-xl border border-slate-200 p-4">' +
      '<h3 class="font-semibold"><a class="text-blue-700 underline" href="' + escapeHtml(href) + '">' +
      escapeHtml(title) + '</a></h3><p class="text-slate-700">' + escapeHtml(details) + '</p></li>'];
  });
  const heading = category ? 'Open jobs in ' + category : 'Open jobs';
  const content = '<section class="mt-8 space-y-4" aria-labelledby="seo-open-jobs-heading">' +
    '<h2 id="seo-open-jobs-heading" class="text-2xl font-bold">' + escapeHtml(heading) + '</h2>' +
    (results.length ? '<ul class="grid gap-4 sm:grid-cols-2">' + results.join('') + '</ul>' :
      '<p>No open jobs match this search.</p>') + '</section>';
  const slot = template.includes(JOB_LISTING_RESULTS_MARKER) ? JOB_LISTING_RESULTS_MARKER : renderedJobListingSection;
  return template.replace(slot, () => content);
}

export function injectCategorySeo(template, category, origin) {
  const canonical = new URL('/job-listings?category=' + encodeURIComponent(category), origin).href;
  const title = category + ' Jobs | Find Open Positions on ZyncJobs';
  const description = 'Explore open ' + category + ' jobs on ZyncJobs. Browse employers, locations and opportunities, and apply for roles that match your skills.';
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: new URL('/', origin).href },
      { '@type': 'ListItem', position: 2, name: 'Jobs', item: new URL('/job-listings', origin).href },
      { '@type': 'ListItem', position: 3, name: category + ' jobs', item: canonical },
    ],
  };
  const metadata = [
    '<title>' + escapeHtml(title) + '</title>',
    '<meta name="description" content="' + escapeHtml(description) + '">',
    '<link rel="canonical" href="' + escapeHtml(canonical) + '">',
    ...['og', 'twitter'].flatMap(namespace => [
      ['title', title], ['description', description], ['url', canonical],
    ].map(([key, value]) => '<meta ' + (namespace === 'og' ? 'property' : 'name') +
      '="' + namespace + ':' + key + '" content="' + escapeHtml(value) + '">')),
    '<script type="application/ld+json">' + JSON.stringify(breadcrumb).replace(/</g, '\\u003c') + '</script>',
  ].join('\n');

  return template
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b(?=[^>]*\b(?:name|property)=["'](?:description|og:title|og:description|og:url|twitter:title|twitter:description|twitter:url)["'])[^>]*>/gi, '')
    .replace(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/gi, '')
    .replace(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi, (script, json) => {
      try { return JSON.parse(json)['@type'] === 'BreadcrumbList' ? '' : script; }
      catch { return script; }
    })
    .replace(/<\/head>/i, () => metadata + '\n</head>');
}
