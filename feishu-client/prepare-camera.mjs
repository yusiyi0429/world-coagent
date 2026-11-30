import {mkdir,readFile,writeFile,copyFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const directory=process.env.NEXUS_DATA_DIR||'/data',target=join(directory,'camera-extension');
await mkdir(target,{recursive:true,mode:0o700});
let token;try{token=(await readFile(join(directory,'camera-token'),'utf8')).trim();}catch(error){if(error.code!=='ENOENT')throw error;token=randomBytes(32).toString('hex');await writeFile(join(directory,'camera-token'),token,{mode:0o600});}
if(!/^[a-f0-9]{64}$/.test(token))throw Error('Invalid camera reader credential');
for(const name of ['manifest.json','background.js','bridge.js','render-board.js','camera.js','join-greeting.js','chat-post.js'])await copyFile(fileURLToPath(new URL('./camera/'+name,import.meta.url)),join(target,name));
await writeFile(join(target,'config.js'),'self.NEXUS_CAMERA_TOKEN = '+JSON.stringify(token)+';\n',{mode:0o600});
console.log(JSON.stringify({cameraBridgePrepared:true,readOnly:true}));
