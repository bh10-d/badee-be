const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict');
const {DatabaseSync}=require('node:sqlite');
const base=path.resolve(__dirname,'../storage/p0-new-session-final');
const old=JSON.parse(fs.readFileSync(path.join(base,'historical-integrity.json')));
let preserved=0,total=0;const newRows=[];
for(const ctx of old){
 const db=new DatabaseSync(path.join(base,'workspace/contexts',ctx.context,'lab-state.sqlite'),{readOnly:true});
 try{
  const rows=db.prepare('SELECT experiment_id,record_json FROM experiment_records').all(),map=new Map(rows.map(r=>[r.experiment_id,r.record_json]));
  const ids=new Set(ctx.records.map(r=>r.id));total+=rows.length;
  for(const r of ctx.records){assert(map.has(r.id),'Missing '+r.id);assert.equal(crypto.createHash('sha256').update(map.get(r.id)).digest('hex'),r.hash);preserved++;}
  for(const r of rows)if(!ids.has(r.experiment_id))newRows.push(JSON.parse(r.record_json));
 }finally{db.close()}
}
for(const r of newRows){
 assert.equal(r.engineVersion,'OrcaSlicer 2.5.3');assert.equal(r.optimizerVersion,'3.1.0-progressive-quality');
 assert.equal(r.vpqeSummary.mode,'standard');assert.equal(r.vpqeSummary.surface.status,'complete_for_scope');assert.equal(r.vpqeSummary.support.status,'complete_for_scope');
}
assert.equal(preserved,474);assert(newRows.length>=3);
const result={preservedHistoricalIdsAndHashes:preserved,total,newRecords:newRows.length,newFacts:newRows.map(r=>({id:r.experimentId,optimizer:r.optimizerVersion,engine:r.engineVersion,vpqeMode:r.vpqeSummary.mode,lifecycle:r.lifecycleStatus,strategy:r.strategy}))};
fs.writeFileSync(path.join(base,'integrity-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
