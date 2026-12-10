/// <reference lib="es2024.promise" />
import {act, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import type {Session, StellarDashboard} from '@agentpay/shared';
import OverviewPage from './Overview';

const auth=vi.hoisted(()=>({session:null as Session|null}));
vi.mock('../auth/session',()=>({useSession:()=>({session:auth.session})}));
const owner='GCGBYAA7T3JPLZ2JLJUY5F7G352Q47UPVUN3DUUQZRJGF37LJEMUKCBX';
const merchant='GBXQJACHP3XE5XTRYT2PQM2P5ZJAQEAW5JUYY5ZP4NQQHUTKWVU7VKE6';
const hash='a'.repeat(64);
function snapshot(overrides:Partial<StellarDashboard>={}):StellarDashboard {
  return {
    network:'testnet',horizonUrl:'https://horizon-testnet.stellar.org',scope:'published',
    fetchedAt:'2026-12-11T12:00:00Z',ledger:{sequence:123456,closedAt:'2026-12-11T11:59:55Z',baseFeeStroops:'100'},
    ledgerError:null,omittedAccounts:0,totalBalanceXlm:'1.0000001',
    accounts:[{address:owner,roles:['owner'],status:'active',balanceXlm:'1.0000001',balanceError:null,activityError:null}],
    transactions:[{hash,ledger:123455,createdAt:'2026-12-11T11:59:50Z',successful:false,sourceAccount:owner,operationCount:1,feeChargedStroops:'1',accounts:[owner]}],
    ...overrides,
  };
}
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
const show=()=>render(<MemoryRouter><OverviewPage /></MemoryRouter>);
beforeEach(()=>{auth.session=null;});
afterEach(()=>{vi.restoreAllMocks();});

describe('live Stellar overview',()=>{
  it('shows exact fetched amounts and failed transaction outcomes with real explorer targets',async()=>{
    vi.spyOn(globalThis,'fetch').mockResolvedValue(response(snapshot()));
    show();
    const summary=await screen.findByRole('region',{name:'Network and balance summary'});
    expect(within(summary).getByText(/1\.0000001/)).toBeInTheDocument();
    expect(screen.getByText('Failed',{exact:true})).toBeInTheDocument();
    expect(screen.getByText(/Fee 1 stroops/)).toBeInTheDocument();
    expect(screen.getByRole('link',{name:hash})).toHaveAttribute('href',`https://stellar.expert/explorer/testnet/tx/${hash}`);
    expect(screen.getByRole('link',{name:owner})).toHaveAttribute('href',`https://stellar.expert/explorer/testnet/account/${owner}`);
    expect(screen.getByRole('link',{name:'Horizon source'})).toHaveAttribute('href','https://horizon-testnet.stellar.org');
    expect(screen.queryByText(/PHP/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'Review hours'})).not.toBeInTheDocument();
  });

  it('hides the previous wallet while a new account loads and never reuses its balance on an unavailable lookup',async()=>{
    const pending=Promise.withResolvers<Response>();
    const fetchSpy=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(response(snapshot())).mockImplementationOnce(()=>pending.promise);
    const user=userEvent.setup();show();
    await screen.findByRole('link',{name:owner});
    await user.type(screen.getByRole('textbox',{name:'Public account address'}),merchant);
    await user.click(screen.getByRole('button',{name:'View account'}));
    expect(screen.getByText(/Loading Stellar Testnet data/)).toBeInTheDocument();
    expect(screen.queryByRole('link',{name:owner})).not.toBeInTheDocument();
    expect(screen.queryByText('1.0000001 XLM')).not.toBeInTheDocument();
    await act(async()=>pending.resolve(response(snapshot({scope:'account',totalBalanceXlm:null,transactions:[],accounts:[{
      address:merchant,roles:['wallet'],status:'unavailable',balanceXlm:null,balanceError:'Horizon is unavailable.',activityError:null,
    }]}))));
    await screen.findByRole('link',{name:merchant});
    expect(screen.getByText('Balance unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('link',{name:owner})).not.toBeInTheDocument();
    expect(screen.getByText(/Transaction history is unavailable/)).toBeInTheDocument();
    expect(fetchSpy.mock.calls[1][0]).toBe(`/api/stellar/dashboard?account=${merchant}`);
  });

  it('refreshes balances from a new observation and resets account lookup to published wallets',async()=>{
    const fetchSpy=vi.spyOn(globalThis,'fetch')
      .mockResolvedValueOnce(response(snapshot()))
      .mockResolvedValueOnce(response(snapshot({totalBalanceXlm:'2.0000001',accounts:[{
        address:owner,roles:['owner'],status:'active',balanceXlm:'2.0000001',balanceError:null,activityError:null,
      }]})))
      .mockResolvedValueOnce(response(snapshot({scope:'account',accounts:[],transactions:[],totalBalanceXlm:null})))
      .mockResolvedValueOnce(response(snapshot()));
    const user=userEvent.setup();show();
    await screen.findByRole('link',{name:owner});
    await user.click(screen.getByRole('button',{name:'Refresh'}));
    expect(await screen.findByText('2.0000001 XLM')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox',{name:'Public account address'}),merchant);
    await user.click(screen.getByRole('button',{name:'View account'}));
    await screen.findByText(/No published wallets found/);
    await user.click(screen.getByRole('button',{name:'Published wallets'}));
    await screen.findByRole('link',{name:owner});
    expect(fetchSpy.mock.calls[3][0]).toBe('/api/stellar/dashboard');
    expect(screen.getByRole('textbox',{name:'Public account address'})).toHaveValue('');
  });

  it('inspects a connected wallet without requesting a signature or using a different scope',async()=>{
    auth.session={address:merchant,role:'developer',expiresAt:'2026-12-12T00:00:00Z'};
    const fetchSpy=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(response(snapshot())).mockResolvedValueOnce(response(snapshot({
      scope:'account',transactions:[],accounts:[{address:merchant,roles:['wallet'],status:'active',balanceXlm:'1.0000001',balanceError:null,activityError:null}],
    })));
    const user=userEvent.setup();show();
    await screen.findByRole('link',{name:owner});
    await user.click(screen.getByRole('button',{name:'Your wallet'}));
    await screen.findByRole('link',{name:merchant});
    expect(screen.queryByRole('link',{name:owner})).not.toBeInTheDocument();
    expect(fetchSpy.mock.calls[1][0]).toBe(`/api/stellar/dashboard?account=${merchant}`);
  });

  it('shows an unfunded account explicitly instead of inventing a wallet balance or transactions',async()=>{
    vi.spyOn(globalThis,'fetch').mockResolvedValue(response(snapshot({totalBalanceXlm:'0.0000000',transactions:[],accounts:[{
      address:owner,roles:['owner'],status:'unfunded',balanceXlm:null,balanceError:'This account is unfunded or does not exist on Stellar Testnet.',activityError:null,
    }]})));
    show();
    expect(await screen.findByText('This account is not funded on Stellar Testnet.')).toBeInTheDocument();
    expect(screen.getByText('Balance unavailable')).toBeInTheDocument();
    expect(screen.getByText(/No recent transactions found/)).toBeInTheDocument();
    expect(screen.queryByRole('link',{name:hash})).not.toBeInTheDocument();
  });

  it('keeps known balances visible while warning about missing ledger and history data',async()=>{
    vi.spyOn(globalThis,'fetch').mockResolvedValue(response(snapshot({ledger:null,ledgerError:'Ledger read failed.',transactions:[],accounts:[{
      address:owner,roles:['owner'],status:'active',balanceXlm:'1.0000001',balanceError:null,activityError:'History read failed.',
    }]})));
    show();
    expect(await screen.findByText(/This snapshot is incomplete/)).toBeInTheDocument();
    expect(screen.getByText('1.0000001 XLM')).toBeInTheDocument();
    expect(screen.getByText(/Unavailable: Ledger read failed/)).toBeInTheDocument();
    expect(screen.getByText(/Activity: History read failed/)).toBeInTheDocument();
    expect(screen.getByText(/Transaction history is unavailable/)).toBeInTheDocument();
  });

  it('offers account lookup when no published addresses are available without pretending the balance is zero',async()=>{
    vi.spyOn(globalThis,'fetch').mockResolvedValue(response(snapshot({accounts:[],transactions:[],totalBalanceXlm:null})));
    show();
    expect(await screen.findByText(/No published wallets found/)).toBeInTheDocument();
    expect(screen.getByText('No accounts selected.')).toBeInTheDocument();
    expect(screen.getByText('Select an account to view transaction activity.')).toBeInTheDocument();
    const summary=screen.getByRole('region',{name:'Network and balance summary'});
    expect(within(summary).getByText('Unavailable',{exact:true})).toBeInTheDocument();
  });

  it('recovers from a bad public-address response without showing earlier account data',async()=>{
    vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(response(snapshot())).mockResolvedValueOnce(response({error:'Invalid account'},400)).mockResolvedValueOnce(response(snapshot()));
    const user=userEvent.setup();show();
    await screen.findByRole('link',{name:owner});
    await user.type(screen.getByRole('textbox',{name:'Public account address'}),'invalid-public-address');
    await user.click(screen.getByRole('button',{name:'View account'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server validates its checksum.');
    expect(screen.queryByRole('link',{name:owner})).not.toBeInTheDocument();
    await user.click(screen.getByRole('button',{name:'Published wallets'}));
    expect(await screen.findByRole('link',{name:owner})).toBeInTheDocument();
  });

  it('shows an error and working retry when the dashboard API cannot be reached',async()=>{
    vi.spyOn(globalThis,'fetch').mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(response(snapshot()));
    const user=userEvent.setup();show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Stellar data is unavailable.');
    expect(screen.queryByRole('link',{name:hash})).not.toBeInTheDocument();
    await user.click(screen.getByRole('button',{name:'Try again'}));
    await waitFor(()=>expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(await screen.findByRole('link',{name:hash})).toBeInTheDocument();
  });
});
