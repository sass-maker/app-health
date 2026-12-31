import { readAdoption, refreshAdoption } from '../lib/dashboard-backend/adoption.mjs';
const data = process.argv.includes('--refresh') ? await refreshAdoption(true) : readAdoption();
if (!data) throw new Error('Current local adoption aggregates unavailable');
console.log(JSON.stringify(data, null, 2));
