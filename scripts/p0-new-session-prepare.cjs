const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {DatabaseSync}=require('node:sqlite');
const base=path.resolve(__dirname,'../storage',process.argv[2]||'p0-new-session'),src='D:/offline-lab-data/workspace';
if(fs.existsSync(base))throw Error('Acceptance destination already exists');
fs.mkdirSync(base,{recursive:true});
fs.cpSync(src,path.join(base,'workspace'),{recursive:true,filter:p=>!p.endsWith('.sqlite')&&!p.endsWith('.sqlite-wal')&&!p.endsWith('.sqlite-shm')&&path.basename(p)!=='.control'});
const facts=[];
for(const c of fs.readdirSync(path.join(src,'contexts'))){
 const file=path.join(src,'contexts',c,'lab-state.sqlite');if(!fs.existsSync(file))continue;
 const db=new DatabaseSync(file,{readOnly:true});
 try{
  const rows=db.prepare('SELECT experiment_id,record_json FROM experiment_records ORDER BY experiment_id').all();
  const active=db.prepare('SELECT batch_id FROM batch_state ORDER BY created_at DESC LIMIT 1').get();
  const activeCount=Number(db.prepare('SELECT count(*) n FROM experiment_records WHERE batch_id=?').get(active.batch_id).n);
  facts.push({context:c,total:rows.length,activeCount,records:rows.map(r=>({id:r.experiment_id,hash:crypto.createHash('sha256').update(r.record_json).digest('hex')}))});
  db.prepare('VACUUM INTO ?').run(path.join(base,'workspace/contexts',c,'lab-state.sqlite'));
 }finally{db.close()}
}
fs.writeFileSync(path.join(base,'historical-integrity.json'),JSON.stringify(facts,null,2));
const old=path.resolve(__dirname,'../storage/p0-dashboard-validation');
fs.cpSync(path.join(old,'models'),path.join(base,'models'),{recursive:true});
const cfg=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../offline-lab/lab-config.json')));
cfg.optimizerMode='v2_legacy';cfg.vpqeMode='off';cfg.performanceMode='manual';cfg.concurrency=1;cfg.threadsPerJob=2;
cfg.multiContextMatrix.concurrency=1;cfg.multiContextMatrix.threadsPerJob=2;
fs.writeFileSync(path.join(base,'lab-config.json'),JSON.stringify(cfg,null,2));
for(const d of ['results','slicer-tmp','image'])fs.mkdirSync(path.join(base,d),{recursive:true});
fs.cpSync(path.resolve(__dirname,'../dist'),path.join(base,'image/dist'),{recursive:true});
fs.cpSync(path.resolve(__dirname,'../../offline-lab/ui'),path.join(base,'image/ui'),{recursive:true});
fs.writeFileSync(path.join(base,'image/Dockerfile'),'FROM printfarm-offline-lab:p0-base-b0f8558\nCOPY dist /app/dist\nCOPY ui /app/offline-lab-ui\n');
let compose=fs.readFileSync(path.join(old,'compose.yml'),'utf8').replaceAll('printfarm-offline-lab:p0-audit','printfarm-offline-lab:p0-new-session').replaceAll('printfarm-p0-audit','printfarm-p0-new-session').replaceAll('./workspace-acceptance:','./workspace:');
fs.writeFileSync(path.join(base,'compose.yml'),compose);
console.log(JSON.stringify({base,records:facts.reduce((n,c)=>n+c.total,0),activeBatchRecords:facts.reduce((n,c)=>n+c.activeCount,0),hidden:facts.filter(c=>c.total!==c.activeCount).map(({context,total,activeCount})=>({context,total,activeCount}))}));
