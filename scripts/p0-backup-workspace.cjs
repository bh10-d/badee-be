const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const source=path.resolve(process.argv[2]),target=path.resolve(process.argv[3]),verify=process.argv.includes('--verify');
const allowed=path.resolve(__dirname,'../storage');
if(!target.startsWith(allowed+path.sep))throw Error('Backup destination must stay inside backend/storage');
fs.mkdirSync(target,{recursive:true});
const evidence=[];
for(const context of fs.readdirSync(path.join(source,'contexts'))){
 const file=path.join(source,'contexts',context,'lab-state.sqlite');if(!fs.existsSync(file))continue;
 const db=new DatabaseSync(file,{readOnly:true});
 try{
  const rows=db.prepare('SELECT experiment_id,record_json FROM experiment_records ORDER BY experiment_id').all();
  const digest=crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  evidence.push({context,records:rows.length,recordContentSha256:digest});
  if(!verify){const output=path.join(target,context+'.sqlite');if(fs.existsSync(output))throw Error('Backup already exists: '+output);db.prepare('VACUUM INTO ?').run(output);}
 }finally{db.close();}
}
if(verify){const before=JSON.parse(fs.readFileSync(path.join(target,'record-integrity.json')));if(JSON.stringify(before)!==JSON.stringify(evidence))throw Error('Historical record contents changed');}
else{
 fs.writeFileSync(path.join(target,'record-integrity.json'),JSON.stringify(evidence,null,2));
 for(const name of fs.readdirSync(source).filter(n=>n.endsWith('.json')))fs.copyFileSync(path.join(source,name),path.join(target,name));
}
console.log(JSON.stringify({mode:verify?'verified_unchanged':'backed_up',contexts:evidence.length,records:evidence.reduce((n,c)=>n+c.records,0),target}));
