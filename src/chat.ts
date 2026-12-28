import type { Q } from './db.js';
import type { Secrets } from './secrets.js';

interface Input { action:string; handle?:string; photo?:string; pair?:string; post?:string; text?:string }
export class ChatError extends Error {}
function reject(message = 'Conversation unavailable.'): never { throw new ChatError(message); }
export async function chat(q:Q, s:Secrets, me:string, input:Input) {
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
  if (action==='thread') {
    const posts = (await q.query('select id::text,author=$2 as mine,sealed,sent,reaction from chat_posts where pair=$1 order by chat_posts.id desc limit 100',[pair,me])).rows.toReversed();
    return {posts:posts.map(r=>({id:r.id,mine:r.mine,text:s.open(r.sealed),sent:r.sent,reaction:r.reaction}))};
  }
  if (action==='read') {
    await q.query('update chat_posts set seen=true where pair=$1 and author<>$2 and id<=$3',[pair,me,post]);
  } else if (action==='send' && text && text.length<=1000) {
    await q.query('insert into chat_posts(pair,author,sealed) values($1,$2,$3)',[pair,me,s.seal(text)]);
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
