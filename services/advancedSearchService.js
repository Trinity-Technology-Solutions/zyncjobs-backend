import { Op, cast, col, fn, where as sqlWhere } from 'sequelize';
import Job from '../models/Job.js';
import { haversineDistance } from '../utils/geocode.js';

const escapePattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordPattern = value => `(^|[^[:alnum:]])${escapePattern(value)}($|[^[:alnum:]])`;
const locationAliases = [
  ['bangalore', 'bengaluru'], ['chennai', 'madras'], ['hyderabad', 'hyd', 'hy'],
  ['gurgaon', 'gurugram'], ['muscat', 'musacat', 'muscut'], ['remote', 'wfh', 'work from home'],
];

export const advancedJobSearch = async (params = {}) => {
  const { query, location, category, jobType, workSetting, experienceLevel, salaryMin, salaryMax, skills,
    coordinates, radius, freshness, page = 1, limit = 20 } = params;

  const where = { isActive: true, status: 'approved', [Op.and]: [{ [Op.or]: [{ applicationDeadline: null }, { applicationDeadline: { [Op.gte]: new Date() } }] }] };

  // Empty filter arrays do not restrict public job searches.
  const freshnessValues = Array.isArray(freshness) ? freshness : freshness ? [freshness] : [];
  const freshnessDays = freshnessValues.map(value => ({ '24h': 1, '48h': 2, '7d': 7 }[value])).filter(Boolean);
  if (freshnessDays.length) where.createdAt = { [Op.gte]: new Date(Date.now() - Math.max(...freshnessDays) * 86400000) };

  if (typeof query === 'string' && query.trim()) {
    const patterns = query.split(/\s+OR\s+/).map(term => term.trim()).filter(Boolean).map(wordPattern);
    if (patterns.length) {
      where[Op.or] = patterns.flatMap(pattern => [
        { jobTitle: { [Op.iRegexp]: pattern } },
        { company: { [Op.iRegexp]: pattern } },
        { description: { [Op.iRegexp]: pattern } },
        sqlWhere(cast(col('skills'), 'text'), { [Op.iRegexp]: pattern }),
      ]);
    }
  }
  if (typeof location === 'string' && location.trim()) {
    for (const place of location.split(',').map(part => part.trim()).filter(Boolean)) {
      const aliases = locationAliases.find(group => group.includes(place.toLowerCase())) || [place];
      const matches = aliases.map(wordPattern).flatMap(pattern => [
        { location: { [Op.iRegexp]: pattern } },
        { country: { [Op.iRegexp]: pattern } },
      ]);
      if (aliases.includes('remote')) matches.push({ workSetting: 'Remote' });
      where[Op.and].push({ [Op.or]: matches });
    }
  }
  if (typeof category === 'string' && category.trim()) {
    where[Op.and].push(sqlWhere(fn('lower', fn('trim', col('jobCategory'))), category.trim().toLowerCase()));
  }
  if (workSetting) where.workSetting = workSetting;
  if (experienceLevel) where.experienceLevel = experienceLevel;
  if (salaryMin) where.salaryMax = { [Op.gte]: salaryMin };
  if (salaryMax) where.salaryMin = { [Op.lte]: salaryMax };
  
  if (jobType && (!Array.isArray(jobType) || jobType.length > 0)) {
    if (Array.isArray(jobType)) {
      where.jobType = { [Op.in]: jobType };
    } else {
      where.jobType = jobType;
    }
  }
  
  if (skills?.length) {
    where.skills = { [Op.overlap]: Array.isArray(skills) ? skills : [skills] };
  }

  // Radius search — fetch geocoded jobs and filter by Haversine distance
  if (coordinates && radius) {
    const [searchLon, searchLat] = coordinates;
    where.latitude = { [Op.ne]: null };
    where.longitude = { [Op.ne]: null };

    const allJobs = await Job.findAll({ where, order: [['createdAt', 'DESC']] });
    const nearby = allJobs.filter(job =>
      haversineDistance(searchLat, searchLon, job.latitude, job.longitude) <= radius
    );

    const total = nearby.length;
    const offset = (page - 1) * limit;
    const rows = nearby.slice(offset, offset + limit);
    return { jobs: rows, total, page, totalPages: Math.ceil(total / limit) };
  }

  const offset = (page - 1) * limit;
  
  try {
    const { count, rows } = await Job.findAndCountAll({ 
      where, 
      limit, 
      offset, 
      order: [['createdAt', 'DESC']] 
    });

    return { jobs: rows, total: count, page, totalPages: Math.ceil(count / limit) };
  } catch (error) {
    console.error('Advanced search error:', error);
    throw error;
  }
};

export const getSearchSuggestions = async (q, type = 'all') => {
  const where = {
    isActive: true,
    status: 'approved',
    [Op.or]: [{ applicationDeadline: null }, { applicationDeadline: { [Op.gte]: new Date() } }],
  };
  const suggestions = [];

  if (type === 'all' || type === 'title') {
    const jobs = await Job.findAll({ where: { ...where, jobTitle: { [Op.iLike]: `%${q}%` } }, attributes: ['jobTitle'], limit: 5 });
    suggestions.push(...jobs.map(j => ({ type: 'title', value: j.jobTitle })));
  }

  if (type === 'all' || type === 'company') {
    const jobs = await Job.findAll({ where: { ...where, company: { [Op.iLike]: `%${q}%` } }, attributes: ['company'], limit: 5 });
    suggestions.push(...jobs.map(j => ({ type: 'company', value: j.company })));
  }

  if (type === 'all' || type === 'location') {
    const jobs = await Job.findAll({ where: { ...where, location: { [Op.iLike]: `%${q}%` } }, attributes: ['location'], limit: 5 });
    suggestions.push(...jobs.map(j => ({ type: 'location', value: j.location })));
  }

  return suggestions;
};
