import { conceptQuestions } from '../src/data/questions.ts';
import { examQuestions } from '../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../src/data/exam-questions-extra2.ts';
const all = [...conceptQuestions, ...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2] as any[];
console.log('total', all.length);
const cell: Record<string, number> = {};
for (const q of all) {
  const k = `${q.type} | ${q.level ?? '-'}`;
  cell[k] = (cell[k] ?? 0) + 1;
}
for (const k of Object.keys(cell).sort()) console.log(k, cell[k]);
console.log('--- by unit ---');
const u: Record<string, number> = {};
for (const q of all) u[q.unitId ?? '?'] = (u[q.unitId ?? '?'] ?? 0) + 1;
console.log(u);
console.log('--- code checks count ---');
const cc: Record<string, number> = {};
for (const q of all.filter((x) => x.type === 'code')) {
  const n = (q.check ? q.check.split(/PASS:/).length - 1 : 0);
  cc[n] = (cc[n] ?? 0) + 1;
}
console.log('PASS occurrences per code q:', cc);
