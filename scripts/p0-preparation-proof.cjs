const fs=require('fs'),path=require('path'),assert=require('assert/strict');
const {chromium}=require('../storage/p0-browser/node_modules/playwright');
(async()=>{
 const b=await chromium.launch({headless:true,executablePath:'C:/Users/buiduchieu/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe'});
 try{
 const p=await b.newPage({viewport:{width:1440,height:1100}});p.setDefaultTimeout(120000);const actions=[];
 p.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/actions/'))actions.push(r.url());});
 await p.goto(process.argv[2]||'http://127.0.0.1:6418');
 await p.waitForFunction(()=>state.configHydrated&&state.server.workerAlive);
 await p.locator('#tab-monitor').click();await p.locator('#mon-btn-start').click();
 await p.waitForFunction(()=>state.activeTab==='setup'&&state.server.preparing&&state.plan&&state.previewToken&&state.draft.optimizerMode==='v3_quality_guided');
 const proof=await p.evaluate(()=>({tab:state.activeTab,currentSession:state.server.currentSession,preparing:state.server.preparing,progress:state.server.liveStatus.progress,v3:state.server.liveStatus.v3Insights,orca:state.server.liveStatus.activeOrcaProcesses,lifetime:state.server.lifetimeWorkspace.totalAccumulatedExperiments,image:state.server.runtimeImageId,engine:state.server.liveStatus.engineVersion,optimizer:state.draft.optimizerMode,vpqe:state.draft.vpqeMode,models:state.plan.selectionSummary.selectedModelCount,cells:state.plan.executionBudget.compatibleCellsCount}));
 assert.equal(proof.tab,'setup');assert.equal(proof.currentSession,null);assert.equal(proof.orca,0);assert.equal(proof.optimizer,'v3_quality_guided');assert.equal(proof.vpqe,'standard');assert.equal(proof.models,0);assert.equal(proof.cells,0);assert.equal(proof.v3,null);
 for(const key of ['targetAttempts','committedAttempts','runNewAttempts','baselineCommittedAtRunStart'])assert.equal(proof.progress[key],0);
 assert(!actions.some(a=>a.endsWith('/start')||a.endsWith('/resume')));
 const out=path.resolve(__dirname,'../storage/p0-new-session-final',process.argv[3]||'final-image-preparation.json');
 fs.writeFileSync(out,JSON.stringify({...proof,actions},null,2));await p.screenshot({path:out.replace('.json','.png'),fullPage:true});console.log(JSON.stringify(proof));
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
