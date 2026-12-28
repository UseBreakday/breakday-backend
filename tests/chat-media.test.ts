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

test('voice notes preserve PCM data and reject empty or truncated audio',async()=>{
  const {q,queries}=fake('accepted');
  const audio=Buffer.alloc(20044);
  audio.write('RIFF');audio.writeUInt32LE(20036,4);audio.write('WAVEfmt ',8);
  audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);
  audio.writeUInt32LE(10000,24);audio.writeUInt32LE(20000,28);audio.writeUInt16LE(2,32);
  audio.writeUInt16LE(16,34);audio.write('data',36);audio.writeUInt32LE(20000,40);
  const attempt=(file:Buffer)=>chat(q,s,'a',{action:'attach',pair:'1',mime:'audio/wav',data:file.toString('base64')});
  await expect(attempt(audio)).rejects.toThrow(ChatError);
  audio.writeInt16LE(8192,46);
  await expect(attempt(audio.subarray(0,8000))).rejects.toThrow(ChatError);
  await attempt(audio);
  expect(s.open(queries.at(-1)![4] as string)).toBe(audio.toString('base64'));
});
