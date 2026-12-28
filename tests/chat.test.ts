import { expect, test } from 'vitest';
import { world } from './helpers.js';

test('chat needs consent, isolates conversations and revokes access on block', async () => {
  const w = await world();
  try {
    const a = await w.signIn(), b = await w.signIn(), c = await w.signIn();
    const send = (cookie: string, action: string, fields: object = {}) =>
      w.call('POST', '/v1/chat', {cookie,body:{action,...fields}});
    expect((await w.call('POST','/v1/chat',{body:{action:'list'}})).status).toBe(401);
    for (const [who,handle] of [[a,'sola'],[b,'timi'],[c,'joy']] as const)
      expect((await send(who.cookie,'register',{handle})).status).toBe(200);
    await send(a.cookie,'invite',{handle:'timi'});
    expect((await send(b.cookie,'summary')).body.requests).toBe(1);
    const pair = (await send(b.cookie,'list')).body.contacts[0].id;
    expect((await send(a.cookie,'accept',{pair})).status).toBe(400);
    expect((await send(a.cookie,'send',{pair,text:'early'})).status).toBe(400);
    expect((await send(b.cookie,'accept',{pair})).status).toBe(200);
    expect((await send(c.cookie,'thread',{pair})).status).toBe(400);
    await send(a.cookie,'send',{pair,text:'Good work!'});
    expect((await send(b.cookie,'summary')).body.unread).toBe(1);
    expect((await send(c.cookie,'summary')).body.unread).toBe(0);
    expect((await send(b.cookie,'list')).body.contacts[0].preview).toBeNull();
    expect((await send(b.cookie,'list',{text:'preview'})).body.contacts[0].preview).toBe('Good work!');
    expect((await send(c.cookie,'list',{text:'preview'})).body.contacts).toEqual([]);
    const post = (await send(b.cookie,'thread',{pair})).body.posts[0].id;
    expect((await send(b.cookie,'delete',{pair,post})).status).toBe(400);
    expect((await send(b.cookie,'block',{pair})).status).toBe(200);
    expect((await send(a.cookie,'thread',{pair})).status).toBe(400);
  } finally { await w.end(); }
});

test('attachments and calls are scoped to accepted participants',async()=>{
  const w=await world();
  try{
    const a=await w.signIn(), b=await w.signIn(), c=await w.signIn();
    let pair:string|undefined;
    const send=(who:typeof a,action:string,fields:object={})=>w.call('POST','/v1/chat',{cookie:who.cookie,body:{pair,action,...fields}});
    for(const [who,handle] of [[a,'alex'],[b,'blair'],[c,'casey']] as const)await send(who,'register',{handle});
    await send(a,'invite',{handle:'blair'});
    pair=(await send(b,'list')).body.contacts[0].id;
    const file={mime:'application/pdf',data:Buffer.from('%PDF-1.4\n'+'a'.repeat(20000)).toString('base64')};
    expect((await send(a,'attach',file)).status).toBe(400);
    await send(b,'accept');
    expect((await send(a,'attach',{...file,mime:'image/jpeg'})).status).toBe(400);
    expect((await send(a,'attach',file)).status).toBe(200);
    const post=(await send(b,'thread')).body.posts[0].id;
    expect((await send(c,'download',{post})).status).toBe(400);
    expect((await send(b,'download',{post})).body).toEqual(file);
    const reply={post,text:'Thanks',clientId:'d43e1321-7ae3-4fff-ae4b-502928cdd7c3'};
    await send(b,'send',reply);await send(b,'send',reply);
    const messages=(await send(a,'thread')).body.posts;
    expect(messages).toHaveLength(2);expect(messages[1].reply).toBe(post);
    const data='v=0\r\n';
    const id=(await send(a,'offer',{data})).body.id;
    expect((await send(b,'thread')).body.ring.sdp).toBe(data);
    expect((await send(c,'answer',{data,post:id})).status).toBe(400);
    expect((await send(a,'answer',{data,post:id})).status).toBe(400);
    expect((await send(b,'answer',{data,post:id})).status).toBe(200);
    expect((await send(a,'thread')).body.ring.answered).toBe(true);
    await send(b,'hangup',{post:id});
    expect((await send(a,'thread')).body.ring).toBeNull();
    await send(a,'delete',{post});
    expect((await send(b,'download',{post})).status).toBe(400);
  }finally{await w.end()}
});
