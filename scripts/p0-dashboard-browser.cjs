const fs=require('node:fs'), path=require('node:path');
const {chromium}=require('../storage/p0-browser/node_modules/playwright');
const out=path.resolve(__dirname,'../storage/p0-dashboard-validation');
const finalRun=process.argv.includes('--final'), prefix=finalRun?'final-':'';
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'C:/Users/buiduchieu/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe'});
 const page=await browser.newPage({viewport:{width:1440,height:1100}});
 page.on('pageerror',e=>console.log('UI_ERROR',e.message));
 page.on('response',async r=>{if(r.url().includes('/api/')&&r.request().method()==='POST'){const data={url:r.url(),status:r.status(),request:r.request().postData(),response:await r.text()};fs.appendFileSync(path.join(out,'browser-network.ndjson'),JSON.stringify(data)+'\n')}});
 try{
  await page.goto('http://127.0.0.1:6417',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelector('#sel-optimizer-mode') && !document.querySelector('#btn-start-plan').disabled,{},{timeout:60000});
  await page.locator('#adv-details > summary').click();
  await page.locator('#sel-optimizer-mode').selectOption('v3_quality_guided');
  console.log('after optimizer',await page.evaluate(()=>({draft:state.draft.optimizerMode,value:document.querySelector('#sel-optimizer-mode').value,hydrated:state.configHydrated})));
  await page.locator('#sel-vpqe-mode').selectOption('standard');
  console.log('after vpqe',await page.evaluate(()=>({draft:state.draft.optimizerMode,vpqe:state.draft.vpqeMode,value:document.querySelector('#sel-optimizer-mode').value})));
  await page.locator('#btn-save-adv').click();
  await page.waitForFunction(()=>document.querySelector('#lbl-plan-sync').textContent.includes('3.1.0-progressive-quality'),{},{timeout:30000});
  await page.screenshot({path:path.join(out,prefix+'01-plan.png'),fullPage:true});
  await page.locator('#btn-start-plan').click();
  const start=Date.now();let lastLog=0, pauseRequested=false, resumed=false;
  while(Date.now()-start<20*60*1000){
   const state=await page.evaluate(()=>fetch('/api/state').then(r=>r.json()));
   fs.writeFileSync(path.join(out,prefix+'dashboard-state.json'),JSON.stringify(state,null,2));
   const session=state.currentSession;
   if(finalRun && !pauseRequested && session?.status==='running' && session.progress.newExecutions>=1 && await page.locator('#mon-btn-pause').isEnabled()){
    await page.locator('#mon-btn-pause').click();pauseRequested=true;console.log('Pause requested through Dashboard');
   }
   if(finalRun && pauseRequested && !resumed && session?.status==='paused'){
    fs.writeFileSync(path.join(out,'final-paused-session.json'),JSON.stringify(session,null,2));
    await page.screenshot({path:path.join(out,'final-paused.png'),fullPage:true});
    await page.locator('#mon-btn-resume').click();resumed=true;console.log('Resume requested through Dashboard');
   }
   if(Date.now()-lastLog>30000){console.log(JSON.stringify({status:session?.status,progress:session?.progress,v3:state.liveStatus?.v3Insights}));lastLog=Date.now();}
   if(session&&['failed','blocked','completed'].includes(session.status)){
    await page.screenshot({path:path.join(out,prefix+'02-session.png'),fullPage:true});
    if(session.status!=='completed')throw Error('Session '+session.status+': '+session.terminalReason);
    await page.locator('#mon-btn-export').click();
    console.log('Dashboard export requested',JSON.stringify({pauseRequested,resumed}));break;
   }
   await page.waitForTimeout(finalRun?200:2000);
  }
  await page.waitForTimeout(5000);
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
