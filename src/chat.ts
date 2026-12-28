import {createHmac, randomUUID} from 'node:crypto';
import type { Q } from './db.js';
import type { Secrets } from './secrets.js';

interface Input { clientId?:string; mime?:string; data?:string; action:string; handle?:string; photo?:string; pair?:string; post?:string; text?:string }
export class ChatError extends Error {}
function reject(message = 'Conversation unavailable.'): never { throw new ChatError(message); }
export async function chat(q:Q, s:Secrets, me:string, input:Input, turn?:{url:string;secret:string}) {
  const {action, photo, pair, post} = input;
  const handle = input.handle?.trim().toLowerCase() ?? '';
  const text = input.text?.trim() ?? '';
  if (action === 'register') {
    if (!/^[a-z][a-z0-9_]{2,19}$/.test(handle) || /^(breakday|admin|support|moderator)/.test(handle)) reject('Choose another username.');
    await q.query('insert into owners(address) values($1) on conflict do nothing',[me]);
    if (!(await q.query('insert into chat_users(address,handle) values($1,$2) on conflict do nothing',[me,handle])).rowCount) reject('Username unavailable.');
    return {};
  }
  const user = (await q.query('select handle,photo from chat_users where address=$1',[me])).rows[0];
  if (action==='summary') {
    if(!user)return {handle:null,unread:0,requests:0};
    const counts=(await q.query(`select
      count(*) filter(where state='pending' and invited=$1)::int as requests,
      coalesce(sum((select count(*) from chat_posts m where m.pair=p.id and m.author<>$1 and not m.seen))
      filter(where state='accepted'),0)::int as unread
      from chat_pairs p where $1 in (inviter,invited)`,[me])).rows[0];
    return {handle:user.handle,photo:user.photo && s.open(user.photo),...counts};
  }
  if (!user) return action === 'list' ? {handle:null} : reject();
  if (action === 'photo') {
    // Raw 48x48 RGB pixels only. No original file, location metadata or executable formats.
    if (photo === undefined || (photo && !/^[A-Za-z0-9+/]{9216}$/.test(photo))) reject('Invalid picture.');
    await q.query('update chat_users set photo=$2 where address=$1',[me,photo ? s.seal(photo) : null]);
    return {};
  }
  if (action === 'list') {
    const rows = (await q.query(`select p.id::text, u.handle, p.state, p.invited=$1 as incoming,
      case when p.state='accepted' then u.photo end as photo,
      case when p.state='accepted' and $2::boolean then
        (select sealed from chat_posts where pair=p.id order by chat_posts.id desc limit 1) end as preview,
      (select count(*)::int from chat_posts where pair=p.id and author<>$1 and not seen) as unread
      from chat_pairs p join chat_users u on u.address=case when inviter=$1 then invited else inviter end
      where $1 in (inviter,invited) and (state<>'blocked' or blocker=$1) order by p.id desc`,[me,input.text==='preview'])).rows;
    return {handle:user.handle,photo:user.photo && s.open(user.photo), contacts:rows.map(r=>({...r,preview:r.preview && s.open(r.preview).slice(0,70),photo:r.photo && s.open(r.photo)}))};
  }
  if (action === 'invite') {
    await q.query('select address from chat_users where address=$1 for update',[me]);
    if ((await q.query("select count(*)::int n from chat_pairs where inviter=$1 and created>now()-interval '1 day'",[me])).rows[0].n >= 10) reject('Try again tomorrow.');
    if (!(await q.query('insert into chat_pairs(inviter,invited) select $1,address from chat_users where handle=$2 and address<>$1 on conflict do nothing',[me,handle])).rowCount) reject('Check the username or your existing requests.');
    return {};
  }
  const p = (await q.query('select * from chat_pairs where id=$2 and $1 in (inviter,invited) for update',[me,pair])).rows[0];
  if (!p) reject();
  if (p.state==='blocked') {
    if (action!=='unblock' || p.blocker!==me) reject();
    await q.query('delete from chat_pairs where id=$1',[pair]);
    return {};
  }
  if (action==='block') {
    await q.query("update chat_pairs set state='blocked',blocker=$2 where id=$1",[pair,me]);
    await q.query('delete from chat_calls where pair=$1',[pair]);
    await q.query('delete from chat_posts where pair=$1',[pair]);
    return {};
  }
  if (action==='remove') {
    await q.query('delete from chat_pairs where id=$1',[pair]);
    return {};
  }
  if (p.state==='pending') {
    if (action!=='accept' || p.invited!==me) reject();
    await q.query("update chat_pairs set state='accepted' where id=$1",[pair]);
    return {};
  }
  if(action==='typing')return {ok:true};
  if(action==='ice'){
    if(!turn)return {iceServers:[]};
    const username=Math.floor(Date.now()/1000)+7500+':'+randomUUID();
    const credential=createHmac('sha1',turn.secret).update(username).digest('base64');
    return {iceServers:[{urls:turn.url,username,credential}]};
  }
  if(action==='attach'){
    const {mime='',data=''}=input;
    const bytes=Buffer.from(data,'base64');
    const signatures:Record<string,boolean>={
      'image/jpeg':bytes[0]===255 && bytes[1]===216 && bytes[2]===255,
      'image/png':bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a',
      'application/pdf':bytes.subarray(0,5).toString()==='%PDF-',
      'audio/wav':bytes.length>=5044 && bytes.length%2===0 &&
        bytes.toString('latin1',0,4)==='RIFF' && bytes.readUInt32LE(4)===bytes.length-8 &&
        bytes.toString('latin1',8,16)==='WAVEfmt ' && bytes.readUInt32LE(16)===16 &&
        bytes.readUInt16LE(20)===1 && bytes.readUInt16LE(22)===1 &&
        bytes.readUInt32LE(24)===10000 && bytes.readUInt32LE(28)===20000 &&
        bytes.readUInt16LE(32)===2 && bytes.readUInt16LE(34)===16 &&
        bytes.toString('latin1',36,40)==='data' && bytes.readUInt32LE(40)===bytes.length-44 &&
        bytes.subarray(44).some(x=>x!==0),
      'audio/webm':bytes.subarray(0,4).toString('hex')==='1a45dfa3',
      'audio/mp4':bytes.subarray(4,8).toString()==='ftyp',
      'audio/ogg':bytes.subarray(0,4).toString()==='OggS'
    };
    if(signatures[mime]!==true || bytes.length<12 || bytes.length>1000000 || bytes.toString('base64')!==data) reject('Unsupported attachment or over 1 MB.');
    await q.query('select address from chat_users where address=$1 for update',[me]);
    if((await q.query(`select count(*)::int n from chat_media m join chat_posts t on t.id=m.post
      where author=$1 and sent>now()-interval '1 day'`,[me])).rows[0].n>=20) reject('Daily attachment limit reached.');
    const label=mime.startsWith('image/')?'Photo':mime.startsWith('audio/')?'Voice note':'PDF document';
    await q.query(`with added as (insert into chat_posts(pair,author,sealed) values($1,$2,$3) returning id)
      insert into chat_media(post,mime,payload) select id,$4,$5 from added`,[pair,me,s.seal(label),mime,s.seal(data)]);
    return {ok:true};
  }
  if(action==='download'){
    const file=(await q.query('select mime,payload from chat_media join chat_posts on id=post where pair=$1 and post=$2',[pair,post])).rows[0];
    if(!file) reject();
    return {mime:file.mime,data:s.open(file.payload)};
  }
  if(['offer','answer','hangup','thread'].includes(action)){
    await q.query(`with expired as (delete from chat_calls where pair=$1 and expires<=now() returning invitation,answer,video)
      update chat_posts set sealed=case when expired.video then $2 else $3 end from expired
      where chat_posts.id=expired.invitation and expired.answer is null`,[pair,s.seal('Missed video call'),s.seal('Missed voice call')]);
    if(action==='hangup'){
      await q.query('delete from chat_calls where pair=$1 and id=$2',[pair,post]);
      return {ok:true};
    }
    if(action==='offer'||action==='answer'){
      if(!input.data?.startsWith('v=0')||input.data.length>40000) reject('Invalid call.');
      const result=action==='offer'
        ? await q.query(`insert into chat_calls(pair,caller,video,offer,expires) values($1,$2,$3,$4,now()+interval '45 seconds')
          on conflict do nothing returning id::text`,[pair,me,text==='video',s.seal(input.data)])
        : await q.query(`update chat_calls set answer=$4,expires=now()+interval '2 hours'
          where pair=$1 and caller<>$2 and id=$3 and answer is null returning id::text`,[pair,me,post,s.seal(input.data)]);
      if(!result.rowCount) reject('Call ended or another call is in progress.');
      if(action==='offer') await q.query(`with added as (insert into chat_posts(pair,author,sealed) values($1,$2,$3) returning id)
        update chat_calls set invitation=added.id from added where pair=$1`,[pair,me,s.seal(text==='video'?'Video call invitation':'Voice call invitation')]);
      return {id:result.rows[0].id};
    }
    const signal=(await q.query('select id::text,caller=$2 as mine,video,offer,answer from chat_calls where pair=$1',[pair,me])).rows[0];
    const ring=signal?{id:signal.id,mine:signal.mine,video:signal.video,answered:!!signal.answer,
      sdp:signal.mine?(signal.answer?s.open(signal.answer):null):signal.answer?null:s.open(signal.offer)}:null;

    const posts = (await q.query('select (select mime from chat_media where post=chat_posts.id) as mime,seen,reply_to::text,id::text,author=$2 as mine,sealed,sent,reaction from chat_posts where pair=$1 order by chat_posts.id desc limit 100',[pair,me])).rows.toReversed();
    return {ring,posts:posts.map(r=>({seen:r.seen,reply:r.reply_to,mime:r.mime,id:r.id,mine:r.mine,text:s.open(r.sealed),sent:r.sent,reaction:r.reaction}))};
  }
  if (action==='read') {
    await q.query('update chat_posts set seen=true where pair=$1 and author<>$2 and id<=$3',[pair,me,post]);
  } else if (action==='send' && text && text.length<=1000) {
    if(post && !(await q.query('select 1 from chat_posts where pair=$1 and id=$2',[pair,post])).rowCount)reject('Original message no longer available.');
    await q.query('insert into chat_posts(pair,author,sealed,reply_to,client_id) values($1,$2,$3,$4,$5) on conflict(pair,author,client_id) do nothing',[pair,me,s.seal(text),post,input.clientId]);
  } else if (action==='delete') {
    if (!(await q.query('delete from chat_posts where pair=$1 and id=$2 and author=$3',[pair,post,me])).rowCount) reject();
  } else if (action==='react' && ['','❤️','🔥','👏','👍'].includes(text)) {
    if (!(await q.query('update chat_posts set reaction=$4 where pair=$1 and id=$2 and author<>$3',[pair,post,me,text])).rowCount) reject();
  } else if (action==='report') {
    if (!(await q.query(`insert into chat_reports(reporter,subject,evidence) select $1,author,sealed from chat_posts
      where pair=$2 and id=$3 and author<>$1 on conflict(reporter,subject) do update set evidence=excluded.evidence,created=now()`,[me,pair,post])).rowCount) reject();
  } else reject();
  return {};
}
