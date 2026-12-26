import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {startLocalDatabase} from './local-db.mjs';
import {migrate} from './migrations.mjs';

const folder=resolve(process.env.ANAN_DEV_DATA_DIR || '.data');
await mkdir(folder,{recursive:true,mode:0o700});
async function secret(name) {
  const file=resolve(folder,name);
  try { await writeFile(file,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600}); }
  catch(e) { if(e.code!=='EEXIST') throw e; }
  return (await readFile(file,'utf8')).trim();
}
const password=await secret('db-password');
let db, stopping=false;
const children=[];
async function stop(code=0) {
  if(stopping) return;
  stopping=true;
  try {
    await Promise.all(children.map(child=>new Promise(resolve=>{
      if(child.exitCode!==null || child.signalCode!==null) return resolve();
      child.once('exit',resolve); child.kill('SIGTERM');
    })));
    await db?.stop();
  } finally { process.exit(code); }
}
process.once('SIGINT',()=>stop());
process.once('SIGTERM',()=>stop());
function start(file,args,env=process.env) {
  const child=spawn(process.execPath,[file,...args],{env,stdio:'inherit'});
  children.push(child);
  child.once('exit',code=>{if(!stopping) stop(code || 1);});
}
try {
  db=await startLocalDatabase({directory:resolve(folder,'postgres'),port:Number(process.env.ANAN_DEV_DB_PORT || 55436),password});
  const client=db.getPgClient();
  await client.connect();
  try {
    await migrate(client);
    await client.query(await readFile('db/demo.sql','utf8'));
  } finally { await client.end(); }
  const uploads=resolve(folder,'uploads');
  await mkdir(uploads,{recursive:true,mode:0o700});
  for (const name of ['demo-hay.jpg','demo-bowl.jpg']) {
    try { await copyFile(new URL('../db/demo-assets/'+name,import.meta.url),resolve(uploads,name)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  start('apps/api/dist/main.js',[],{...process.env,HOST:'127.0.0.1',PORT:process.env.ANAN_DEV_API_PORT || '3100',DEMO_MODE:'1',UPLOAD_DIR:uploads,ADMIN_USERNAME:process.env.ADMIN_USERNAME || 'admin',ADMIN_PASSWORD:process.env.ADMIN_PASSWORD || '123456',DATABASE_URL:'postgres://postgres:'+password+'@127.0.0.1:'+Number(process.env.ANAN_DEV_DB_PORT || 55436)+'/postgres'});
} catch(error) { console.error(error.message); await stop(1); }
