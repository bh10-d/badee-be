const fs=require('fs'),path=require('path'),assert=require('assert/strict');
const {chromium}=require('../storage/p0-browser/node_modules/playwright');
const out=path.resolve(__dirname,'../storage',process.env.P0_ACCEPTANCE_DIR||'p0-new-session');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'C:/Users/buiduchieu/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1100}});
 page.setDefaultTimeout(120000);
 const posts=[];page.on('response',async r=>{try{if(r.url().includes('/api/')&&r.request().method()==='POST'){const item={url:r.url(),status:r.status(),body:r.request().postData(),response:await r.text()};posts.push(item);fs.appendFileSync(path.join(out,'browser-posts.ndjson'),JSON.stringify(item)+'\n')}}catch{}});
 page.on('pageerror',e=>console.log('UI_ERROR',e.message));
 const state=()=>page.evaluate(()=>fetch('/api/state').then(r=>r.json()));
 try{
  await page.goto('http://127.0.0.1:6418');
  await page.waitForFunction(()=>state.configHydrated&&state.server.workerAlive);
  let s;
  const finish=process.argv.includes('--finish-stopped');
  const continuation=process.argv.includes('--continue-paused')||finish;
  if(!continuation){
  if(await page.locator('#sel-optimizer-mode').inputValue()!=='v2_legacy'){
   await page.locator('#adv-details > summary').click();
   await page.locator('#sel-optimizer-mode').selectOption('v2_legacy');
   await page.locator('#sel-vpqe-mode').selectOption('off');
   await page.locator('#btn-save-adv').click();
   await page.waitForFunction(()=>state.server.config.optimizerMode==='v2_legacy');
   await page.locator('#adv-details > summary').click();
  }
  s=await state();assert.equal(s.config.optimizerMode,'v2_legacy');assert.equal(s.config.vpqeMode,'off');assert.equal(s.lifetimeWorkspace.totalAccumulatedExperiments,474);
  await page.locator('#tab-monitor').click();await page.locator('#mon-btn-start').click();
  await page.waitForFunction(()=>state.server.preparing&&state.draft.optimizerMode==='v3_quality_guided'&&state.previewToken);
  assert.equal(await page.evaluate(()=>state.activeTab),'setup');
  s=await state();assert.equal(s.currentSession,null);assert.equal(s.liveStatus.progress.committedAttempts,0);assert.equal(s.liveStatus.activeOrcaProcesses,0);
  assert.equal(posts.filter(p=>p.url.endsWith('/api/actions/start')).length,0);
  assert.equal(await page.locator('#sel-vpqe-mode').inputValue(),'standard');
  await page.screenshot({path:path.join(out,'01-preparation.png'),fullPage:true});
  await page.locator('[data-manual-hash]').first().check();
  await page.locator('#mat-PETG').click();
  await page.locator('[data-pnozzle="elegoo:cc1|0.4"]').click();
  await page.locator('#adv-details > summary').click();
  await page.locator('#inp-adv-custom-budget').fill('6');
  await page.waitForFunction(()=>state.previewToken&&state.plan.executionBudget.compatibleCellsCount===1&&state.plan.executionBudget.effectiveAttemptsLimit===6);
  const preview=await page.evaluate(()=>({plan:state.plan,request:state.previewRequest,token:state.previewToken}));
  fs.writeFileSync(path.join(out,'verified-preview.json'),JSON.stringify(preview,null,2));
  await page.screenshot({path:path.join(out,'02-preview.png'),fullPage:true});
  await page.locator('#btn-start-plan').click();
  }else{await page.locator('#tab-monitor').click();}
  let paused=continuation,resumed=finish,stopped=finish,sessionId;
  const deadline=Date.now()+600000;
  while(Date.now()<deadline){
   s=await state();const cur=s.currentSession;
   if(cur&&cur.sessionId!=='sess_1797173806549_9f3fb0'){
    sessionId??=cur.sessionId;assert.equal(cur.sessionId,sessionId);
    if(!paused&&cur.status==='running'&&cur.progress.newExecutions>=1){await page.locator('#mon-btn-pause').click();paused=true;console.log('pause');}
    if(paused&&!resumed&&cur.status==='paused'){
     const check=await page.evaluate(()=>fetch('/api/actions/new-session',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status));assert.notEqual(check,200);
     fs.writeFileSync(path.join(out,'paused.json'),JSON.stringify(s,null,2));await page.locator('#mon-btn-resume').click();resumed=true;console.log('resume');
    }
    if(resumed&&!stopped&&cur.status==='running'&&cur.progress.newExecutions>=3){await page.locator('#mon-btn-stop').click();stopped=true;console.log('stop');}
    if(stopped&&cur.status==='stopped')break;
    if(['blocked','failed','completed'].includes(cur.status))throw Error('Unexpected terminal status '+cur.status+' '+cur.terminalReason);
   }
   await page.waitForTimeout(100);
  }
  assert(paused&&resumed&&stopped);assert.equal(s.currentSession.status,'stopped');
  assert.equal(s.currentSession.runtimeSettings.optimizerVersion,'3.1.0-progressive-quality');assert.equal(s.currentSession.runtimeSettings.vpqeMode,'standard');
  assert.equal(s.liveStatus.planProgress.completedCells,s.currentSession.progress.terminalCells);
  assert.equal(s.liveStatus.progress.targetAttempts,6);
  fs.writeFileSync(path.join(out,'stopped.json'),JSON.stringify(s,null,2));
  await page.screenshot({path:path.join(out,'03-stopped.png'),fullPage:true});
  await page.waitForFunction(()=>state.server.currentSession?.status==='stopped'&&state.server.liveStatus.workerState==='stopped'&&state.server.liveStatus.activeOrcaProcesses===0);
  await page.locator('#mon-btn-start').click();
  await page.waitForFunction(()=>state.server.preparing&&state.previewToken);
  s=await state();assert.equal(s.currentSession,null);assert.equal(s.liveStatus.activeOrcaProcesses,0);assert.equal(s.liveStatus.progress.committedAttempts,0);assert.equal(s.liveStatus.planProgress.totalPlannedCells,0);
  assert.equal(posts.filter(p=>p.url.endsWith('/api/actions/start')).length,continuation?0:1);
  await page.locator('#tab-monitor').click();await page.locator('#mon-btn-export').click();
  await page.waitForFunction(()=>state.server.exportedArchives.length>0,{},{timeout:60000});
  await page.locator('#tab-setup').click();await page.screenshot({path:path.join(out,'04-preparation-again.png'),fullPage:true});
  fs.writeFileSync(path.join(out,'acceptance.json'),JSON.stringify({sessionId,paused,resumed,stopped,startRequests:1,finalState:await state()},null,2));
  console.log('Browser acceptance passed',sessionId);
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
