import { Op } from 'sequelize';
import Job from '../models/Job.js';
import { toPublicJob } from '../utils/publicJob.js';

export async function getPublicRelatedJobs(job) {
  if (!job.company) return [];
  const related = await Job.findAll({
    attributes: [
      'id', 'slug', 'jobTitle', 'title', 'company', 'companyLogo', 'location',
      'description', 'jobType', 'salaryMin', 'salaryMax', 'currency', 'createdAt',
    ],
    where: {
      company: job.company,
      isActive: true,
      status: 'approved',
      slug: { [Op.ne]: null },
      id: { [Op.ne]: job.id },
      [Op.or]: [{ applicationDeadline: null }, { applicationDeadline: { [Op.gte]: new Date() } }],
    },
    order: [['updatedAt', 'DESC'], ['id', 'ASC']],
    limit: 4,
  });
  return related.filter(item => item.slug && (item.jobTitle || item.title)).map(toPublicJob);
}
