import { useState, type FormEvent } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import type { StellarDashboard } from "@agentpay/shared";
import { useApi } from "../api";
import { useSession } from "../auth/session";
import { PageHeader } from "../ui";
import "./overview.css";

function dateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function DashboardSnapshot({ account, onRefresh }: { account: string | null; onRefresh: () => void }) {
  const path = account === null ? "/api/stellar/dashboard" : `/api/stellar/dashboard?account=${encodeURIComponent(account)}`;
  const { data, error, loading } = useApi<StellarDashboard>(path);

  if (loading) return <div className="s-panel ov-message" role="status">Loading Stellar Testnet data…</div>;
  if (error || !data) return (
    <div className="s-panel ov-message" role="alert">
      <strong>Stellar data is unavailable.</strong>
      <p>{error.includes("400") ? "Check the public account address and try again. The server validates its checksum." : "The snapshot could not be loaded. Please try again."}</p>
      <button type="button" className="s-btn s-btn--secondary" onClick={onRefresh}>Try again</button>
    </div>
  );

  const partial = Boolean(data.ledgerError || data.omittedAccounts || data.accounts.some((a) => a.status === "unavailable" || a.activityError));
  const activityIncomplete = data.accounts.some((a) => a.status === "unavailable" || a.activityError);
  return (
    <>
      <div className="ov-snapshot-line">
        <span>{data.scope === "published" ? "Published wallets" : "Public account"} · Fetched {dateTime(data.fetchedAt)}</span>
        <a href={data.horizonUrl} target="_blank" rel="noreferrer">Horizon source <ArrowUpRight size={14} aria-hidden="true" /></a>
      </div>
      {partial && <div className="s-notice s-notice--attention" role="status">This snapshot is incomplete. See the affected ledger or accounts below.</div>}
      {data.omittedAccounts > 0 && <p className="ov-note">{data.omittedAccounts} published {data.omittedAccounts === 1 ? "account was" : "accounts were"} omitted from this snapshot.</p>}
      <section className="ov-summary" aria-label="Network and balance summary">
        <div>
          <h2>Native XLM balance</h2>
          <p className="ov-value">{data.totalBalanceXlm === null ? "Unavailable" : <>{data.totalBalanceXlm} <span>XLM</span></>}</p>
          <p className="ov-note">{data.accounts.length === 0 ? "No accounts selected." : data.totalBalanceXlm === null ? "A total is unavailable when an account balance cannot be read." : "Combined balance of tracked accounts, not a spendable balance."}</p>
        </div>
        <div>
          <h2>Latest ledger</h2>
          {data.ledger ? <><p className="ov-value">{data.ledger.sequence.toLocaleString()}</p><p className="ov-note">Closed {dateTime(data.ledger.closedAt)} · Base fee {data.ledger.baseFeeStroops} stroops</p></> : <p className="ov-note">Unavailable{data.ledgerError ? `: ${data.ledgerError}` : "."}</p>}
        </div>
      </section>
      <section className="s-section" aria-labelledby="ov-accounts">
        <div className="s-section-head"><div><h2 id="ov-accounts">Tracked accounts</h2><p className="ov-note">Roles describe published configuration, not on-chain identities.</p></div></div>
        {data.accounts.length === 0 ? <div className="s-panel ov-message">No published wallets found. Enter a public account to inspect it.</div> : (
          <ul className="ov-list s-panel">
            {data.accounts.map((item) => <li key={item.address} className="ov-account">
              <div className="ov-account-main">
                <div className="ov-row-title"><strong>{item.roles.map((role) => role[0].toUpperCase() + role.slice(1)).join(" / ")}</strong><span className="ov-status">{item.status}</span></div>
                <a className="ov-address s-mono" href={`https://stellar.expert/explorer/testnet/account/${encodeURIComponent(item.address)}`} target="_blank" rel="noreferrer">{item.address} <ArrowUpRight size={14} aria-hidden="true" /></a>
                {item.status === "unfunded" && <p className="ov-note">This account is not funded on Stellar Testnet.</p>}
                {item.balanceError && <p className="ov-error">Balance: {item.balanceError}</p>}
                {item.activityError && <p className="ov-error">Activity: {item.activityError}</p>}
              </div>
              <div className="ov-account-balance">{item.balanceXlm === null ? "Balance unavailable" : `${item.balanceXlm} XLM`}</div>
            </li>)}
          </ul>
        )}
      </section>
      <section className="s-section" aria-labelledby="ov-activity">
        <div className="s-section-head"><div><h2 id="ov-activity">Recent transactions</h2><p className="ov-note">On-chain activity, not proof of payroll, a claim, or a Velo collection.</p></div></div>
        {data.transactions.length === 0 ? <div className="s-panel ov-message">{activityIncomplete ? "Transaction history is unavailable for one or more accounts." : data.accounts.length === 0 ? "Select an account to view transaction activity." : "No recent transactions found for these accounts."}</div> : (
          <ul className="ov-list s-panel">
            {data.transactions.map((tx) => <li key={tx.hash} className="ov-transaction">
              <div className="ov-row-title"><span className="ov-status">{tx.successful ? "Successful" : "Failed"}</span><time dateTime={tx.createdAt}>{dateTime(tx.createdAt)}</time></div>
              <a className="ov-address s-mono" href={`https://stellar.expert/explorer/testnet/tx/${encodeURIComponent(tx.hash)}`} target="_blank" rel="noreferrer">{tx.hash} <ArrowUpRight size={14} aria-hidden="true" /></a>
              <p className="ov-note">Ledger {tx.ledger.toLocaleString()} · {tx.operationCount} {tx.operationCount === 1 ? "operation" : "operations"} · Fee {tx.feeChargedStroops} stroops</p>
              <p className="ov-note ov-address">Source: {tx.sourceAccount}</p>
              <p className="ov-note ov-address">Tracked: {tx.accounts.join(", ")}</p>
            </li>)}
          </ul>
        )}
        {activityIncomplete && data.transactions.length > 0 && <p className="ov-note">Some account activity could not be loaded; this list may be incomplete.</p>}
      </section>
    </>
  );
}

export default function OverviewPage() {
  const { session } = useSession();
  const [input, setInput] = useState("");
  const [account, setAccount] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const select = (address: string | null) => {
    setInput(address ?? "");
    setAccount(address);
    setRevision((n) => n + 1);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    select(input.trim());
  };
  return (
    <div className="s-page">
      <PageHeader title="Stellar Testnet overview" lede="Read live network and account activity. Public lookups do not require a wallet signature." actions={<button type="button" className="s-btn s-btn--secondary" onClick={() => setRevision((n) => n + 1)}><RefreshCw size={16} aria-hidden="true" /> Refresh</button>} />
      <form className="ov-search s-panel" onSubmit={submit}>
        <label htmlFor="ov-account-input">Public account address</label>
        <div className="ov-search-controls">
          <input id="ov-account-input" value={input} onChange={(event) => setInput(event.target.value)} placeholder="G…" autoComplete="off" spellCheck={false} required />
          <button className="s-btn s-btn--primary" type="submit">View account</button>
          <button className="s-btn s-btn--secondary" type="button" onClick={() => select(null)}>Published wallets</button>
          {session?.address && <button className="s-btn s-btn--secondary" type="button" onClick={() => select(session.address)}>Your wallet</button>}
        </div>
        <p className="ov-note">Enter a Stellar public G address. The server checks its checksum.</p>
      </form>
      <DashboardSnapshot key={`${account ?? "published"}:${revision}`} account={account} onRefresh={() => setRevision((n) => n + 1)} />
    </div>
  );
}
