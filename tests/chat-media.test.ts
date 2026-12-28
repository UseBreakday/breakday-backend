import {expect,test} from 'vitest';
import {chat,ChatError} from '../src/chat.js';
import type {Q} from '../src/db.js';
import {Secrets} from '../src/secrets.js';

const s=new Secrets({currentKey:'1',encryptionKeys:new Map([['1',Buffer.alloc(32)]]),hashKey:Buffer.alloc(32)});
function fake(state:string){
  const queries:unknown[][]=[];
  const q={query:async(sql:string,params:unknown[])=>{
    queries.push(params);
    if(sql.includes('from chat_pairs'))return {rows:[{state}]};
    if(sql.includes('count(*)'))return {rows:[{n:0}]};
    return {rows:[{handle:'demo'}]};
  }} as unknown as Q;
  return {q,queries};
}
test('media validation and sealing before database write',async()=>{
  const {q,queries}=fake('accepted');
  const file={action:'attach',pair:'1',mime:'application/pdf',data:Buffer.from('%PDF-1.4\ntest data').toString('base64')};
  for(const data of ['',Buffer.alloc(12).toString('base64'),'not base64']){
    await expect(chat(q,s,'a',{...file,data})).rejects.toThrow(ChatError);
  }
  await expect(chat(q,s,'a',{...file,mime:'text/html'})).rejects.toThrow(ChatError);
  await chat(q,s,'a',file);
  const payload=queries.at(-1)![4] as string;
  expect(payload).not.toBe(file.data);
  expect(s.open(payload)).toBe(file.data);
});
test('pending and blocked friends cannot use media or calling',async()=>{
  for(const state of ['pending','blocked'])for(const action of ['ice','offer','answer','download','attach','hangup']){
    await expect(chat(fake(state).q,s,'a',{action,pair:'1'})).rejects.toThrow(ChatError);
  }
});
test('relay credentials never include the shared secret',async()=>{
  const turn={url:'turns:relay.example.org',secret:'a'.repeat(40)};
  const answer=await chat(fake('accepted').q,s,'a',{action:'ice',pair:'1'},turn);
  expect(JSON.stringify(answer)).toContain(turn.url);
  expect(JSON.stringify(answer)).not.toContain(turn.secret);
});
