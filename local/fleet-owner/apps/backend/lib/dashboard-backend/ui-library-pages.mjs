import { readFileSync,statSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync=promisify(execFile);
import { fileURLToPath } from 'node:url';

export const uiPagesPath = () => join(process.env.HOME ?? '', 'Library/Application Support/Fleet Ops/ui-library-coverage/site-health-pages.json');
import { validateUiPages,qualifyUiPages } from './ui-library-pages-core.mjs';
export { validateUiPages,qualifyUiPages };
export async function readUiPages(path=uiPagesPath()) {
  try {
    if(statSync(path).size>5*1024*1024)return null;
    const snapshot=validateUiPages(JSON.parse(readFileSync(path,'utf8')));
    const root=fileURLToPath(new URL('../../../../',import.meta.url));
    const git=async args=>(await execFileAsync('git',['-C',root,...args],{encoding:'utf8',timeout:5000})).stdout.trim();
    return qualifyUiPages(snapshot,{revision:await git(['rev-parse','HEAD']),dirty:!!(await git(['status','--porcelain','--untracked-files=normal','--','apps/web/src','apps/web/package.json','apps/web/pnpm-lock.yaml','apps/web/astro.config.mjs','apps/web/scripts/ui-source-audit.mjs']))});
  }
  catch { return null; }
}
