const fs=require('node:fs'),base='backend/storage/p0-runtime-audit/';
const rows=JSON.parse(fs.readFileSync(base+'rows.json')),candidates=JSON.parse(fs.readFileSync(base+'candidates.json'));
const phases=[['previous','0000','2026-12-13'],['force_stopped','2026-12-13','2026-12-13T07:21:00'],['latest_before_pause','2026-12-13T07:21:00','2026-12-13T08:37:00'],['latest_resume','2026-12-13T08:37:00','9999']];
const by=(list,key)=>list.reduce((out,row)=>{const k=key(row);out[k]=(out[k]||0)+1;return out},{});
const result=phases.map(([phase,from,to])=>({phase,records:rows.filter(r=>r.createdAt>=from&&r.createdAt<to).length,byModel:by(rows.filter(r=>r.createdAt>=from&&r.createdAt<to),r=>r.modelHash),candidateUpdates:candidates.filter(r=>r.updated_at>=from&&r.updated_at<to).length,byCandidateModel:by(candidates.filter(r=>r.updated_at>=from&&r.updated_at<to),r=>r.model_hash)}));
fs.writeFileSync(base+'session-reconciliation.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
