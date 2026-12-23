import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPublicJobAddress, buildPublicJobBaseSalary, buildPublicJobDescriptionParts, buildPublicJobSeo, toPublicJob } from '../utils/publicJob.js';

test('public job responses include role details and exclude recruiter and internal form data', () => {
  const raw = {
    id: 'job-id',
    jobTitle: 'IT Recruiter',
    company: 'Example Company',
    positionId: 'ROLE/26/001',
    employerId: 'internal-id',
    employerEmail: 'owner@example.test',
    postedBy: 'recruiter@example.test',
    postedByEmail: 'recruiter@example.test',
    assignedTo: 'assigned@example.test',
    description: '<p>Recruiter role</p><a href="mailto:recruiter@example.test">recruiter@example.test</a>',
    requirements: 'See HR&#64;example.test',
    postingDetails: { numberOfPeople: '3', recruiterEmail: 'recruiter@example.test', screeningQuestions: ['Internal question'] },
  };
  const publicJob = toPublicJob({ toJSON: () => raw });
  assert.equal(publicJob.jobTitle, 'IT Recruiter');
  assert.equal(publicJob.positionId, 'ROLE/26/001');
  assert.deepEqual(publicJob.postingDetails, { numberOfPeople: 3 });
  assert.doesNotMatch(JSON.stringify(publicJob), /example\.test|internal-id|assignedTo|postedBy|screeningQuestions|mailto:/i);
  assert.match(raw.description, /mailto:/);
});

test('metadata uses the same job-specific title and description for every delivery path', () => {
  const job = { jobTitle: 'India IT Recruiter', company: 'Example &amp; Company', location: 'Chennai', jobType: 'Full-time', workSetting: 'On-site', experienceRange: '1-2 years' };
  assert.deepEqual(buildPublicJobSeo(toPublicJob(job)), {
    title: 'India IT Recruiter in Chennai | Example & Company',
    description: 'Apply for the India IT Recruiter role at Example & Company in Chennai. Full-time, On-site, 1-2 years.',
  });
});

test('long descriptions stop at a word boundary', () => {
  const job = { jobTitle: 'Senior Engineer', company: 'Example Company', location: 'Chennai', experienceRange: 'specialized experience '.repeat(16) };
  const { description } = buildPublicJobSeo(job);
  const unbounded = 'Apply for the Senior Engineer role at Example Company in Chennai. ' + job.experienceRange.trim() + '.';
  assert.ok(description.length <= 160);
  assert.ok(description.endsWith('\u2026'));
  assert.equal(unbounded[description.length - 1], ' ');
});

test('job descriptions do not repeat responsibility and requirement blocks', () => {
  const responsibilities = 'Manage the full cycle: requirement understanding, sourcing, screening, interview scheduling, offer, and onboarding.';
  const requirements = 'Strong sourcing, screening, and closing skills.';
  const parts = buildPublicJobDescriptionParts({
    description: `<p>About the role.</p><h3>Responsibilities</h3><ul><li>${responsibilities}</li></ul><p>${responsibilities}</p><h3>Requirements</h3><ul><li>${requirements}</li></ul>`,
    responsibilities,
    requirements,
  });

  assert.equal(parts.filter(part => part === responsibilities).length, 1);
  assert.equal(parts.filter(part => part === requirements).length, 1);
});

test('structured job requirements replace near-duplicate typo blocks', () => {
  const correctRequirement = '4 to 5 years experience supporting senior management or a CEO.';
  const parts = buildPublicJobDescriptionParts({
    description: '<p>Job Specification</p><ul><li>to 5 years experience supporting senior management or a CEO.</li></ul>',
    requirements: correctRequirement,
  });

  assert.ok(parts.includes(correctRequirement));
  assert.ok(!parts.includes('to 5 years experience supporting senior management or a CEO.'));
});

test('unfinished possessive fragments are omitted when the full sentence is already present', () => {
  const parts = buildPublicJobDescriptionParts({
    description: '<p>Track CEO’s tasks, deadlines and follow-ups.</p>',
    responsibilities: 'Track CEO’s',
  });

  assert.deepEqual(parts, ['Track CEO’s tasks, deadlines and follow-ups.']);
});

test('monthly salary data is represented as JobPosting baseSalary', () => {
  assert.deepEqual(buildPublicJobBaseSalary({
    salaryMin: 30000,
    salaryMax: 30000,
    currency: 'INR',
    payRate: 'per month',
  }), {
    '@type': 'MonetaryAmount',
    currency: 'INR',
    value: {
      '@type': 'QuantitativeValue',
      value: 30000,
      unitText: 'MONTH',
    },
  });
});

test('baseSalary is omitted when a job has no disclosed amount', () => {
  assert.equal(buildPublicJobBaseSalary({
    currency: 'USD',
    payRate: 'per month',
    salary: { min: null, max: null, currency: 'USD' },
  }), null);
});

test('Indian Chennai jobs use ISO country and state region in their posting address', () => {
  assert.deepEqual(buildPublicJobAddress({ country: 'India', location: 'Saidapet, Chennai' }), {
    '@type': 'Place',
    address: {
      '@type': 'PostalAddress',
      addressLocality: 'Saidapet, Chennai',
      addressCountry: 'IN',
      addressRegion: 'Tamil Nadu',
    },
  });
});
