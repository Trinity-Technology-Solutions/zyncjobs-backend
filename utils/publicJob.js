const publicJobFields = [
  'id', '_id', 'slug', 'positionId', 'jobTitle', 'title', 'company', 'companyId',
  'companyLogo', 'jobHeaderImage', 'location', 'country', 'latitude', 'longitude',
  'jobType', 'workSetting', 'locationType', 'description', 'jobDescription',
  'requirements', 'responsibilities', 'skills', 'goodToHaveSkills', 'jobCategory', 'category',
  'languages', 'experienceRange', 'experienceLevel', 'nationalityRestriction',
  'salary', 'salaryMin', 'salaryMax', 'currency', 'payRate', 'payType', 'urgentNote',
  'applicationDeadline', 'createdAt', 'updatedAt', 'lastRefreshedAt', 'originalPostedAt',
  'isActive', 'status', 'companyTagline', 'jobCode', 'score', 'similarity', 'distance', 'matchScore',
];
const copyFields = ['description', 'jobDescription', 'requirements', 'responsibilities', 'urgentNote'];

function removeContactEmails(value) {
  return value
    .replace(/\s+href\s*=\s*(?:"mailto:[^"]*"|'mailto:[^']*'|mailto:[^\s>]+)/gi, '')
    .replace(/[\w.!#$%&'*+/=?^\x60{|}~-]+(?:@|&#0*64;|&#x0*40;|&commat;)[\w.-]+\.[a-z]{2,}/gi, '');
}

export function toPublicJob(job) {
  const source = typeof job.toJSON === 'function' ? job.toJSON() : job;
  const result = Object.fromEntries(publicJobFields
    .filter(key => Object.hasOwn(source, key))
    .map(key => [key, source[key]]));
  for (const field of copyFields) {
    if (typeof result[field] === 'string') result[field] = removeContactEmails(result[field]);
  }
  const openings = Number(source.postingDetails?.numberOfPeople);
  if (Number.isSafeInteger(openings) && openings > 0) {
    result.postingDetails = { numberOfPeople: openings };
  }
  return result;
}

function plainText(value) {
  return String(value || '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function trimAtWord(text, limit) {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1);
  const boundary = text[limit - 1]?.match(/\s/) ? prefix.length : prefix.lastIndexOf(' ');
  return prefix.slice(0, Math.max(0, boundary)).trimEnd() + '\u2026';
}

export function buildPublicJobSeo(job) {
  const jobTitle = plainText(job.jobTitle || job.title) || 'Job opportunity';
  const company = plainText(job.company) || 'ZyncJobs';
  const location = plainText(job.location);
  const locationPhrase = location ? ' in ' + location : '';
  const jobType = plainText(Array.isArray(job.jobType) ? job.jobType.join(', ') : job.jobType);
  const workSetting = plainText(job.workSetting || job.locationType);
  const experience = plainText(job.experienceRange);
  const details = [jobType, workSetting, experience].filter(Boolean).join(', ');
  const description = 'Apply for the ' + jobTitle + ' role at ' + company + locationPhrase + '.' + (details ? ' ' + details + '.' : '');
  return { title: jobTitle + locationPhrase + ' | ' + company, description: trimAtWord(description, 160) };
}
