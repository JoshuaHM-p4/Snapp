import {StrKey} from '@stellar/stellar-sdk';
import {once} from 'node:events';
import type {RequestHandler} from 'express';
import type {StellarAccountRole, StellarDashboard, StellarDashboardAccount, StellarDashboardTransaction} from '@agentpay/shared';

export const STELLAR_HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const STELLAR_MAX_ACCOUNTS = 12;
export const STELLAR_ACCOUNT_CONCURRENCY = 4;
export const STELLAR_DEADLINE_MS = 11_000;
const TRANSACTION_LIMIT = 20;
const STROOPS_PER_XLM = 10_000_000n;

export interface StellarRunSource {
  list(): {manifest: {owner:string;agent:string;merchant:string}}[];
}
export type StellarFetch = (url:string, init:RequestInit) => Promise<Pick<Response, 'ok'|'status'|'json'>>;
export interface StellarDashboardOptions {
  fetch?: StellarFetch;
  now?: () => Date;
  deadlineMs?: number;
}
export type StellarDashboardService = (account?:unknown) => Promise<StellarDashboard>;

export class InvalidStellarAccountError extends Error {
  constructor() {super('Provide exactly one valid Stellar G account address.');}
}
class HorizonReadError extends Error {}
class HorizonHttpError extends HorizonReadError {
  constructor(readonly status:number) {super(`Horizon returned HTTP ${status}.`);}
}

function record(value:unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function validAccount(value:unknown): value is string {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}
function positiveInteger(value:unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function timestamp(value:unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
}
function integerString(value:unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}
function balanceString(value:unknown): value is string {
  return typeof value === 'string' && /^\d+(?:\.\d{1,7})?$/.test(value);
}
function toStroops(balance:string):bigint {
  const [whole, fraction = ''] = balance.split('.');
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(fraction.padEnd(7, '0'));
}
function xlm(stroops:bigint):string {
  return `${stroops / STROOPS_PER_XLM}.${(stroops % STROOPS_PER_XLM).toString().padStart(7, '0')}`;
}
function errorMessage(error:unknown):string {
  return error instanceof HorizonReadError ? error.message : 'Horizon data could not be read.';
}
function records(value:unknown):unknown[] {
  if (!record(value) || !record(value._embedded) || !Array.isArray(value._embedded.records)) {
    throw new HorizonReadError('Horizon returned an invalid records response.');
  }
  return value._embedded.records;
}
function parseLedger(value:unknown):NonNullable<StellarDashboard['ledger']> {
  const rows = records(value);
  const row = rows[0];
  if (rows.length !== 1 || !record(row) || !positiveInteger(row.sequence) || !timestamp(row.closed_at)) {
    throw new HorizonReadError('Horizon returned an invalid latest ledger.');
  }
  const fee = row.base_fee_in_stroops;
  if (!integerString(fee) && !(typeof fee === 'number' && Number.isSafeInteger(fee) && fee >= 0)) {
    throw new HorizonReadError('Horizon returned an invalid ledger base fee.');
  }
  return {sequence:row.sequence, closedAt:row.closed_at, baseFeeStroops:String(fee)};
}
function parseBalance(value:unknown, address:string):string {
  if (!record(value) || value.account_id !== address || !Array.isArray(value.balances)) {
    throw new HorizonReadError('Horizon returned an invalid account response.');
  }
  const native = value.balances.filter((balance:unknown) => record(balance) && balance.asset_type === 'native');
  if (native.length !== 1 || !record(native[0]) || !balanceString(native[0].balance)) {
    throw new HorizonReadError('Horizon returned an invalid native XLM balance.');
  }
  return native[0].balance;
}
function parseTransactions(value:unknown, address:string):StellarDashboardTransaction[] {
  const rows = records(value);
  if (rows.length > TRANSACTION_LIMIT) throw new HorizonReadError('Horizon exceeded the transaction page limit.');
  return rows.map(row => {
    if (!record(row) || typeof row.hash !== 'string' || !/^[a-fA-F0-9]{64}$/.test(row.hash)
      || !positiveInteger(row.ledger) || !timestamp(row.created_at) || typeof row.successful !== 'boolean'
      || !validAccount(row.source_account) || !positiveInteger(row.operation_count) || !integerString(row.fee_charged)) {
      throw new HorizonReadError('Horizon returned an invalid transaction response.');
    }
    return {
      hash:row.hash.toLowerCase(), ledger:row.ledger, createdAt:row.created_at, successful:row.successful,
      sourceAccount:row.source_account, operationCount:row.operation_count, feeChargedStroops:row.fee_charged,
      accounts:[address],
    };
  });
}

function selectAccounts(runs:StellarRunSource, account:unknown):{accounts:StellarDashboardAccount[];omittedAccounts:number} {
  const roles = new Map<string, StellarAccountRole[]>();
  if (account !== undefined) {
    roles.set(account as string, ['wallet']);
  } else {
    for (const run of runs.list()) {
      for (const role of ['owner', 'agent', 'merchant'] as const) {
        const address = run.manifest[role];
        const existing = roles.get(address);
        if (!existing) roles.set(address, [role]);
        else if (!existing.includes(role)) existing.push(role);
      }
    }
  }
  const accounts:StellarDashboardAccount[] = [];
  for (const [address, accountRoles] of roles) {
    if (accounts.length === STELLAR_MAX_ACCOUNTS) break;
    accounts.push({address, roles:accountRoles, status:'unavailable', balanceXlm:null, balanceError:null, activityError:null});
  }
  return {accounts, omittedAccounts:Math.max(0, roles.size - accounts.length)};
}

/** Read-only, uncached snapshot. The caller's account scope never reads the published run list. */
export function createStellarDashboardService(runs:StellarRunSource, options:StellarDashboardOptions = {}):StellarDashboardService {
  const fetchHorizon = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  return async (account?:unknown):Promise<StellarDashboard> => {
    // Check type, format and checksum before starting even the independent ledger request.
    if (account !== undefined && !validAccount(account)) throw new InvalidStellarAccountError();
    const {accounts, omittedAccounts} = selectAccounts(runs, account);
    const controller = new AbortController();
    const deadlineError = new HorizonReadError('Horizon request deadline exceeded. Refresh to try again.');
    const deadline = once(controller.signal, 'abort').then(() => {throw deadlineError;});
    const timer = setTimeout(() => controller.abort(), options.deadlineMs ?? STELLAR_DEADLINE_MS);

    const read = async (path:string):Promise<unknown> => {
      if (controller.signal.aborted) throw deadlineError;
      try {
        // The deadline covers body parsing as well as response headers. Redirects cannot change the fixed source.
        return await Promise.race([deadline, (async () => {
          const response = await fetchHorizon(`${STELLAR_HORIZON_URL}${path}`, {
            method:'GET', headers:{Accept:'application/json'}, signal:controller.signal, redirect:'error',
          });
          if (!response.ok) throw new HorizonHttpError(response.status);
          return await response.json() as unknown;
        })()]);
      } catch (error) {
        if (controller.signal.aborted) throw deadlineError;
        if (error instanceof HorizonReadError) throw error;
        throw new HorizonReadError('Horizon could not be reached or returned invalid JSON.');
      }
    };

    const dashboard:StellarDashboard = {
      network:'testnet', horizonUrl:STELLAR_HORIZON_URL, fetchedAt:'', scope:account === undefined ? 'published' : 'account',
      ledger:null, ledgerError:null, accounts, transactions:[], totalBalanceXlm:null, omittedAccounts,
    };
    const transactions = new Map<string, StellarDashboardTransaction>();
    let nextAccount = 0;
    const loadAccount = async (entry:StellarDashboardAccount):Promise<void> => {
      try {
        entry.balanceXlm = parseBalance(await read(`/accounts/${entry.address}`), entry.address);
        entry.status = 'active';
      } catch (error) {
        if (error instanceof HorizonHttpError && error.status === 404) {
          entry.status = 'unfunded';
          entry.balanceError = 'This account is unfunded or does not exist on Stellar Testnet.';
        } else {
          entry.balanceError = errorMessage(error);
        }
        return;
      }
      try {
        const rows = parseTransactions(await read(`/accounts/${entry.address}/transactions?order=desc&limit=20&include_failed=true`), entry.address);
        for (const row of rows) {
          const existing = transactions.get(row.hash);
          if (!existing) transactions.set(row.hash, row);
          else if (!existing.accounts.includes(entry.address)) existing.accounts.push(entry.address);
        }
      } catch (error) {
        entry.activityError = errorMessage(error);
      }
    };
    const worker = async ():Promise<void> => {
      while (nextAccount < accounts.length) {
        const entry = accounts[nextAccount++];
        await loadAccount(entry);
      }
    };
    try {
      await Promise.all([
        (async () => {
          try {dashboard.ledger = parseLedger(await read('/ledgers?order=desc&limit=1'));}
          catch (error) {dashboard.ledgerError = errorMessage(error);}
        })(),
        ...Array.from({length:Math.min(STELLAR_ACCOUNT_CONCURRENCY, accounts.length)}, worker),
      ]);
      dashboard.transactions = [...transactions.values()].sort((a, b) =>
        b.ledger - a.ledger || Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.hash.localeCompare(b.hash)
      ).slice(0, TRANSACTION_LIMIT);
      if (accounts.length > 0 && accounts.every(entry => entry.status !== 'unavailable')) {
        let total = 0n;
        for (const entry of accounts) if (entry.balanceXlm !== null) total += toStroops(entry.balanceXlm);
        dashboard.totalBalanceXlm = xlm(total);
      }
      dashboard.fetchedAt = now().toISOString();
      return dashboard;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createStellarDashboardHandler(service:StellarDashboardService):RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {return res.json(await service(req.query.account));}
    catch (error) {
      if (error instanceof InvalidStellarAccountError) return res.status(400).json({error:error.message});
      return res.status(503).json({error:'The Stellar dashboard is unavailable. Refresh to try again.'});
    }
  };
}
