import {installSolarisId} from './solaris-id.js';
import {installPublicProfiles,hasLinkColors,hasVipRole,insertProfileLink,linkColor,nameOk,readProfileLinks,reservedNames} from './profiles.js';
import {installStaff, accountAuth, originCsrf} from './staff.js';
import express from 'express';
import session from 'express-session';
import mysql from 'mysql2/promise';
import MySQLStoreFactory from 'express-mysql-session';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const configUrl = process.env.SOLARLINK_CONFIG_PATH
  ? pathToFileURL(process.env.SOLARLINK_CONFIG_PATH)
  : new URL('./config.js', import.meta.url);
const { default: config } = await import(configUrl);

const required = {
  'server.baseUrl': config.server.baseUrl,
  'session.secret': config.session.secret,
  'discord.clientId': config.discord.clientId,
  'discord.clientSecret': config.discord.clientSecret,
  'discord.redirectUri': config.discord.redirectUri,
  'mysql.host': config.mysql.host,
  'mysql.user': config.mysql.user,
  'mysql.database': config.mysql.database
};
for (const [key, value] of Object.entries(required)) {
  if (!value || String(value).startsWith('CHANGE_ME')) throw new Error('Set config.js: ' + key);
}
if (!config.mysql.password || String(config.mysql.password).startsWith('CHANGE_ME')) throw new Error('Set config.js: mysql.password');
if(config.session.secret.length<32) throw new Error('SESSION_SECRET must be at least 32 characters');
const base=new URL(config.server.baseUrl);
const callback=new URL(config.discord.redirectUri);
if(base.protocol!=='https:' && base.hostname!=='localhost') throw new Error('BASE_URL must use HTTPS');
if(callback.origin!==base.origin || callback.pathname!=='/auth/discord/callback') throw new Error('DISCORD_REDIRECT_URI must match BASE_URL origin and /auth/discord/callback');
const pool=mysql.createPool({host:config.mysql.host,port:Number(config.mysql.port||3306),user:config.mysql.user,password:config.mysql.password||'',database:config.mysql.database,waitForConnections:true,connectionLimit:10,decimalNumbers:true,supportBigNumbers:true,bigNumberStrings:true});
const linkColors=await hasLinkColors(pool);
if(!linkColors)console.warn('Link colors are disabled. Apply migration_004_link_colors.sql and restart SolarLink.');
const MySQLStore=MySQLStoreFactory(session);
const store=new MySQLStore({createDatabaseTable:true,clearExpired:true},pool);
const app=express();
if(config.server.trustProxy === true)app.set('trust proxy',1);
app.disable('x-powered-by');
// Same-origin form POSTs need their Origin header for the CSRF check.
app.use(helmet({contentSecurityPolicy:false, referrerPolicy:{policy:'same-origin'}}));
app.use(express.json({limit:'32kb'}));
app.use('/api',(req,res,next)=>{res.set('Cache-Control','no-store');next()});
app.use(session({name:'solarlink.sid',secret:config.session.secret,store,resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:'lax',secure:base.protocol==='https:',maxAge:7*24*60*60*1000}}));
app.use('/auth',rateLimit({windowMs:15*60*1000,limit:60,standardHeaders:'draft-7',legacyHeaders:false}));
app.use('/api',rateLimit({windowMs:15*60*1000,limit:180,standardHeaders:'draft-7',legacyHeaders:false}));
const csrf=originCsrf(base.origin);
const auth=accountAuth(pool);
const vipRole=await hasVipRole(pool);
if(!vipRole)console.warn('VIP role assignment is disabled. Apply migration_005_vip_role.sql and restart SolarLink.');
installStaff(app,pool,auth,csrf,linkColors,vipRole);
installSolarisId(app,{settings:config.solarisId,base,pool,auth,csrf});
const appearanceUrl = value => {
 if(value == null || value === '') return null;
 if(typeof value !== 'string' || value.length > 2048) throw new Error('Invalid image URL');
 const url = new URL(value);
 if(url.protocol !== 'https:' || url.username || url.password) throw new Error('Image URL must use HTTPS');
 return url.href;
};
const avatar=(id,hash)=>hash?'https://cdn.discordapp.com/avatars/'+encodeURIComponent(id)+'/'+encodeURIComponent(hash)+'.png':null;
app.get('/health',async(req,res)=>{try{await pool.query('SELECT 1');res.json({ok:true})}catch{res.status(503).json({ok:false})}});
app.get('/auth/discord',(req,res,next)=>{const state=crypto.randomBytes(32).toString('hex');req.session.oauthState=state;req.session.save(err=>{if(err)return next(err);const q=new URLSearchParams({client_id:config.discord.clientId,redirect_uri:callback.href,response_type:'code',scope:'identify',state});res.redirect('https://discord.com/oauth2/authorize?'+q)})});
app.get('/auth/discord/callback',async(req,res,next)=>{try{
 const state=req.query.state,code=req.query.code;
 if(typeof state!=='string'||typeof code!=='string'||!req.session.oauthState||state.length!==req.session.oauthState.length||!crypto.timingSafeEqual(Buffer.from(state),Buffer.from(req.session.oauthState)))return res.status(400).send('Invalid OAuth state. Please retry login.');
 delete req.session.oauthState;
 const tokenRes=await fetch('https://discord.com/api/oauth2/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:config.discord.clientId,client_secret:config.discord.clientSecret,grant_type:'authorization_code',code,redirect_uri:callback.href})});
 if(!tokenRes.ok)return res.status(502).send('Discord authentication failed');
 const token=await tokenRes.json();
 const meRes=await fetch('https://discord.com/api/users/@me',{headers:{Authorization:'Bearer '+token.access_token}});
 if(!meRes.ok)return res.status(502).send('Unable to retrieve Discord identity');
 const me=await meRes.json();
 if(!/^\d{15,22}$/.test(me.id))return res.status(502).send('Invalid Discord identity');
 await pool.execute('INSERT INTO users (discord_id,discord_username,discord_avatar,display_name) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE discord_username=VALUES(discord_username),discord_avatar=VALUES(discord_avatar)',[me.id,me.username,me.avatar,me.global_name||me.username]);
 const [[user]]=await pool.execute('SELECT id,suspended FROM users WHERE discord_id=?',[me.id]);
 if(user.suspended)return res.status(403).send('Account suspended');
 req.session.regenerate(err=>{if(err)return next(err);req.session.userId=user.id;req.session.save(err=>err?next(err):res.redirect('/#editor'))});
 }catch(e){next(e)}});
app.post('/auth/logout', csrf, (req, res, next) => {
  req.session.destroy(error => {
    if (error) return next(error);
    res.clearCookie('solarlink.sid');
    res.set('Cache-Control', 'no-store');
    if (req.accepts(['json', 'html']) === 'html') return res.redirect(303, '/');
    res.json({ ok: true });
  });
});
app.get('/api/me',auth,async(req,res,next)=>{try{const [[u]]=await pool.execute('SELECT role,discord_id,discord_username,discord_avatar,username,display_name,bio,profile_image,background_image,banner_image,accent_color FROM users WHERE id=?',[req.session.userId]);if(!u)return res.status(401).json({error:'Account not found'});const [links]=await readProfileLinks(pool,req.session.userId,linkColors);res.json({...u,avatar_url:u.profile_image||avatar(u.discord_id,u.discord_avatar),profile_image:u.profile_image,background_image:u.background_image,banner_image:u.banner_image,accent_color:u.accent_color,link_colors_available:linkColors,links})}catch(e){next(e)}});
app.put('/api/me',auth,csrf,async(req,res,next)=>{const {username,name,bio,links,profile_image,background_image,banner_image,accent_color}=req.body||{};
 if(reservedNames.has(username))return res.status(400).json({error:'This username is reserved. Please choose another.'});
 if(!nameOk(username)||typeof name!=='string'||name.length>60||typeof bio!=='string'||bio.length>240||!Array.isArray(links)||links.length>30)return res.status(400).json({error:'Invalid profile fields'});
 const clean=[];
 for(const l of links){
  if(!l||typeof l.label!=='string'||!l.label.trim()||l.label.length>80||typeof l.url!=='string'||l.url.length>2048)return res.status(400).json({error:'Invalid link'});
  let u;
  try{u=new URL(l.url);if(!['http:','https:'].includes(u.protocol))throw Error()}catch{return res.status(400).json({error:'Links must be valid HTTP(S) URLs'})}
  try{clean.push([l.label.trim(),u.href,linkColor(l.color)])}catch(error){return res.status(400).json({error:error.message})}
 }
 if(!linkColors&&clean.some(link=>link[2]!==null))return res.status(503).json({error:'Link colors are unavailable until the database is updated.'});
 let picture,background,banner;
 try {
  picture=appearanceUrl(profile_image); background=appearanceUrl(background_image); banner=appearanceUrl(banner_image);
 } catch {return res.status(400).json({error:'Images must have valid HTTPS URLs'})}
 const color=accent_color||'#a36aff';
 if(typeof color!=='string'||!/^#[0-9a-fA-F]{6}$/.test(color))return res.status(400).json({error:'Invalid accent color'});
 const conn=await pool.getConnection();try{await conn.beginTransaction();const [[active]]=await conn.execute('SELECT suspended FROM users WHERE id=? FOR UPDATE',[req.session.userId]);if(!active||active.suspended){await conn.rollback();return res.status(403).json({error:'Account unavailable'})}await conn.execute('UPDATE users SET username=?,display_name=?,bio=?,profile_image=?,background_image=?,banner_image=?,accent_color=? WHERE id=?',[username,name.trim(),bio.trim(),picture,background,banner,color,req.session.userId]);await conn.execute('DELETE FROM profile_links WHERE user_id=?',[req.session.userId]);for(let i=0;i<clean.length;i++){
  const [label,url,color]=clean[i];
  await insertProfileLink(conn,req.session.userId,label,url,color,i,linkColors);
 }await conn.commit();res.json({ok:true})}catch(e){await conn.rollback();if(e.code==='ER_DUP_ENTRY')return res.status(409).json({error:'Username already taken'});next(e)}finally{conn.release()}});
app.get('/staff',(req,res,next)=>{res.set('Cache-Control','no-store');next()},auth,(req,res)=>{if(!['staff','admin'].includes(req.account.role))return res.status(403).send('Staff access required');res.sendFile(path.join(root,'staff.html'))});
const root=path.dirname(fileURLToPath(import.meta.url));app.get('/',(req,res)=>res.sendFile(path.join(root,'index.html')));
installPublicProfiles(app,pool,avatar,root,linkColors);
app.use((err,req,res,next)=>{console.error(err);res.status(500).json({error:'Internal server error'})});
const port=Number(config.server.port||3000);
if (process.connected) process.once('disconnect', () => process.exit(0));
await store.onReady();
if (config.solarisId?.enabled === true) {
  await pool.query('SELECT issuer, subject, user_id FROM solaris_id_accounts LIMIT 0').catch(error => {
    if (error.code === 'ER_NO_SUCH_TABLE') throw new Error('Apply migration_003_solaris_id.sql before enabling Solaris ID');
    throw error;
  });
}
const server = app.listen(port,'0.0.0.0',()=>{
  console.log('SolarLink listening on '+port);
  process.send?.('solarlink:listening');
});
if (process.connected) {
  process.once('SIGTERM', () => {
    server.close(() => {
      store.close().then(() => process.exit(0), () => process.exit(1));
    });
  });
}
