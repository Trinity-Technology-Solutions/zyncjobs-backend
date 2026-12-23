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

function descriptionBlocks(value) {
  return String(value || '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|li|h[1-6]|div|ul|ol|section|article)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .split(/\r?\n/)
    .map(plainText)
    .filter(Boolean);
}

function normalizedDescriptionBlock(value) {
  return plainText(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function sameDescriptionBlock(left, right) {
  const normalizedLeft = normalizedDescriptionBlock(left);
  const normalizedRight = normalizedDescriptionBlock(right);
  if (!normalizedLeft || !normalizedRight) return false;
  if (normalizedLeft === normalizedRight) return true;
  if (
    Math.min(normalizedLeft.length, normalizedRight.length) >= 60 &&
    (normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft))
  ) return true;

  const leftWords = new Set(normalizedLeft.split(' '));
  const rightWords = new Set(normalizedRight.split(' '));
  if (Math.min(leftWords.size, rightWords.size) < 5 || Math.abs(leftWords.size - rightWords.size) > 2) {
    return false;
  }
  const sharedWords = [...leftWords].filter(word => rightWords.has(word)).length;
  return sharedWords / Math.max(leftWords.size, rightWords.size) >= 0.85;
}

export function buildPublicJobDescriptionParts(job) {
  const descriptionParts = descriptionBlocks(job.description || job.jobDescription);
  const supplementalParts = [
    ...descriptionBlocks(job.responsibilities),
    ...descriptionBlocks(job.requirements),
  ];
  const usedSupplemental = new Set();

  const mergedParts = [];
  for (const part of descriptionParts) {
    if (mergedParts.some(existing => sameDescriptionBlock(existing, part))) continue;
    const matchIndex = supplementalParts.findIndex((supplemental, index) =>
      !usedSupplemental.has(index) && sameDescriptionBlock(part, supplemental));
    if (matchIndex === -1) {
      mergedParts.push(part);
      continue;
    }
    usedSupplemental.add(matchIndex);
    mergedParts.push(supplementalParts[matchIndex]);
  }

  for (let index = 0; index < supplementalParts.length; index++) {
    if (usedSupplemental.has(index)) continue;
    const part = supplementalParts[index];
    if (mergedParts.some(existing => sameDescriptionBlock(existing, part))) continue;
    const normalizedPart = normalizedDescriptionBlock(part);
    const normalizedMerged = normalizedDescriptionBlock(mergedParts.join(' '));
    if (normalizedPart.length >= 40 && normalizedMerged.includes(normalizedPart)) continue;
    mergedParts.push(part);
  }

  return mergedParts;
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
