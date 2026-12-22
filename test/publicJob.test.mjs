import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPublicJobSeo, toPublicJob } from '../utils/publicJob.js';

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
