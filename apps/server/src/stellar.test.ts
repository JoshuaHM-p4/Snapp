/// <reference lib="es2024.promise" />
import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {StrKey} from '@stellar/stellar-sdk';
import {
  createStellarDashboardService,
  createStellarDashboardHandler,
  InvalidStellarAccountError,
  STELLAR_HORIZON_URL,
  STELLAR_MAX_ACCOUNTS,
  type StellarFetch,
} from './stellar.js';

const wallets=Array.from({length:18},(_,index)=>StrKey.encodeEd25519PublicKey(Buffer.alloc(32,index+1)));
const observedAt=new Date('2026-12-11T12:00:00Z');
const ledger={sequence:123456,closed_at:'2026-12-11T11:59:55Z',base_fee_in_stroops:100};
const page=(records:unknown[])=>({_embedded:{records}});
interface HorizonReply {ok:boolean;status:number;json():Promise<unknown>;}
const reply=(body:unknown,status=200):HorizonReply=>({ok:status>=200&&status<300,status,json:async()=>body});
const account=(address:string,balance='42.0000001')=>({account_id:address,balances:[{asset_type:'native',balance}]});
const run=(owner=wallets[0],agent=wallets[1],merchant=wallets[2])=>({manifest:{owner,agent,merchant}});
const tx=(n:number,successful=true)=>({
  hash:n.toString(16).padStart(64,'0'),ledger:120000+n,
  created_at:new Date(Date.UTC(2026,11,11,10,0,n)).toISOString(),
  successful,source_account:wallets[0],operation_count:2,fee_charged:'100',
});
const source=(runs= [run()])=>({list:()=>runs});
const routeFetch=(resolve:(url:URL)=>HorizonReply):StellarFetch=>async(url,init)=>{
  assert.equal(new URL(url).origin,STELLAR_HORIZON_URL);
  assert.ok(init.signal,'provider requests must have a finite shared deadline');
  return resolve(new URL(url));
};
const defaultFetch=routeFetch(url=>{
  if(url.pathname==='/ledgers')return reply(page([ledger]));
  if(url.pathname.endsWith('/transactions'))return reply(page([]));
  return reply(account(url.pathname.split('/')[2]));
});

test('published wallets deduplicate roles and transaction hashes without inventing settlement labels',async()=>{
  const service=createStellarDashboardService(source([run(),run(wallets[0],wallets[0],wallets[1])]),{
    now:()=>observedAt,
    fetch:routeFetch(url=>{
      if(url.pathname==='/ledgers')return reply(page([ledger]));
      if(url.pathname.endsWith('/transactions'))return reply(page([tx(1),tx(2,false)]));
      return reply(account(url.pathname.split('/')[2]));
    }),
  });
  const result=await service();
  assert.equal(result.scope,'published');
  assert.equal(result.network,'testnet');
  assert.equal(result.horizonUrl,STELLAR_HORIZON_URL);
  assert.equal(result.fetchedAt,observedAt.toISOString());
  assert.deepEqual(result.accounts.map(a=>a.address).sort(),wallets.slice(0,3).sort());
  assert.deepEqual([...result.accounts.find(a=>a.address===wallets[0])!.roles].sort(),['agent','owner']);
  assert.equal(result.totalBalanceXlm,'126.0000003');
  assert.deepEqual(result.ledger,{sequence:ledger.sequence,closedAt:ledger.closed_at,baseFeeStroops:'100'});
  assert.deepEqual(result.transactions.map(t=>[t.hash,t.successful]),[[tx(2).hash,false],[tx(1).hash,true]]);
  assert.deepEqual([...result.transactions[0].accounts].sort(),wallets.slice(0,3).sort());
});

test('single-account lookup excludes published wallets and preserves exact balances and fee strings',async()=>{
  const requested:string[]=[];
  const service=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    requested.push(url.pathname);
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    if(url.pathname.endsWith('/transactions'))return reply(page([{...tx(1),fee_charged:'9007199254740993'}]));
    return reply(account(wallets[5],'900719925.4740993'));
  })});
  const result=await service(wallets[5]);
  assert.equal(result.scope,'account');
  assert.deepEqual(result.accounts.map(a=>[a.address,a.roles,a.balanceXlm]),[[wallets[5],['wallet'],'900719925.4740993']]);
  assert.equal(result.totalBalanceXlm,'900719925.4740993');
  assert.equal(result.transactions[0].feeChargedStroops,'9007199254740993');
  assert.ok(requested.every(path=>path==='/ledgers'||path.includes(wallets[5])));
});

test('totals add one stroop exactly beyond the JavaScript safe-integer range',async()=>{
  const service=createStellarDashboardService(source([run(wallets[0],wallets[0],wallets[1])]),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    if(url.pathname.endsWith('/transactions'))return reply(page([]));
    const address=url.pathname.split('/')[2];
    return reply(account(address,address===wallets[0]?'900719925.4740993':'0.0000001'));
  })});
  assert.equal((await service()).totalBalanceXlm,'900719925.4740994');
});

test('invalid account shapes and checksums fail before any provider request',async()=>{
  let calls=0;
  const service=createStellarDashboardService(source(),{fetch:async()=>{calls++;return reply({});}});
  const brokenChecksum=wallets[0].slice(0,-1)+(wallets[0].endsWith('A')?'B':'A');
  for(const invalid of ['',brokenChecksum,'https://example.org',[],{},[wallets[0],wallets[1]]]){
    await assert.rejects(()=>service(invalid),InvalidStellarAccountError);
  }
  assert.equal(calls,0);
});

test('unfunded accounts stay distinct from zero balances and never fetch invented history',async()=>{
  const paths:string[]=[];
  const service=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    paths.push(url.pathname);
    return url.pathname==='/ledgers'?reply(page([ledger])):reply({title:'Resource Missing'},404);
  })});
  const result=await service(wallets[5]);
  assert.equal(result.accounts[0].status,'unfunded');
  assert.equal(result.accounts[0].balanceXlm,null);
  assert.equal(result.totalBalanceXlm,'0.0000000');
  assert.deepEqual(result.transactions,[]);
  assert.ok(!paths.some(path=>path.endsWith('/transactions')));
});

test('provider failure never turns an unknown account balance into zero',async()=>{
  const service=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    return reply({error:'upstream unavailable'},503);
  })});
  const result=await service(wallets[5]);
  assert.equal(result.accounts[0].status,'unavailable');
  assert.equal(result.accounts[0].balanceXlm,null);
  assert.ok(result.accounts[0].balanceError);
  assert.equal(result.totalBalanceXlm,null);
  assert.equal(result.ledger?.sequence,ledger.sequence);
});

test('a failed history request preserves an independently fetched balance',async()=>{
  const service=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    if(url.pathname.endsWith('/transactions'))return reply({},429);
    return reply(account(wallets[5],'0.0000001'));
  })});
  const result=await service(wallets[5]);
  assert.equal(result.accounts[0].status,'active');
  assert.equal(result.accounts[0].balanceXlm,'0.0000001');
  assert.ok(result.accounts[0].activityError);
  assert.equal(result.totalBalanceXlm,'0.0000001');
  assert.deepEqual(result.transactions,[]);
});

test('ledger failure does not erase available balances and transaction observations',async()=>{
  const service=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply({},503);
    if(url.pathname.endsWith('/transactions'))return reply(page([tx(1)]));
    return reply(account(wallets[5]));
  })});
  const result=await service(wallets[5]);
  assert.equal(result.ledger,null);
  assert.ok(result.ledgerError);
  assert.equal(result.accounts[0].balanceXlm,'42.0000001');
  assert.equal(result.transactions[0].hash,tx(1).hash);
});

test('malformed provider balances and history are errors, not empty successful data',async()=>{
  const invalidBalance=createStellarDashboardService(source(),{fetch:routeFetch(url=>
    url.pathname==='/ledgers'?reply(page([ledger])):reply(account(wallets[5],'not-a-balance'))
  )});
  assert.equal((await invalidBalance(wallets[5])).accounts[0].status,'unavailable');
  const invalidHistory=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    if(url.pathname.endsWith('/transactions'))return reply(page([{...tx(1),successful:'true'}]));
    return reply(account(wallets[5]));
  })});
  const result=await invalidHistory(wallets[5]);
  assert.ok(result.accounts[0].activityError);
  assert.deepEqual(result.transactions,[]);
});

test('no published accounts still shows the actual ledger without a made-up wallet total',async()=>{
  const service=createStellarDashboardService(source([]),{fetch:defaultFetch});
  const result=await service();
  assert.equal(result.ledger?.sequence,ledger.sequence);
  assert.deepEqual(result.accounts,[]);
  assert.deepEqual(result.transactions,[]);
  assert.equal(result.totalBalanceXlm,null);
});

test('refresh reads new provider observations instead of returning a saved balance',async()=>{
  let balance='1.0000000';
  const service=createStellarDashboardService(source(),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    if(url.pathname.endsWith('/transactions'))return reply(page([]));
    return reply(account(wallets[5],balance));
  })});
  assert.equal((await service(wallets[5])).accounts[0].balanceXlm,'1.0000000');
  balance='2.0000001';
  assert.equal((await service(wallets[5])).accounts[0].balanceXlm,'2.0000001');
});

test('published fanout is bounded and the newest transaction window is sorted and limited',async()=>{
  const selected=Array.from({length:6},(_,i)=>run(wallets[i*3],wallets[i*3+1],wallets[i*3+2]));
  const accountReads:string[]=[];
  const service=createStellarDashboardService(source(selected),{fetch:routeFetch(url=>{
    if(url.pathname==='/ledgers')return reply(page([ledger]));
    if(url.pathname.endsWith('/transactions')){
      assert.equal(url.searchParams.get('limit'),'20');
      assert.equal(url.searchParams.get('include_failed'),'true');
      return reply(page(Array.from({length:20},(_,i)=>tx(i+1))));
    }
    const address=url.pathname.split('/')[2];accountReads.push(address);return reply(account(address));
  })});
  const result=await service();
  assert.equal(result.accounts.length,STELLAR_MAX_ACCOUNTS);
  assert.equal(result.omittedAccounts,18-STELLAR_MAX_ACCOUNTS);
  assert.equal(new Set(accountReads).size,STELLAR_MAX_ACCOUNTS);
  assert.deepEqual(result.transactions.map(t=>t.hash),Array.from({length:20},(_,i)=>tx(20-i).hash));
});

test('shared deadline resolves unavailable data even when an upstream fetch ignores cancellation',async(context)=>{
  context.mock.timers.enable({apis:['setTimeout']});
  const service=createStellarDashboardService(source(),{
    deadlineMs:5,
    fetch:()=>Promise.withResolvers<HorizonReply>().promise,
  });
  const pending=service(wallets[5]);
  context.mock.timers.tick(5);
  const result=await pending;
  assert.equal(result.ledger,null);
  assert.ok(result.ledgerError);
  assert.equal(result.accounts[0].status,'unavailable');
  assert.equal(result.totalBalanceXlm,null);
});

test('HTTP handler rejects repeated account parameters without making Horizon calls',async()=>{
  let providerCalls=0;
  const service=createStellarDashboardService(source(),{fetch:async()=>{providerCalls++;return reply({});}});
  const app=express();app.get('/api/stellar/dashboard',createStellarDashboardHandler(service));
  const server=app.listen(0,'127.0.0.1');
  try{
    if(!server.listening)await once(server,'listening');
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const response=await fetch(`http://127.0.0.1:${address.port}/api/stellar/dashboard?account=${wallets[0]}&account=${wallets[1]}`);
    assert.equal(response.status,400);
    assert.equal(typeof (await response.json() as {error:unknown}).error,'string');
    assert.equal(providerCalls,0);
  }finally{
    const closed=Promise.withResolvers<void>();
    server.close(error=>error?closed.reject(error):closed.resolve());
    await closed.promise;
  }
});
