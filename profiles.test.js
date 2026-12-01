import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {hasLinkColors,insertProfileLink,installPublicProfiles,readProfileLinks} from './profiles.js';
const root=fileURLToPath(new URL('.',import.meta.url));
test('a database without migration 004 can still read and save ordinary links',async()=>{
 const missingColumn=Object.assign(new Error('Unknown column'),{code:'ER_BAD_FIELD_ERROR'});
 const unavailable=Object.assign(new Error('Connection lost'),{code:'PROTOCOL_CONNECTION_LOST'});
 const calls=[];
 const db={
  query:async()=>{throw missingColumn},
  execute:async(sql,args)=>{calls.push([sql,args]);return [[{label:'Website',url:'https://example.com/',color:null}]]}
 };
 const available=await hasLinkColors(db);
 assert.equal(available,false);
 assert.equal(await hasLinkColors({query:async()=>{}}),true);
 await assert.rejects(hasLinkColors({query:async()=>{throw unavailable}}),error=>error===unavailable);
 const [links]=await readProfileLinks(db,1,available,true);
 assert.equal(links[0].color,null);
 assert.deepEqual(calls[0],['SELECT title AS label,url,NULL AS color FROM profile_links WHERE user_id=? ORDER BY position,id FOR UPDATE',[1]]);
 await insertProfileLink(db,1,'Website','https://example.com/',null,0,available);
 assert.deepEqual(calls[1],['INSERT INTO profile_links(user_id,title,url,position) VALUES(?,?,?,?)',[1,'Website','https://example.com/',0]]);
});
test('public username URLs load without login and return all saved links',async()=>{
 const calls=[];const profile={id:1,username:'xenosphinx',display_name:'Xeno',role:'staff',bio:'Hello',profile_image:'https://example.com/avatar.png',banner_image:'https://example.com/banner.png',background_image:null,accent_color:'#123456'};
 const links=[{label:'Website',url:'https://example.com/',color:'#f5e6a1'},{label:'Community',url:'https://discord.com/',color:null}];
 const pool={execute:async(sql,args)=>{calls.push(sql);if(sql.includes('profile_links'))return [links];return [args[0]==='xenosphinx'?[profile]:[]]}};
 const app=express();app.get('/health',(req,res)=>res.json({ok:true}));app.get('/staff',(req,res)=>res.status(401).end());installPublicProfiles(app,pool,()=>null,root);
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const url='http://127.0.0.1:'+server.address().port;
 try{
 const page=await fetch(url+'/xenosphinx');assert.equal(page.status,200);assert.match(await page.text(),/id="pLinks"/);assert.equal(page.headers.get('cache-control'),'no-store');
 const data=await (await fetch(url+'/api/profile/Xenosphinx')).json();assert.deepEqual(data.links,links);assert.equal(data.role,'staff');assert.equal(data.profile_image,profile.profile_image);assert.equal(data.accent_color,'#123456');assert.equal(data.name,'Xeno');
 for(const p of ['/missing','/suspended','/bad.name','/api/profile/missing'])assert.equal((await fetch(url+p)).status,404);
 assert.equal((await fetch(url+'/health')).status,200);assert.equal((await fetch(url+'/staff')).status,401);
 assert.ok(calls.filter(s=>s.includes('FROM users')).every(s=>s.includes('suspended=0')));
 assert.ok(calls.some(s=>s.includes('ORDER BY position,id')));
 }finally{await new Promise(r=>server.close(r))}
});
test('public page renders saved links safely and owner preview exposes clean share URL',()=>{
 const html=readFileSync(new URL('index.html',import.meta.url),'utf8');const script=html.match(/<script>([\s\S]*?)<\/script>/)[1].replace('initialize();','');
 function node(){
  const styleProperties=new Map();
  const classes=new Set();
  return {
   style:{setProperty:(key,value)=>styleProperties.set(key,value),removeProperty:key=>styleProperties.delete(key),getPropertyValue:key=>styleProperties.get(key)},
   classList:{add:key=>classes.add(key),remove:key=>classes.delete(key),toggle:(key,force)=>force?classes.add(key):classes.delete(key),contains:key=>classes.has(key)},
   children:[],addEventListener(){},setAttribute(){},replaceChildren(){this.children=[]},append(n){this.children.push(n)}
  };
 }
 for(const pathname of ['/xenosphinx','/']){
 const nodes=new Map();const document={body:node(),getElementById:id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)},createElement:node};
 const location={pathname,search:'',origin:'https://link.solaristechsvcs.com',hash:''};const window={remoteProfile:{username:'xenosphinx',name:'Xeno',role:'staff',background_image:'https://example.com/stars.gif',banner_image:'https://example.com/banner.png',links:[{label:'<b>Website</b>',url:'https://example.com/',color:'#f5e6a1'}]},scrollTo(){}};
 const context=vm.createContext({document,location,window,URL,URLSearchParams});
 vm.runInContext(script+';showProfile();',context);
 assert.equal(nodes.get('pLinks').children.length,1);assert.equal(nodes.get('pLinks').children[0].href,'https://example.com/');assert.equal(nodes.get('pLinks').children[0].textContent,'<b>Website</b> ↗');
 assert.equal(nodes.get('pLinks').children[0].style.getPropertyValue('--link-color'),'#f5e6a1');
 assert.equal(nodes.get('pLinks').children[0].style.getPropertyValue('--link-text'),'#000');
 assert.ok(nodes.get('vipBadge').classList.contains('hidden'));
 assert.ok(!nodes.get('staffBadge').classList.contains('hidden'));
 window.remoteProfile.role='vip';
 vm.runInContext('showProfile()',context);
 assert.ok(!nodes.get('vipBadge').classList.contains('hidden'));
 assert.ok(nodes.get('staffBadge').classList.contains('hidden'));
 assert.equal(nodes.get('publicProfileLink').href,'https://link.solaristechsvcs.com/xenosphinx');assert.equal(location.hash,pathname==='/'?'profile':'');
 assert.equal(document.body.style.getPropertyValue('--profile-background'),'url("https://example.com/stars.gif")');
 assert.ok(document.body.classList.contains('profile-background'));
 assert.equal(nodes.get('pBanner').style.backgroundImage,'url("https://example.com/banner.png")');
 assert.equal(nodes.get('customCard').style.backgroundImage,undefined);
 vm.runInContext('hideAll()',context);
 assert.ok(!document.body.classList.contains('profile-background'));
 assert.equal(document.body.style.getPropertyValue('--profile-background'),undefined);
 assert.ok(nodes.get('pBanner').classList.contains('hidden'));
 assert.equal(nodes.get('pBanner').style.backgroundImage,'');
 window.remoteProfile.background_image=null;
 vm.runInContext('showProfile()',context);
 assert.ok(!document.body.classList.contains('profile-background'));
 assert.ok(!nodes.get('pBanner').classList.contains('hidden'));
 window.remoteProfile.background_image='https://example.com/stars.gif';
 window.remoteProfile.banner_image=null;
 vm.runInContext('showProfile()',context);
 assert.ok(document.body.classList.contains('profile-background'));
 assert.ok(nodes.get('pBanner').classList.contains('hidden'));
 assert.equal(nodes.get('pBanner').style.backgroundImage,'');
 }
});
