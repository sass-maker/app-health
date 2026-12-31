import { readAdoption, refreshAdoption } from '../lib/dashboard-backend/adoption.mjs';
import { portfolioText } from '../lib/dashboard-backend/adoption-signals.mjs';
const data = process.argv.includes('--refresh') ? await refreshAdoption(true) :
  process.argv.includes('--ensure') ? await refreshAdoption() : readAdoption();
if (!data) throw new Error('Current local adoption aggregates unavailable');
console.log(process.argv.includes('--report') ? portfolioText(data) : JSON.stringify(data, null, 2));
