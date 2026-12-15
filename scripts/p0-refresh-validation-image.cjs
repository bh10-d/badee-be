const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..'),dir=path.join(root,'backend/storage/p0-dashboard-validation');
fs.cpSync(path.join(root,'backend/dist'),path.join(dir,'image/dist'),{recursive:true});
fs.cpSync(path.join(root,'offline-lab/ui'),path.join(dir,'image/ui'),{recursive:true});
fs.mkdirSync(path.join(dir,'workspace-final'),{recursive:true});
const compose=path.join(dir,'compose.yml');
fs.writeFileSync(compose,fs.readFileSync(compose,'utf8').replaceAll('./workspace:/data/workspace','./workspace-final:/data/workspace'));
console.log('Image inputs refreshed; intermediate workspace and exports preserved.');
