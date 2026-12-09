export function normalizeScreeningQuestions(input) {
  if (!Array.isArray(input) || input.length > 10) return null;
  const ids = new Set();
  const questions = [];
  for (const question of input) {
    if (!question || typeof question.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(question.id) ||
        ids.has(question.id) || typeof question.prompt !== 'string' || !question.prompt.trim() ||
        question.prompt.length > 250 || !['boolean', 'number', 'choice', 'text'].includes(question.type) ||
        typeof question.required !== 'boolean') return null;

    const { id, type, required } = question;
    const preferred = typeof question.preferred === 'string' ? question.preferred.trim() : '';
    const options = type === 'boolean' ? ['Yes', 'No'] : type === 'choice' ? question.options : undefined;
    if (options && (!Array.isArray(options) || options.length < 2 || options.length > 30 ||
        new Set(options).size !== options.length ||
        options.some(option => typeof option !== 'string' || !option.trim() || option.length > 250))) return null;
    if (type === 'choice' && !options) return null;
    if (preferred.length > 250 ||
        (preferred && type === 'number' && (!Number.isFinite(Number(preferred)) || Number(preferred) < 0)) ||
        (preferred && type === 'boolean' && !options.includes(preferred))) return null;

    ids.add(id);
    questions.push({ id, type, required, prompt: question.prompt.trim(), options, preferred });
  }
  return questions;
}

export function collectScreeningAnswers(questions, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const answers = [];
  for (const question of questions) {
    const raw = Object.hasOwn(input, question.id) ? input[question.id] : '';
    if (typeof raw !== 'string' || raw.length > 1000) return null;
    const answer = raw.trim();
    if (!answer && question.required) return null;
    if (answer && question.options && !question.options.includes(answer)) return null;
    if (answer && question.type === 'number' && (!Number.isFinite(Number(answer)) || Number(answer) < 0)) return null;
    const { id, prompt, preferred, type } = question;
    const meetsPreferred = answer && preferred
      ? type === 'number' ? Number(answer) >= Number(preferred) : answer.toLowerCase() === preferred.toLowerCase()
      : undefined;
    answers.push({ id, prompt, answer, preferred, meetsPreferred });
  }
  return answers;
}
