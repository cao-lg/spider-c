import { examQuestions } from '../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../src/data/exam-questions-extra2.ts';
import { splitCheckPoints } from '../src/lib/check-points.ts';
const codes = [...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2].filter((q: any) => q.type === 'code') as any[];
console.log('code count', codes.length);
const hist: Record<number, number> = {};
for (const q of codes) { const n = splitCheckPoints(q.check).length; hist[n] = (hist[n] ?? 0) + 1; }
console.log('check points hist', hist);
console.log('--- sample ---');
console.log(codes[0].id, codes[0].check);
