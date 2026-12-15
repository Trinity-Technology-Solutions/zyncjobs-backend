import { validateTrackerRecruitmentFields } from './trackerRecruitmentFields.js';

const missing = /^(?:unknown|n\/?a|none|null|undefined|not (?:found|available|provided)|resume|curriculum vitae|cv)$/i;
const roleWords = /\b(?:developer|engineer|analyst|manager|architect|consultant|director|lead|officer|executive|specialist|associate|coordinator|administrator|admin|recruiter|designer|tester|technician|operator|accountant|auditor|teacher|professor|researcher|scientist|chemist|nurse|doctor|physician|surgeon|dentist|lawyer|advocate|attorney|pharmacist|therapist|intern|trainee|apprentice|assistant|supervisor|president|head|chef|cook|driver|mechanic|electrician|plumber|welder|representative|salesperson|clerk|cashier|banker|writer|editor|journalist|engineer|ceo|cto|cfo|qa|sre)\b/i;
const prose = /\b(?:with a|track record|responsible for|worked on|looking for|seeking|passionate|experienced in|experience in|proficient in|skilled in|i am|my|delivering|publishing)\b/i;
const sectionHeading = /\b(?:work experience|professional summary|career objective|contact details|education|curriculum vitae)\b/i;
// PDF/OCR output often includes non-breaking or zero-width characters. Remove
// them before evidence matching, but preserve line boundaries for header logic.
const normalizeSourceText = value => String(value || '').normalize('NFKC')
  .replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/\u00A0/g, ' ');
const sourceEmails = source => (String(source || '').match(/[\w.+-]+\s*@\s*[\w-]+(?:\s*\.\s*[\w-]+)+/g) || [])
  .map(value => value.replace(/\s+/g, '').toLowerCase());
// Evaluate each PDF/OCR line independently. Matching across newlines can join
// employment/education dates into a fake "phone" number.
const sourcePhones = source => {
  const lines = String(source || '').split(/\r?\n/);
  return lines.flatMap((line, index) => {
    // Never consider publication identifiers (ISBN/ISSN/DOI/conference IDs)
    // as contact numbers, even if their punctuation resembles a phone number.
    if (/\b(?:isbn|issn|doi|publication|conference)\b/i.test(line)) return [];
    // OCR can wrap a labelled phone number across two lines. Join only that
    // explicit contact line with its immediate continuation; never join normal
    // resume lines, which is how employment dates become false phones.
    const candidate = /\b(?:phone|mobile|contact|tel(?:ephone)?)\b/i.test(line) ? `${line} ${lines[index + 1] || ''}` : line;
    return candidate.match(/\+?\d[\d \t().-]{6,}\d/g) || [];
  }).map(value => value.replace(/\s+/g, ' ').trim());
};
export function cleanResumeField(value, kind) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || missing.test(raw)) return '';
  const v = raw.replace(/\s+/g, ' ');
  if (kind === 'url') { try { return ['http:', 'https:'].includes(new URL(raw).protocol) ? raw : ''; } catch { return ''; } }
  if (kind === 'summary') return v.length <= 4000 ? v : v.slice(0, 4000);
  if (/\r|\n/.test(raw) || v.length > 120 || prose.test(v) || sectionHeading.test(v)) return '';
  if (kind === 'name') return /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(v) && v.split(' ').length <= 8 && !roleWords.test(v) && !/\b(?:email|phone|skills|profile|summary|objective|address)\b/i.test(v) ? v : '';
  if (kind === 'email') return /^[^\s@]+@(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(v) ? v.toLowerCase() : '';
  if (kind === 'phone') {
    const digits = v.replace(/\D/g, '');
    const isbnLike = /^(?:97[89])[- ]\d[- ]\d{3,5}[- ]\d{4,7}[- ]\d$/.test(v);
    return /^\+?[\d ().-]+$/.test(v) && digits.length >= 7 && digits.length <= 15 && !isbnLike && !/^\d{4}\s*[-/]\s*\d{4}$/.test(v) && !/^(\d)\1+$/.test(digits) && !/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(v) && !/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(v) && !/\b(?:19|20)\d{2}\b/.test(v) ? v : '';
  }
  if (kind === 'degree') return /\b(?:bachelor|master|doctorate|ph\.?d|diploma|associate(?:'s)?(?:\s+degree|\s+of)?|b\.?tech|m\.?tech|b\.?eng|m\.?eng|b\.?e|m\.?e|b\.?sc|m\.?sc|b\.?s|m\.?s|b\.?a|m\.?a|b\.?com|m\.?com|mba|bba|mca|bca|mbbs|bds|hsc|sslc|ssc|secondary|10th|12th)\b/i.test(v) && (!roleWords.test(v) || /\bassociate(?:'s)?\s+(?:degree|of)\b/i.test(v)) ? v : '';
  if (kind === 'skill' && roleWords.test(v)) return '';
  if (kind === 'jobTitle') return v.length <= 100 && v.split(' ').length <= 12 && !/^[\W\d]|[@\d;,:|!?]/.test(v) && roleWords.test(v) ? v : '';
  if (kind === 'dob') {
    const match = v.match(/^(\d{4})-(\d{2})-(\d{2})$/) || v.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
    if (!match) return '';
    const iso = match[1].length === 4 ? `${match[1]}-${match[2]}-${match[3]}` : `${match[3]}-${match[2]}-${match[1]}`;
    const date = new Date(`${iso}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso && date.getTime() <= Date.now() ? v : '';
  }
  if (kind === 'gender') return /^(male|female|non-binary|other)$/i.test(v) ? v : '';
  if (kind === 'date' && /^\d{1,2}\/\d{4}\s+to\s+(?:current|present|\d{1,2}\/\d{4})$/i.test(v)) return v;
  if (kind === 'date' && /^\d{4}\s*[-–]\s*\d{4}$/.test(v)) return v;
  if (kind === 'date') return /^(?:present|current|now|\d{4}|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|\d{1,2}[-/]\d{4}|[a-z]{3,9}[ ,]+\d{4})(?:\s*[-–]\s*(?:present|current|now|\d{4}|[a-z]{3,9}[ ,]+\d{4}))?$/i.test(v) ? v : '';
  if (/@|https?:\/\/|\b(?:phone|email|mobile)\b/i.test(v)) return '';
  if (kind === 'location') return !roleWords.test(v) && v.length <= 255 && !/^[\d .(),+-]+$/.test(v) && !/\b(?:contact(?:\s*(?:no|number))?|phone|mobile|tel(?:ephone)?|email|e-mail|dob|date\s+of\s+birth)\b/i.test(v) && !/\+?\d(?:[\s().-]*\d){6,}/.test(v) ? v : '';
  if (kind === 'country') return !roleWords.test(v) && v.length <= 100 && !/\d/.test(v) ? v : '';
  if (kind === 'company') return v.length <= 120 ? v : '';
  return v.length <= 100 && v.split(' ').length <= 10 ? v : '';
}
const normalized = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
export function resumeEvidence(value, source, kind) {
  if (!value || !source) return false;
  // Resume headers frequently use dots instead of spaces (for example
  // "HEMAMALINI.R" while the parser returns "Hemamalini R"). Treat those
  // punctuation-only variants as the same name, but only when the complete
  // header line matches.
  if (kind === 'name') {
    const compact = input => normalized(input).replace(/[.\s'-]/g, '');
    const expected = compact(value);
    if (expected && String(source).split(/\r?\n/).some(line => compact(line) === expected)) return true;
  }
  if (kind === 'degree' && value.toUpperCase() === 'HSC') return /\b(?:HSC|higher secondary|12th)\b/i.test(source);
  if (kind === 'degree' && value.toUpperCase() === 'SSLC') return /\b(?:SSLC|secondary school|10th)\b/i.test(source);
  if (kind === 'email') return sourceEmails(source).includes(value.toLowerCase());
  if (kind === 'date') return normalized(source).replace(/\s/g, '').includes(normalized(value).replace(/\s/g, ''));
  if (kind === 'phone') return source.replace(/\D/g, '').includes(value.replace(/\D/g, ''));
  const escaped = normalized(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(normalized(source));
}

const employmentHeading = /^(?:work experience|professional experience|experience|employment(?: history)?|work history|career history)$/i;
const projectsHeading = /^(?:(?:(?:key|selected|personal|academic|technical|professional) )?projects?|project experience|project work)$/i;
const otherHeading = /^(?:(?:technical |core |soft )?skills|education(?: details)?|languages|internships?(?:\s+(?:experience|training|history))?|industrial training|summary|professional summary|career objective|contact(?: information| details)?|references|interests|declaration|additional information)$/i;
const accomplishmentHeading = /^(certifications?|certificates?|licenses?|awards?|honou?rs?|recognitions?|(?:academic )?achievements?|accomplishments?|competitions?|hackathons?|workshops?|publications?|conferences?|research papers?)(?:\s*(?:,|\/|&|\band\b)\s*(?:certifications?|certificates?|licenses?|awards?|honou?rs?|recognitions?|(?:academic )?achievements?|accomplishments?|competitions?|hackathons?|workshops?|publications?|conferences?|research papers?))*$/i;
const headingText = line => line.trim().replace(/^[#*\s]+|[:*\s]+$/g, '');
export const isProjectHeading = line => projectsHeading.test(headingText(line));
export const isResumeSectionBoundary = line => {
  const text = headingText(line);
  return employmentHeading.test(text) || projectsHeading.test(text) || otherHeading.test(text) || accomplishmentHeading.test(text);
};

function accomplishmentType(text) {
  if (/^(?:certificat|license)/i.test(text)) return 'certifications';
  if (/^(?:award|honou?r|recognition)/i.test(text)) return 'awards';
  if (/^(?:competition|hackathon)/i.test(text)) return 'competitions';
  if (/^workshop/i.test(text)) return 'workshops';
  if (/^(?:publication|conference|research paper)/i.test(text)) return 'publications';
  return 'academicAchievements';
}

function verifyProjectSections(data, lines) {
  const sources = new Map();
  const sections = new Map();
  let section = '';
  for (const line of lines) {
    const heading = headingText(line);
    if (isProjectHeading(line)) section = 'projects';
    else if (accomplishmentHeading.test(heading)) {
      const kinds = new Set(heading.split(/,|\/|&|\band\b/i).map(part => accomplishmentType(part.trim())));
      section = kinds.size === 1 ? accomplishmentType(heading) : 'mixed';
    } else if (isResumeSectionBoundary(line)) section = '';
    else {
      const labelled = heading.match(/^(certifications?|certificates?|awards?|competitions?|hackathons?|workshops?|publications?)\s*:\s*(.+)$/i);
      const kind = labelled ? accomplishmentType(labelled[1]) : section;
      const value = (labelled?.[2] || heading).replace(/^[\u2022??-]\s*/, '').trim();
      if (!value) continue;
      const rows = sources.get(kind) || [];
      rows.push(value);
      sources.set(kind, rows);
      if (labelled || (kind && kind !== 'projects' && kind !== 'mixed')) {
        const entries = sections.get(kind) || [];
        entries.push(...(labelled ? value.split(/;\s*/) : [value]));
        sections.set(kind, entries);
      } else if (kind === 'mixed' && /\b(?:finalist|hackathon|competition|makeathon)\b/i.test(value)) {
        const entries = sections.get('competitions') || [];
        entries.push(value);
        sections.set('competitions', entries);
      }
    }
  }

  for (const [kind, entries] of sections) {
    const list = data[kind];
    if (kind === 'publications') {
      const publicationText = normalizeSectionText(entries.join(' '));
      const verified = list.filter(item => item.name && containsSectionIdentity(publicationText, normalizeSectionText(item.name)))
        .map(item => {
          const descriptions = item.descriptions.filter(value => containsSectionIdentity(publicationText, normalizeSectionText(value)));
          return { ...item, descriptions, description: descriptions.join('\n') };
        });
      data[kind] = verified.length ? verified : [{
        name: entries[0],
        description: entries.slice(1).join(' '),
        descriptions: entries.length > 1 ? [entries.slice(1).join(' ')] : [],
      }];
      continue;
    }
    for (const entry of entries) {
      if (entry.length > 250 || /^(?:publication link|https?:\/\/)/i.test(entry)) continue;
      let name = entry;
      let provider = '';
      if (kind === 'certifications') [name, provider = ''] = entry.split(/\s+[-\u2013\u2014|]\s+/, 2);
      const identity = normalizeSectionText(name);
      if (identity && !list.some(item => normalizeSectionText(item.name || '') === identity)) {
        list.push({ name, ...(provider && { provider }), description: '', descriptions: [] });
      }
    }
  }

  const projectSource = normalizeSectionText((sources.get('projects') || []).join(' '));
  const otherSources = [...sources.entries()].filter(([kind]) => kind && kind !== 'projects')
    .map(([, rows]) => normalizeSectionText(rows.join(' ')));
  const identity = item => normalizeSectionText(item.name || '');
  const contactNames = [data.name, data.title, ...data.workExperiences.map(item => item.jobTitle || item.title)]
    .filter(Boolean).map(normalizeSectionText);
  const seen = new Set();
  data.projects = data.projects.filter(item => {
    const name = item.name || '';
    const key = identity(item);
    if (!key || seen.has(key) || isResumeSectionBoundary(name) || contactNames.includes(key) ||
        /^(?:publication\s*link\s*:|https?:\/\/|(?:www\.)?linkedin\.com\/)/i.test(name) ||
        /\|.*\|/.test(name)) return false;
    if (!containsSectionIdentity(projectSource, key) && otherSources.some(source => containsSectionIdentity(source, key))) return false;
    seen.add(key);
    return true;
  });
}

const bullet = /^\s*[•*–—-]\s/;
const normalizeSectionText = value => value.normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const containsSectionIdentity = (source, value) => Boolean(value && ` ${source} `.includes(` ${value} `));

function verifyEmploymentSections(data, lines) {
  const work = [];
  const projectLines = [];
  let section = null;
  let hasEmploymentHeading = false;
  for (const line of lines) {
    const heading = line.trim().replace(/[:\s]+$/, '');
    if (employmentHeading.test(heading)) {
      hasEmploymentHeading = true;
      section = 'employment';
    } else if (projectsHeading.test(heading)) {
      section = 'projects';
    } else if (isResumeSectionBoundary(heading)) {
      section = null;
    } else if (section === 'employment') {
      work.push(line);
    } else if (section === 'projects') {
      projectLines.push(line);
    }
  }
  const workText = normalizeSectionText(work.filter(line => !bullet.test(line)).join(' '));
  if (!workText && !projectLines.length) return;
  const warnings = new Set(Array.isArray(data.parserWarnings) ? data.parserWarnings : []);
  data.workExperiences = data.workExperiences.filter(entry => {
    const identity = normalizeSectionText(entry.company || entry.jobTitle || entry.title || entry.role || '');
    if (!identity || containsSectionIdentity(workText, identity)) return true;

    const project = projectLines
      .filter(line => !bullet.test(line))
      .map(line => line.trim().replace(/\s+(?:current|present)$/i, ''))
      .find(line => {
        const title = normalizeSectionText(line);
        return title === identity || (title.startsWith(identity + ' ') && /\s[-–—:]\s|:\s/.test(line));
      });
    if (project && (hasEmploymentHeading || !lines.some(line => !projectLines.includes(line) && containsSectionIdentity(normalizeSectionText(line), identity)))) {
      const name = cleanResumeField(project, 'label');
      const existing = data.projects.find(item => [identity, normalizeSectionText(project)].includes(normalizeSectionText(item.name || '')));
      if (name && existing) existing.name = name;
      else if (name) data.projects.push({ name, descriptions: [], description: '' });
      warnings.add('A project was kept in Projects instead of Employment.');
      return false;
    }
    if (hasEmploymentHeading && workText) {
      warnings.add('An employment entry could not be verified from the Work Experience section.');
      return false;
    }
    return true;
  });
  if (warnings.size) data.parserWarnings = [...warnings];
}

export function validateResumeFields(input, source) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
  const sourceText = normalizeSourceText(source);
  const contact = data.personalInfo || data.personal_info || data.contact || {};
  const pick = (kind, values) => values.map(value => cleanResumeField(value, kind)).find(value => resumeEvidence(value, sourceText, kind)) || '';
  // A header name may be absent from the AI response when a PDF uses a
  // no-space dotted heading (for example "HEMAMALINI.R"). Restrict this
  // fallback to that unambiguous heading format so ordinary text cannot turn
  // into an invented candidate name.
  const headerNames = sourceText.split(/\r?\n/).slice(0, 20).flatMap((line, index) => {
    const trimmed = line.trim();
    const labelled = trimmed.match(/^(?:name|candidate name)\s*[:\-]\s*(.+)$/i);
    if (labelled) return [labelled[1].trim()];
    if (/^[\p{L}\p{M}]{2,}(?:\.[\p{L}\p{M}]+)+\.?$/u.test(trimmed)) return [trimmed];
    // LinkedIn exports and PDF resumes frequently render the candidate name
    // in uppercase. Allow that only at the top of the document and only for a
    // two-to-four word name, never for known section headings.
    const uppercaseName = index < 6 && trimmed === trimmed.toUpperCase() &&
      /^[\p{L}\p{M}][\p{L}\p{M}'-]*(?:\s+[\p{L}\p{M}][\p{L}\p{M}'-]*){1,3}$/u.test(trimmed) &&
      !/\b(?:professional|summary|experience|education|skills|projects|certifications|curriculum|profile)\b/i.test(trimmed);
    return uppercaseName ? [trimmed] : [];
  });
  // Some PDF extractors flatten a visual multi-line header into one text line:
  // "SHERINE P Ayanavaram, Chennai | ...". Recover only the leading all-caps
  // two-to-four word name, stopping before normal title-cased location/title
  // content. This remains source-grounded and does not use an LLM guess.
  const leadingHeader = sourceText.slice(0, 600).match(/^\s*([\p{Lu}][\p{Lu}'-]{1,}(?:\s+[\p{Lu}](?:[\p{Lu}'-]*|\.)){1,3})(?=\s+(?:[\p{Lu}][\p{Ll}]|[+@|,\d]|$))/u)?.[1];
  if (leadingHeader && !/\b(?:professional|summary|experience|education|skills|projects|certifications|curriculum|profile)\b/i.test(leadingHeader)) headerNames.push(leadingHeader);
  data.name = pick('name', [data.name, data.fullName, contact.name, contact.fullName, ...headerNames]);
  // Header contacts are source-backed and ordered before model output. This
  // prevents a later publication number/identifier from winning over the
  // candidate's actual contact details at the top of the resume.
  data.email = pick('email', [...sourceEmails(sourceText), data.email, data.emailAddress, contact.email]);
  data.phone = pick('phone', [...sourcePhones(sourceText), data.phone, data.phoneNumber, data.mobile, contact.phone]);
  for (const kind of ['location', 'country', 'dob', 'gender', 'currentCompany']) data[kind] = pick(kind === 'currentCompany' ? 'company' : kind, [data[kind]]);
  const collections = ['workExperiences', 'internships', 'educations', 'projects', 'certifications', 'awards', 'competitions', 'workshops', 'publications', 'academicAchievements'];
  const kinds = { jobTitle: 'jobTitle', title: 'jobTitle', role: 'jobTitle', company: 'company', school: 'company', institution: 'company', provider: 'company', degree: 'degree', name: 'label', location: 'location', startDate: 'date', endDate: 'date', date: 'date', issuedDate: 'date', expiryDate: 'date', gpa: 'label', score: 'label', credentialId: 'label', url: 'url', projectUrl: 'url', certificationUrl: 'url' };
  for (const collection of collections) data[collection] = Array.isArray(data[collection]) ? data[collection].map(raw => {
    const item = typeof raw === 'string' ? { name: raw } : raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    item.name ||= item.projectName || item.certificationName || item.certificateName || (['projects', 'certifications', 'awards', 'competitions', 'workshops', 'publications', 'academicAchievements'].includes(collection) ? item.title : '');
    item.company ||= item.companyName || item.organization || item.employer;
    item.jobTitle ||= item.designation || item.role;
    item.provider ||= item.issuer || item.issuingOrganization;
    item.startDate ||= item.start_date; item.endDate ||= item.end_date;
    item.issuedDate ||= item.issueDate || item.issue_date || item.year;
    item.expiryDate ||= item.expirationDate || item.expiry_date;
    item.credentialId ||= item.certificateId || item.completionId;
    item.url ||= item.link || item.credentialUrl;
    const result = {};
    for (const [key, kind] of Object.entries(kinds)) if (key in item) result[key] = pick(kind, [item[key]]);
    const descriptions = [Array.isArray(item.descriptions) && item.descriptions.length ? item.descriptions : item.description, item.details, item.responsibilities, item.highlights].flatMap(value => Array.isArray(value) ? value : [value]);
    result.descriptions = [...new Set(descriptions.filter(value => typeof value === 'string' && value.trim()).map(value => cleanResumeField(value, 'summary')).filter(Boolean))];
    result.description = result.descriptions.join('\n');
    if (Array.isArray(item.technologies)) result.technologies = item.technologies.map(value => pick('label', [value])).filter(Boolean);
    if (item.noExpiry === true && /no expiry|does not expire|lifetime/i.test(sourceText)) result.noExpiry = true;
    return result;
  }).filter(item => Object.entries(item).some(([key, value]) => !['description', 'descriptions'].includes(key) && typeof value === 'string' && value)) : [];
  verifyEmploymentSections(data, sourceText.split(/\r?\n|\f/));
  data.title = pick('jobTitle', [data.title, data.jobTitle, data.currentRole, data.current_role, data.profession, ...data.workExperiences.map(item => item.jobTitle || item.title || item.role), ...data.internships.map(item => item.jobTitle || item.title || item.role)]);
  data.jobTitle = data.title;
  verifyProjectSections(data, sourceText.split(/\r?\n|\f/));
  for (const key of ['skills', 'tools', 'softSkills', 'languages']) data[key] = Array.isArray(data[key]) ? [...new Set(data[key].map(value => pick(key === 'skills' ? 'skill' : 'label', [value])).filter(Boolean))] : [];
  for (const key of ['location', 'country', 'currentCompany']) if (data[key] && [data.name, data.title].some(value => value && normalized(value) === normalized(data[key]))) data[key] = '';
  data.summary = cleanResumeField(data.summary, 'summary');
  data.totalExperience = typeof data.totalExperience === 'number' && Number.isFinite(data.totalExperience) && data.totalExperience >= 0 && data.totalExperience <= 80 ? data.totalExperience : null;
  data.experience = typeof data.experience === 'string' && /^\d+(?:\.\d+)?\s*(?:years?|yrs?|months?|mos?)$/i.test(data.experience.trim()) ? data.experience.trim() : '';
  delete data.total_experience;
  // Remove unvalidated aliases so downstream consumers cannot recover rejected raw values.
  for (const key of ['fullName', 'emailAddress', 'phoneNumber', 'mobile', 'currentRole', 'current_role', 'profession', 'personalInfo', 'personal_info', 'contact']) delete data[key];
  return data;
}

// Validate user-edited tracker fields by type without requiring resume evidence for metadata.
export function validateTrackerFields(data) {
  const recruitmentError = validateTrackerRecruitmentFields(data);
  if (recruitmentError) return recruitmentError;
  const types = { candidateName: 'name', email: 'email', phone: 'phone' };
  for (const [field, kind] of Object.entries(types)) {
    if (!(field in data) || data[field] === '' || data[field] == null) continue;
    if (!cleanResumeField(data[field], kind)) return `Invalid ${field}: enter only a valid ${kind}.`;
  }
  for (const field of ['clientName', 'skillRole', 'source', 'rate']) {
    if (!(field in data) || data[field] === '' || data[field] == null) continue;
    const value = data[field];
    if (typeof value !== 'string' || value.length > (field === 'rate' ? 100 : 255) || /[\r\n]/.test(value) || prose.test(value) || sectionHeading.test(value)) return `Invalid ${field}: paragraphs and resume sections are not allowed.`;
  }
  if ('status' in data && !['', 'Submitted', 'Feedback', 'Shortlisted', 'Rejected', 'Duplicate', 'Screening', 'Not Relevant'].includes(data.status)) return 'Invalid submission status.';
  for (const field of ['date', 'interviewDate']) {
    if (!(field in data) || !data[field]) continue;
    const value = data[field];
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return `Invalid ${field}: use a valid calendar date.`;
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return `Invalid ${field}: use a valid calendar date.`;
  }
  return null;
}
