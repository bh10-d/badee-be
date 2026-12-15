require('reflect-metadata');
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib'),crypto=require('node:crypto');
const {readPortableZipFile}=require('../dist/slicing-intelligence/offline-lab/portable-zip.util.js');
const {ResultPackageImporterService}=require('../dist/slicing-intelligence/offline-lab/result-package-importer.service.js');
const file=path.resolve(process.argv[2]);
const output=path.resolve(process.argv[3]||'backend/storage/p0-runtime-audit/package-validation.json');
(async()=>{
 const entries=readPortableZipFile(file), map=new Map(entries.map(e=>[e.name,e.data]));
 const rows=zlib.gunzipSync(map.get('experiments.jsonl.gz')).toString().trim().split(/\r?\n/).map(JSON.parse);
 const manifest=JSON.parse(map.get('manifest.json'));
 const store={byReproKey:new Map()};
 const importer=new ResultPackageImporterService();
 const imported=await importer.importResultPackage({resultZipPath:file,verifyDeterministicSplit:false},store);
 const repeat=await importer.importResultPackage({resultZipPath:file,verifyDeterministicSplit:false},store);
 const checksumLines=map.get('checksums.sha256').toString().trim().split(/\r?\n/);
 const invalidChecksums=checksumLines.filter(line=>{const [,hash,name]=line.match(/^([a-f0-9]{64})\s+\*?(.+)$/)||[];return !map.has(name)||crypto.createHash('sha256').update(map.get(name)).digest('hex')!==hash;});
 const facts=rows.map(r=>{
  const effective=map.has(`config-snapshots/${r.effectiveConfigHash}.json`)?JSON.parse(map.get(`config-snapshots/${r.effectiveConfigHash}.json`)):{};
  const vpqe=r.vpqeSummary||effective.vpqeSummary,ev=r.v3Evaluation||effective.v3Evaluation;
  return {id:r.experimentId,candidate:r.candidateId,parent:r.parentCandidateId,strategy:r.strategy,lifecycle:r.lifecycleStatus,ragEligible:r.ragEligible,engine:r.engineVersion,header:r.measurementReport?.metadata.slicerName,analyzer:r.analyzerVersion,optimizer:r.optimizerVersion,vpqe:vpqe?{mode:vpqe.mode,surfaceVersion:vpqe.surfaceAnalyzerVersion,supportVersion:vpqe.supportAnalyzerVersion,surfaceStatus:vpqe.surface?.status,supportStatus:vpqe.support?.status,defects:vpqe.surface?.defectSummary,skipped:vpqe.skippedReason}:null,evaluation:ev?{accepted:ev.accepted,outcome:ev.outcome,correctedDefects:ev.correctedDefects,reasons:ev.rejectionReasons}:null};
 });
 if(process.argv.includes('--assert-v3')){
  const assert=require('node:assert/strict');
  assert.equal(invalidChecksums.length,0);
  assert.equal(imported.imported,rows.length);assert.equal(imported.quarantined,0);assert.equal(repeat.imported,0);
  assert.equal(manifest.isPartialExport,false);
  assert(!entries.some(e=>/\.(stl|gcode)(\.gz)?$/i.test(e.name)),'MINIMAL must not include STL/G-code');
  const ids=new Set(facts.map(r=>r.candidate));
  for(const row of facts){
   assert.equal(row.engine,'OrcaSlicer 2.5.3');assert.equal(row.analyzer,'2.0.2');assert.equal(row.optimizer,'3.1.0-progressive-quality');
   assert(row.header.startsWith('OrcaSlicer 2.5.3'));
   assert.equal(row.vpqe.mode,'standard');assert.equal(row.vpqe.surfaceVersion,'0.3.1');assert.equal(row.vpqe.supportVersion,'0.2.0');
   assert.equal(row.vpqe.surfaceStatus,'complete_for_scope');assert.equal(row.vpqe.supportStatus,'complete_for_scope');
   assert(row.strategy==='immutable_baseline'||row.strategy.startsWith('v3_'),'Silent V2 candidate fallback');
   if(row.parent)assert(ids.has(row.parent),'Dangling parent lineage');
   if(row.strategy!=='immutable_baseline')assert.equal(typeof row.evaluation?.accepted,'boolean');
   if(row.lifecycle!=='effective')assert.equal(row.ragEligible,false);
  }
  assert(facts.some(r=>r.parent&&facts.find(p=>p.candidate===r.parent)?.strategy!=='immutable_baseline'),'No progressive parent lineage');
 }
 const report={file,sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),checksums:checksumLines.length,invalidChecksums,manifest,models:JSON.parse(map.get('models.json')),rows:facts,import:imported,repeatImport:repeat,eligibleImported:[...store.byReproKey.values()].filter(r=>r.row.ragEligible).map(r=>r.row.experimentId)};
 fs.writeFileSync(output,JSON.stringify(report,null,2));
 console.log(JSON.stringify({file,records:rows.length,checksums:checksumLines.length,invalidChecksums,imported:imported.imported,quarantined:imported.quarantined,eligible:report.eligibleImported.length,repeatImported:repeat.imported,report:output},null,2));
})().catch(e=>{console.error(e);process.exitCode=1});
