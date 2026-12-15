const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..'), dir=path.join(root,'backend/storage/p0-dashboard-validation');
if (fs.existsSync(path.join(dir, 'workspace/sessions.json'))) throw new Error('Existing validation sessions preserved. Refresh the image separately; do not reinitialize configuration.');
const OFFLINE_LAB_RUNTIME_IMAGE_ID = '${OFFLINE_LAB_RUNTIME_IMAGE_ID}', LAB_UI_PORT = '${LAB_UI_PORT}';
for(const p of ['models','workspace','results','slicer-tmp','image'])fs.mkdirSync(path.join(dir,p),{recursive:true});
fs.copyFileSync(path.join(root,'backend/storage/vpqe-phase12-release/wave.stl'),path.join(dir,'models/wave.stl'));
const cfg=JSON.parse(fs.readFileSync(path.join(root,'offline-lab/lab-config.json')));
Object.assign(cfg,{optimizerMode:'v2_legacy',vpqeMode:'off',performanceMode:'manual',concurrency:1,threadsPerJob:2,datasetSplitPolicy:{developmentRatio:1,validationRatio:0,heldOutRatio:0,seed:20261213}});
cfg.experimentPlan={purposeMode:'experience_collection',selectionMode:'all',optimizationPreset:'custom',customCandidateBudget:6,schedulingPolicy:'baseline_first_then_refine',selectionSeed:20261213};
cfg.multiContextMatrix={enabled:true,printerIds:['elegoo:cc1'],materials:['PLA'],nozzlesMm:[0.4],concurrency:1,threadsPerJob:2,candidateBudgetPerContext:6,retentionMode:'MINIMAL',baselineOnly:false};
fs.writeFileSync(path.join(dir,'lab-config.json'),JSON.stringify(cfg,null,2));
fs.cpSync(path.join(root,'backend/dist'),path.join(dir,'image/dist'),{recursive:true});
fs.cpSync(path.join(root,'offline-lab/ui'),path.join(dir,'image/ui'),{recursive:true});
fs.writeFileSync(path.join(dir,'image/Dockerfile'),'FROM printfarm-offline-lab:p0-base-b0f8558\nCOPY dist /app/dist\nCOPY ui /app/offline-lab-ui\n');
const mounts=[['models','/data/models:ro'],['workspace','/data/workspace'],['slicer-tmp','/data/slicer-tmp'],['results','/data/results'],['lab-config.json','/data/lab-config.json']].map(([a,b])=>`      - "./${a}:${b}"`).join('\n');
const snap=path.join(root,'offline-lab/host-snapshot').replaceAll('\\','/');
fs.writeFileSync(path.join(dir,'.env'),'LAB_UI_PORT=6417\nOFFLINE_LAB_RUNTIME_IMAGE_ID=unverified\n');
fs.writeFileSync(path.join(dir,'compose.yml'),`services:
  worker:
    image: printfarm-offline-lab:p0-audit
    container_name: printfarm-p0-audit-worker
    network_mode: none
    environment:
      SLICER_WORK_DIR: /data/slicer-tmp
      TMPDIR: /data/slicer-tmp
      OFFLINE_LAB_RUNTIME_IMAGE_ID: ${OFFLINE_LAB_RUNTIME_IMAGE_ID}
    volumes:
${mounts}
      - "${snap}:/data/host-snapshot:ro"
    command: [worker-daemon, --workspace, /data/workspace, --config, /data/lab-config.json, --results-dir, /data/results]
  dashboard:
    image: printfarm-offline-lab:p0-audit
    container_name: printfarm-p0-audit-dashboard
    ports: ["127.0.0.1:${LAB_UI_PORT}:4177"]
    environment:
      OFFLINE_LAB_RUNTIME_IMAGE_ID: ${OFFLINE_LAB_RUNTIME_IMAGE_ID}
    volumes:
${mounts}
    command: [dashboard, --workspace, /data/workspace, --models-dir, /data/models, --results-dir, /data/results, --config, /data/lab-config.json, --port, '4177']
`);
console.log(dir);
