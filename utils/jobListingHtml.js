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
