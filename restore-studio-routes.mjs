import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only touch the API's route registrations. Never replace a full route file.
const groups = [
  { anchor: ['post', '/public/studio-signing/decline'], routes: [
    ['post', '/public/studio-signing/draft', 'studioSubmitLimit,studio.publicDraft'],
    ['get', '/public/studio-signing/comments', 'studio.publicComments'],
    ['post', '/public/studio-signing/comments', 'studioSubmitLimit,studio.publicComments'],
  ] },
  { anchor: ['post', '/signing/inbox-v2/:id/decline'], routes: [
    ['post', '/signing/inbox-v2/:id/draft', 'studioSubmitLimit,studio.accountDraft'],
    ['get', '/signing/inbox-v2/:id/comments', 'studio.accountComments'],
    ['post', '/signing/inbox-v2/:id/comments', 'studioSubmitLimit,studio.accountComments'],
  ] },
  { anchor: ['get', '/document-studio/options'], routes: [
    ['get', '/document-studio/dashboard', 'studioDashboard.dashboard'],
    ['get', '/document-studio/dashboard/export', 'studioDashboard.exportDashboard'],
    ['get', '/document-studio/workspaces/:id/policy', 'studio.getWorkspacePolicy'],
    ['put', '/document-studio/workspaces/:id/policy', 'studio.workspacePolicy'],
    ['get', '/document-studio/envelopes/:id/duplicate', 'studio.duplicateAgreement'],
    ['get', '/document-studio/envelopes/:id/original', 'studio.originalAgreement'],
    ['patch', '/document-studio/envelopes/:id/signers/:signerId', 'studio.correctSigner'],
    ['get', '/document-studio/envelopes/:id/signers/:signerId/comments', 'studio.officeComments'],
    ['post', '/document-studio/envelopes/:id/signers/:signerId/comments', 'studioSubmitLimit,studio.officeComments'],
    ['put', '/document-studio/templates/:id', 'studioUpload.single("file"),studio.createTemplate'],
  ] },
];
const allRoutes = groups.flatMap(g => g.routes);
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const routePattern=(method,url)=>new RegExp('\\bapi\\s*\\.\\s*'+method+'\\s*\\(\\s*["\\\']'+escape(url)+'["\\\']\\s*,','g');
const routeMatches=(s, method,url)=>[...s.matchAll(routePattern(method,url))];
const routeLine=(method,url,handler)=>'api.'+method+'('+JSON.stringify(url)+','+handler+');';
const compact=s=>s.replace(/\s+/g,'').replace(/'/g,'"');
const exported=(source,name)=>new RegExp('\\bexport\\s+(?:(?:async\\s+)?function|const|let|var)\\s+'+name+'\\b').test(source);

export function restoreRoutes(source, studioSource, dashboardSource) {
  // Verify dependency availability before modifying anything.
  for (const [, , handler] of allRoutes) {
    const match=handler.match(/\b(studioDashboard|studio)\.(\w+)$/);
    if (!match || !exported(match[1]==='studioDashboard'?dashboardSource:studioSource,match[2]))
      throw new Error('Missing controller export: '+handler+'. Install the Professional V2 and SMS updates before rerunning.');
  }
  if (!/import\s+\*\s+as\s+studio\s+from\s+["']\.\.\/controllers\/studio\.controller\.js["']/.test(source))
    throw new Error('Studio import is not recognized; merge manually.');
  if (!/\bconst\s+studioSubmitLimit\s*=/.test(source)||!/\bconst\s+studioUpload\s*=/.test(source))
    throw new Error('Studio rate-limit/upload middleware is missing; merge manually.');
  const guard=/api\s*\.\s*use\s*\(\s*["']\/document-studio["']\s*,\s*studio\.studioAccess\s*\)/.exec(source);
  const auth=/api\s*\.\s*use\s*\(\s*requireAuth\s*\)/.exec(source);
  const csrf=/api\s*\.\s*use\s*\(\s*csrf\s*\)/.exec(source);
  const publicGuard=/api\s*\.\s*use\s*\(\s*["']\/public\/studio-signing["']\s*,\s*signingPublicLimit\s*,\s*signing\.publicOrigin\s*\)/.exec(source);
  if(!guard||!auth||!csrf||!publicGuard||csrf.index>=auth.index||auth.index>=guard.index||publicGuard.index>=csrf.index)
    throw new Error('Expected authentication, CSRF, workspace or public signing middleware order is missing. No changes written.');
  const newline=source.includes('\r\n')?'\r\n':'\n';
  let result=source, added=[];
  // Anchor against the original first, to ensure placement relative to existing security middleware.
  for(const g of groups) {
    const hits=routeMatches(source,...g.anchor);
    if(hits.length!==1) throw new Error('Expected exactly one anchor '+g.anchor.join(' '));
    const position=hits[0].index;
    if(g.anchor[1].startsWith('/public/') && !(position>publicGuard.index&&position<csrf.index)) throw new Error('Public signing anchor outside its middleware.');
    if(g.anchor[1].startsWith('/signing/') && position<=auth.index) throw new Error('Account signing anchor precedes authentication.');
    if(g.anchor[1].startsWith('/document-studio/') && position<=guard.index) throw new Error('Document Studio anchor precedes access guard.');
    const insert=[];
    for(const route of g.routes) {
      const [method,url,handler]=route;
      const hits=routeMatches(source,method,url);
      if(hits.length>1) throw new Error('Duplicate route already exists: '+method+' '+url);
      if(hits.length===1) {
        const end=source.indexOf(';',hits[0].index);
        const existing=compact(source.slice(hits[0].index,end+1));
        if(existing!==compact(routeLine(method,url,handler))) throw new Error('Existing route differs; review manually: '+method+' '+url);
        const idx=hits[0].index;
        if(url.startsWith('/public/')&&!(idx>publicGuard.index&&idx<csrf.index)||url.startsWith('/signing/')&&idx<=auth.index||url.startsWith('/document-studio/')&&idx<=guard.index) throw new Error('Existing route outside required middleware: '+url);
        continue;
      }
      insert.push(routeLine(method,url,handler));added.push(method.toUpperCase()+' '+url);
    }
    if(insert.length) {
      const hit=routeMatches(result,...g.anchor)[0];
      const end=result.indexOf(';',hit.index);
      if(end<0) throw new Error('Malformed anchor');
      result=result.slice(0,end+1)+newline+insert.join(newline)+result.slice(end+1);
    }
  }
  if (!/import\s+\*\s+as\s+studioDashboard\s+from\s+["']\.\.\/controllers\/studio-dashboard\.controller\.js["']/.test(result)) {
    if(/studio-dashboard\.controller\.js/.test(result)||/\b(?:const|let|var)\s+studioDashboard\b/.test(result)) throw new Error('Dashboard import uses a different alias; merge manually.');
    result='import * as studioDashboard from "../controllers/studio-dashboard.controller.js";'+newline+result;
  }
  return { result,added };
}

async function main() {
  const arg=process.argv.slice(2);
  const root=path.resolve(arg.find(a=>a!=='--dry-run')||'.');
  const dry=arg.includes('--dry-run');
  const routeFile=path.join(root,'src/routes/api.routes.js');
  const [source,studio,dashboard]=await Promise.all([fs.readFile(routeFile,'utf8'),fs.readFile(path.join(root,'src/controllers/studio.controller.js'),'utf8'),fs.readFile(path.join(root,'src/controllers/studio-dashboard.controller.js'),'utf8')]);
  for(const f of ['src/services/studio-access.service.js','src/services/studio-fields.service.js']) await fs.access(path.join(root,f));
  const {result,added}=restoreRoutes(source,studio,dashboard);
  console.log(added.length?added.join('\n'):'All 16 routes are already present.');
  if(dry){console.log('Dry run only: no files changed.');return;}
  if(result===source){console.log('No changes needed.');return;}
  const backup=routeFile+'.before-studio-repair-'+Date.now()+'.bak';
  await fs.copyFile(routeFile,backup,fs.constants.COPYFILE_EXCL);
  await fs.writeFile(routeFile,result);
  console.log('Updated '+routeFile+'; backup at '+backup);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(err=>{console.error(err.message);process.exitCode=1;});
