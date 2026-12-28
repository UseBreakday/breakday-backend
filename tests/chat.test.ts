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
