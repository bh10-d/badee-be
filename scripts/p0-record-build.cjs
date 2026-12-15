const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const base=path.resolve(__dirname,'../dist/slicing-intelligence');
const expected={
 'offline-lab/global-workload-scheduler.service.js':'4736ade1bf4b24713655661c617db6eacbca21b20feb4de7c7635631de2f16a3',
 'offline-lab/worker-daemon.js':'f447220c723a6f9c0c6fb97dc28a146d346694b871d01ca318f77a91d57dd121',
 'offline-lab/dashboard-server.js':'734f56e886b3c754d86ff64b99b71d1e5b3bfd3f07890fd0e614b2f17649f9fe',
 'experiments/headless-slicing.service.js':'ee5d97999e60cbea84fe53e1621bc9f6335dc4986acb38b5772d68452d762de4',
 'optimization/quality-guided-optimizer.service.js':'d2bdf0d2568b9340a43a1d65786f2e28f162f9f5389117cd8eec02000bb77a60',
 'quality/full-surface-quality.service.js':'acafb3235c884501c3111f9dbfadb59625ae8304ed81eec758fa941b148d0d6d',
 'quality/deposition-support-analyzer.service.js':'0554fb6dbe03b4e5ac565fc110625d54702396243197eca5e3db1939125233ca'
};
for(const [file,hash]of Object.entries(expected))if(crypto.createHash('sha256').update(fs.readFileSync(path.join(base,file))).digest('hex')!==hash)throw Error('Local compiled code differs from validated Docker module: '+file);
const dir=path.resolve(__dirname,'../storage/p0-dashboard-validation');
const validation=JSON.parse(fs.readFileSync(path.join(dir,'final-package-validation.json')));
const session=JSON.parse(fs.readFileSync(path.join(dir,'workspace-acceptance/sessions.json'))).sessions[0];
const result={imageId:'sha256:731e0428c79032c3eb2144aacb882696693ba98332cd272b11909a6656fc08d4',originalImageId:'sha256:b0f8558bf06ddbd05e66ae55f0c8934b04e346c93fc353b74d8892ebc2f43190',binarySha256:session.runtimeSettings.binarySha256,runtimeSettings:session.runtimeSettings,compiledModuleSha256:expected,sessionId:session.sessionId,progress:session.progress,terminalReason:session.terminalReasonBreakdown,testZip:validation.file,testZipSha256:validation.sha256,checksumsVerified:validation.checksums,stagingImport:{imported:validation.import.imported,quarantined:validation.import.quarantined,eligible:validation.eligibleImported.length,repeatImported:validation.repeatImport.imported}};
fs.writeFileSync(path.join(dir,'runtime-build-identity.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify(result,null,2));
